package main

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/tls"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"slices"
	"sort"
	"strings"
	"time"
)

// httpClient talks to Parca: the system's CA certificates (or SSL_CERT_FILE), and a client certificate with -tls-cert.
var httpClient = http.DefaultClient

// useClientCert makes httpClient present a client certificate (mutual TLS); both empty: none.
func useClientCert(cert, key string) error {
	if cert == "" && key == "" {
		return nil
	}
	if cert == "" || key == "" {
		return errors.New("-tls-cert and -tls-key: give both or neither")
	}
	c, err := tls.LoadX509KeyPair(cert, key)
	if err != nil {
		return fmt.Errorf("-tls-cert: %w", err)
	}
	tr := http.DefaultTransport.(*http.Transport).Clone()
	tr.TLSClientConfig = &tls.Config{Certificates: []tls.Certificate{c}}
	httpClient = &http.Client{Transport: tr}
	return nil
}

// statusError is a write Parca (or a proxy) answered with an HTTP error.
type statusError struct {
	code int
	msg  string
}

func (e *statusError) Error() string {
	return fmt.Sprintf("writeraw: %d %s: %s", e.code, http.StatusText(e.code), e.msg)
}

// permanent: a 4xx that fails the same way when the window is sent again. Not 401 and 403 (a proxy's token being
// rotated or fixed: the kept windows are what the resend buffer is for), 408 or 429.
func permanent(err error) bool {
	var se *statusError
	if !errors.As(err, &se) || se.code < 400 || se.code >= 500 {
		return false
	}
	switch se.code {
	case http.StatusUnauthorized, http.StatusForbidden, http.StatusRequestTimeout, http.StatusTooManyRequests:
		return false
	}
	return true
}

// writeRaw sends profiles to Parca's ProfileStoreService.WriteRaw through the HTTP
// gateway (POST /api/profiles/writeraw). Parca itself has no auth on this endpoint; token, when
// set (PRIOBY_TOKEN), is sent as a bearer token for a proxy in front of it.
func writeRaw(ctx context.Context, server, token string, ss []series) error {
	type label struct {
		Name  string `json:"name"`
		Value string `json:"value"`
	}
	type rawSample struct {
		RawProfile string `json:"rawProfile"`
	}
	type rawSeries struct {
		Labels  map[string][]label `json:"labels"`
		Samples []rawSample        `json:"samples"`
	}
	body := struct {
		Series []rawSeries `json:"series"`
	}{}
	zw := gzip.NewWriter(nil) // one for every series: each new one allocates about 1 MB
	for _, s := range ss {
		var buf bytes.Buffer
		zw.Reset(&buf)
		if err := s.prof.WriteUncompressed(zw); err != nil { // gzip-compressed pprof, as prof.Write
			return err
		}
		if err := zw.Close(); err != nil {
			return err
		}
		ls := make([]label, 0, len(s.labels))
		for k, v := range s.labels {
			ls = append(ls, label{k, v})
		}
		sort.Slice(ls, func(i, j int) bool { return ls[i].Name < ls[j].Name })
		body.Series = append(body.Series, rawSeries{
			Labels:  map[string][]label{"labels": ls},
			Samples: []rawSample{{RawProfile: base64.StdEncoding.EncodeToString(buf.Bytes())}},
		})
	}
	if len(body.Series) == 0 {
		return nil
	}
	js, err := json.Marshal(body)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, server+"/api/profiles/writeraw", bytes.NewReader(js))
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
		return &statusError{resp.StatusCode, string(msg)}
	}
	return nil
}

// sender writes each flush window in order and keeps the windows that failed, so a Parca
// restart or a network blip loses nothing; past max windows the oldest is dropped (counted).
type sender struct {
	server, token string
	max           int
	pending       [][]series
	m             *metrics
}

func (s *sender) send(ctx context.Context, ss []series) {
	if len(ss) > 0 {
		s.pending = append(s.pending, ss)
	}
	for len(s.pending) > 0 {
		w := s.pending[0]
		if err := writeRaw(ctx, s.server, s.token, w); permanent(err) {
			s.m.writeErrors.Add(1)
			s.m.windowsDropped.Add(1)
			s.pending = s.pending[1:]
			logf("write: %v (window dropped: sending it again would fail the same way)", err)
			continue
		} else if err != nil {
			s.m.writeErrors.Add(1)
			logf("write: %v (%d windows kept, retried at the next flush)", err, len(s.pending))
			break
		}
		s.m.seriesWritten.Add(uint64(len(w)))
		s.m.lastWrite.Store(time.Now().Unix())
		s.pending = s.pending[1:]
	}
	if n := len(s.pending) - s.max; n > 0 {
		s.pending = s.pending[n:]
		s.m.windowsDropped.Add(uint64(n))
		logf("write: Parca unreachable; dropped the oldest window (%d kept)", s.max)
	}
	s.m.pendingWindows.Store(int64(len(s.pending)))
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
	if err := getJSON(ctx, httpClient, server+"/api/profiles/query_range?"+q.Encode(), token, &r); err != nil {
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
