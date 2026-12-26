package main

import (
	"bytes"
	"cmp"
	"compress/gzip"
	"context"
	"crypto/tls"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"net"
	"net/http"
	"net/url"
	"slices"
	"sort"
	"strings"
	"time"
)

// httpClient talks to Parca: the system's CA certificates (or SSL_CERT_FILE), and a client certificate with -tls-cert.
var httpClient = newHTTPClient(nil)

// newHTTPClient: a server that cannot be reached is given up after 5 s; an answer may take longer (writeTimeout). No redirect
// is followed: a proxy that sends a write to its login page would look like one that stored it.
func newHTTPClient(cert func(*tls.CertificateRequestInfo) (*tls.Certificate, error)) *http.Client {
	tr := http.DefaultTransport.(*http.Transport).Clone()
	tr.DialContext = (&net.Dialer{Timeout: 5 * time.Second}).DialContext
	tr.TLSClientConfig = &tls.Config{GetClientCertificate: cert}
	return &http.Client{Transport: tr, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
}

// useClientCert makes httpClient present a client certificate (mutual TLS); both empty: none.
func useClientCert(cert, key string) error {
	if cert == "" && key == "" {
		return nil
	}
	if cert == "" || key == "" {
		return errors.New("-tls-cert and -tls-key: give both or neither")
	}
	load := func(*tls.CertificateRequestInfo) (*tls.Certificate, error) { // at each connection: a renewed one needs no restart
		c, err := tls.LoadX509KeyPair(cert, key)
		return &c, err
	}
	if _, err := load(nil); err != nil {
		return fmt.Errorf("-tls-cert: %w", err)
	}
	httpClient = newHTTPClient(load)
	return nil
}

// statusError is a request that Parca, a proxy or the Kubernetes API answered with another status than 200.
type statusError struct {
	what string
	code int
	msg  string
}

func (e *statusError) Error() string {
	return strings.TrimSuffix(fmt.Sprintf("%s: %d %s: %s", e.what, e.code, http.StatusText(e.code), e.msg), ": ")
}

// permanent: an answer about what was sent, which would be the same when it is sent again. Every other one is about the way
// there (a token, a route, a limit per minute) or about a busy Parca, which answers 400 when it had no time to read a write.
func permanent(err error) bool {
	var se *statusError
	if !errors.As(err, &se) {
		return false
	}
	switch se.code {
	case http.StatusBadRequest:
		return !strings.Contains(se.msg, "i/o timeout") && !strings.Contains(se.msg, "unexpected EOF")
	case http.StatusRequestEntityTooLarge, http.StatusUnprocessableEntity:
		return true
	}
	return false
}

// writeRaw sends profiles to Parca.
func writeRaw(ctx context.Context, server, token string, ss []series) error {
	for _, w := range encode(ss) {
		if err := post(ctx, server, token, w.body); err != nil {
			return err
		}
	}
	return nil
}

// batch is one write, encoded: a tenth of the memory of its profiles.
type batch struct {
	body   []byte
	series int
	window int // the flush window it is a part of (sender)
}

// maxBody: a write is closed once it is this long. It then passes a proxy's usual limit (nginx: 1 MiB), and Parca, which takes
// about 10 ms per series, answers in time also when a busy node sends thousands.
const maxBody = 768 << 10

// encode builds the writes for ss: the JSON of Parca's HTTP gateway, with each profile as base64 of a gzipped pprof. All of
// it goes straight into a buffer, so nothing here can fail.
func encode(ss []series) (out []batch) {
	type label struct {
		Name  string `json:"name"`
		Value string `json:"value"`
	}
	// One for every series: each new one allocates about 1 MB. Fastest: the default level takes 1.7 times as long for 5% fewer bytes.
	zw, _ := gzip.NewWriterLevel(nil, gzip.BestSpeed)
	var b bytes.Buffer
	n := 0
	for i, s := range ss {
		if n++; n == 1 {
			b.WriteString(`{"series":[`)
		} else {
			b.WriteByte(',')
		}
		ls := make([]label, 0, len(s.labels))
		for _, l := range slices.Sorted(maps.Keys(s.labels)) {
			ls = append(ls, label{l, s.labels[l]})
		}
		js, _ := json.Marshal(ls)
		fmt.Fprintf(&b, `{"labels":{"labels":%s},"samples":[{"rawProfile":"`, js)
		b64 := base64.NewEncoder(base64.StdEncoding, &b)
		zw.Reset(b64)
		_ = s.prof.WriteUncompressed(zw)
		_ = zw.Close()
		_ = b64.Close()
		b.WriteString(`"}]}`)
		if b.Len() >= maxBody || i == len(ss)-1 {
			b.WriteString(`]}`)
			out = append(out, batch{body: bytes.Clone(b.Bytes()), series: n}) // a copy, without the buffer's spare room: it may be kept
			b.Reset()
			n = 0
		}
	}
	return out
}

// writeTimeout: how long Parca may take for one write. A write given up may still be stored, and is then stored again: the
// busier Parca is, the longer it takes.
const writeTimeout = time.Minute

// post sends a body of encode to Parca's ProfileStoreService.WriteRaw through its HTTP gateway. Parca itself has no auth on
// this endpoint; token, when set (PRIOBY_TOKEN), is sent as a bearer token for a proxy in front of it.
func post(ctx context.Context, server, token string, body []byte) error {
	ctx, cancel := context.WithTimeout(ctx, writeTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, server+"/api/profiles/writeraw", bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	resp, err := httpClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		msg, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		if to, _, _ := strings.Cut(resp.Header.Get("Location"), "?"); to != "" {
			msg = []byte("it sends on to " + to + ": a login page (then PRIOBY_TOKEN is missing or has expired), or the address to use as -server")
		}
		return &statusError{"write", resp.StatusCode, strings.TrimSpace(string(msg))}
	}
	var stored struct{}
	if err := json.NewDecoder(resp.Body).Decode(&stored); err != nil { // Parca answers {}
		return fmt.Errorf("write: 200 OK with %q, which is not Parca's answer: another server or a login page at %s", resp.Header.Get("Content-Type"), server)
	}
	return nil
}

// sender writes each flush window in order and keeps the windows that failed, so a Parca
// restart or a network blip loses nothing; past max windows or maxPending bytes the oldest is dropped (counted).
type sender struct {
	server, token string
	end           context.Context // ends a write under way, some time after the collector has to stop; nil: nothing does
	max           int
	pending       []batch
	window        int // the number of the last one
	rejected      int // the last one of which Parca refused a part for good
	refused       int // series of the last window that Parca refused
	m             *metrics
	told          time.Time // when the failure that goes on was last logged; zero: Parca takes the data
}

const maxPending = 128 << 20

// tellEvery: a failure that goes on is logged once, then this often.
const tellEvery = 5 * time.Minute

// windows is how many flush windows wait, whole or in part, and their size.
func (s *sender) windows() (n, bytes int) {
	for i, w := range s.pending {
		if i == 0 || w.window != s.pending[i-1].window {
			n++
		}
		bytes += len(w.body)
	}
	return n, bytes
}

// send writes ss after the windows that wait. Once ctx has ended (the collector has to stop) it begins no write; the last
// flush sends what is left.
func (s *sender) send(ctx context.Context, ss []series) {
	s.window++
	s.refused = 0
	for _, w := range encode(ss) {
		w.window = s.window
		s.pending = append(s.pending, w)
	}
	var fail error
	for start := time.Now(); len(s.pending) > 0 && ctx.Err() == nil && time.Since(start) < 10*time.Second; { // the rest at the next flush, which is due
		w := s.pending[0]
		if err := post(cmp.Or(s.end, context.Background()), s.server, s.token, w.body); err != nil {
			fail = err
			s.m.writeErrors.Add(1)
			if !permanent(err) {
				break
			}
			if s.rejected != w.window {
				s.rejected = w.window
				s.m.windowsDropped.Add(1)
			}
			if w.window == s.window {
				s.refused += w.series
			}
		} else {
			s.m.seriesWritten.Add(uint64(w.series))
			s.m.lastWrite.Store(time.Now().Unix())
		}
		s.pending = s.pending[1:]
	}
	n, size := s.windows()
	for ; n > s.max || size > maxPending; n, size = s.windows() {
		oldest := s.pending[0].window
		s.pending = slices.DeleteFunc(s.pending, func(w batch) bool { return w.window == oldest })
		s.m.windowsDropped.Add(1)
	}
	s.m.pendingWindows.Store(int64(n))
	s.m.writeError.Store(&fail)
	switch {
	case fail != nil && time.Since(s.told) >= tellEvery:
		logf("%v (%d windows kept until Parca takes them, %d dropped so far; logged every %v while it goes on)", fail, n, s.m.windowsDropped.Load(), tellEvery)
		s.told = time.Now()
	case fail == nil && n == 0 && !s.told.IsZero():
		logf("write: Parca takes the data again (%d windows dropped so far)", s.m.windowsDropped.Load())
		s.told = time.Time{}
	}
}

// outlive is a context that ends d after ctx.
func outlive(ctx context.Context, d time.Duration) (context.Context, context.CancelFunc) {
	late, cancel := context.WithCancel(context.WithoutCancel(ctx))
	stop := context.AfterFunc(ctx, func() { time.AfterFunc(d, cancel) })
	return late, func() { stop(); cancel() }
}

// outcome says what became of the last window's n series, for the log.
func (s *sender) outcome(n int) string {
	switch {
	case len(s.pending) > 0:
		return fmt.Sprintf("kept %d series", n)
	case s.refused == 0:
		return fmt.Sprintf("flushed %d series", n)
	case s.refused < n:
		return fmt.Sprintf("flushed %d series, %d refused by Parca", n-s.refused, s.refused)
	}
	return fmt.Sprintf("lost %d series: refused by Parca", n)
}

// agentNodes: the node labels on the stock agent's CPU data in Parca in the last 15 minutes.
func agentNodes(ctx context.Context, server, token string) ([]string, error) {
	now := time.Now().UTC()
	q := url.Values{"query": {"parca_agent:samples:count:cpu:nanoseconds:delta{}"}, "start": {now.Add(-15 * time.Minute).Format(time.RFC3339)},
		"end": {now.Format(time.RFC3339)}, "step": {"60s"}, "sumBy": {"node"}}
	var r struct {
		Series []struct {
			Labelset struct {
				Labels []struct{ Name, Value string }
			}
		}
	}
	err := getJSON(ctx, httpClient, server+"/api/profiles/query_range?"+q.Encode(), token, &r)
	var page *json.SyntaxError
	if errors.As(err, &page) { // Parca has nothing for the query (a new install): it answers with its web page
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var out []string
	for _, s := range r.Series {
		for _, l := range s.Labelset.Labels {
			if l.Name == "node" && !slices.Contains(out, l.Value) {
				out = append(out, l.Value)
			}
		}
	}
	sort.Strings(out)
	return out, nil
}

// nodeLine is the -check line on the agent's node label: per-node views join on it, so both must write the same.
func nodeLine(node string, agent []string, err error) string {
	switch {
	case err != nil:
		return "warn  agent's node label: cannot read it from Parca: " + err.Error()
	case len(agent) == 0:
		return "info  agent's node label: no agent CPU data in Parca in the last 15 minutes"
	case slices.Contains(agent, node):
		return "ok    agent's node label: the same (" + node + ")"
	}
	return fmt.Sprintf("warn  agent's node label: the agent writes node=%s, this collector node=%s: give both the same name (NODE_NAME, -node), or one host shows as two half-empty nodes", strings.Join(agent, ","), node)
}
