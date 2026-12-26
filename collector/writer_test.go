package main

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"io"
	"math/big"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func writeFile(p, s string) error { return os.WriteFile(p, []byte(s), 0o600) }

// parcaServer is a server that answers a write as Parca does; f sees the body first, and may answer itself (true).
func parcaServer(t *testing.T, f func(w http.ResponseWriter, r *http.Request, body string) bool) *httptest.Server {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		if !f(w, r, string(b)) {
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, "{}")
		}
	}))
	t.Cleanup(srv.Close)
	return srv
}

func window(name string) []series {
	a := newAgg(name, "wait", "nanoseconds")
	a.add(seriesKey{Comm: "app", PID: 7, Container: "abc"}, []frame{marker("f")}, 5)
	return a.flush(time.Unix(100, 0), 10*time.Second)
}

func TestWriteRawTokenAndLabels(t *testing.T) {
	var body struct {
		Series []struct {
			Labels struct {
				Labels []struct{ Name, Value string }
			}
		}
	}
	var auth string
	srv := parcaServer(t, func(_ http.ResponseWriter, r *http.Request, b string) bool {
		auth = r.Header.Get("Authorization")
		return json.Unmarshal([]byte(b), &body) != nil
	})
	ss := window("prioby_net")
	addLabels(context.Background(), ss, "n1", nil, true)
	if err := writeRaw(context.Background(), srv.URL, "tok", ss); err != nil {
		t.Fatal(err)
	}
	if auth != "Bearer tok" {
		t.Errorf("auth %q", auth)
	}
	var names []string
	for _, l := range body.Series[0].Labels.Labels {
		names = append(names, l.Name+"="+l.Value)
	}
	if got := strings.Join(names, ","); got != "__name__=prioby_net,comm=app,container=abc,container_id=abc,node=n1,prioby_version=dev" {
		t.Errorf("labels %s", got)
	}
	if err := writeRaw(context.Background(), srv.URL, "", ss); err != nil || auth != "" {
		t.Errorf("no token must send no header: %q %v", auth, err)
	}
}

func TestSenderRetriesAndDrops(t *testing.T) {
	var up atomic.Bool
	var got []string
	srv := parcaServer(t, func(w http.ResponseWriter, _ *http.Request, b string) bool {
		if !up.Load() {
			http.Error(w, "down", http.StatusServiceUnavailable)
			return true
		}
		for _, n := range []string{"w1", "w2", "w3", "w4"} {
			if strings.Contains(b, `"value":"`+n+`"`) {
				got = append(got, n)
			}
		}
		return false
	})
	m := &metrics{}
	s := &sender{server: srv.URL, max: 2, m: m}
	ctx := context.Background()
	s.send(ctx, window("w1"))
	s.send(ctx, window("w2"))
	s.send(ctx, window("w3")) // w1 dropped: only 2 kept
	if len(s.pending) != 2 || m.windowsDropped.Load() != 1 || m.writeErrors.Load() != 3 || m.pendingWindows.Load() != 2 {
		t.Fatalf("pending %d dropped %d errors %d", len(s.pending), m.windowsDropped.Load(), m.writeErrors.Load())
	}
	up.Store(true)
	s.send(ctx, window("w4"))
	if strings.Join(got, ",") != "w2,w3,w4" || len(s.pending) != 0 || m.seriesWritten.Load() != 3 || m.lastWrite.Load() == 0 {
		t.Fatalf("written %v pending %d series %d", got, len(s.pending), m.seriesWritten.Load())
	}
	s.send(ctx, nil) // empty window: nothing written, nothing kept
	if len(s.pending) != 0 {
		t.Fatal("empty window kept")
	}
}

func TestMetricsText(t *testing.T) {
	r := newTraceReporter(1)
	r.traces.Add(12)
	r.missed.Add(6)
	r.j.dropped, r.inj.dropped = 3, 5
	m := &metrics{r: r, lock: &waitProbe{}}
	m.waits = []*waitProbe{m.lock, {}}
	m.lock.tracesLost.Add(4)
	m.waits[1].tracesLost.Add(5)
	m.writeErrors.Add(2)
	m.lock.idleN.Add(7)
	m.lock.idleNs.Add(2_500_000_000)
	var b strings.Builder
	m.write(&b)
	for _, want := range []string{"prioby_traces_total 12\n", "prioby_net_unjoined_total 3\n", "prioby_in_unjoined_total 5\n", "prioby_handoff_missed_total 6\n", "prioby_lock_idle_dropped_total 7\n", "prioby_lock_idle_dropped_seconds_total 2.5\n", "prioby_ring_lost_total 0\n", "prioby_traces_lost_total 9\n", "prioby_waits_lost_total 0\n", "prioby_write_errors_total 2\n", `prioby_build_info{version="dev"} 1` + "\n", "# TYPE prioby_pending_windows gauge\n"} {
		if !strings.Contains(b.String(), want) {
			t.Errorf("missing %q in:\n%s", want, b.String())
		}
	}
}

func TestStatusJSON(t *testing.T) {
	r := newTraceReporter(1)
	r.traces.Add(12)
	m := &metrics{r: r, node: "n1", checks: []check{{name: "BTF", ok: true}, {name: "arch", detail: "tested on arm64 only"}, {name: "tracefs", detail: "mount it", fatal: true}}}
	m.warn("net: DNS lookups are not timed", "no such function") // after the start too
	m.windowsDropped.Add(4)
	var b strings.Builder
	if err := m.status(&b); err != nil {
		t.Fatal(err)
	}
	var got struct {
		Node           string
		WindowsDropped uint64
		Traces         uint64
		CPU            string
		Untimed        []untimedConn
		Checks         []struct{ Name, Status, Detail string }
	}
	if err := json.Unmarshal([]byte(b.String()), &got); err != nil {
		t.Fatal(err)
	}
	if got.Node != "n1" || got.WindowsDropped != 4 || got.Traces != 12 || got.CPU != "off" || got.Untimed == nil || len(got.Checks) != 4 || got.Checks[3].Status != "warn" ||
		got.Checks[0].Status != "ok" || got.Checks[1].Status != "warn" || got.Checks[2].Status != "fail" || got.Checks[2].Detail != "mount it" {
		t.Errorf("status: %s", b.String())
	}
}

func TestSenderDropsRejectedWindow(t *testing.T) {
	var got []string
	srv := parcaServer(t, func(w http.ResponseWriter, _ *http.Request, b string) bool {
		if strings.Contains(b, `"value":"bad"`) {
			http.Error(w, "too large", http.StatusRequestEntityTooLarge)
			return true
		}
		if strings.Contains(b, `"value":"slow"`) {
			http.Error(w, "slow down", http.StatusTooManyRequests)
			return true
		}
		got = append(got, "ok")
		return false
	})
	m := &metrics{}
	s := &sender{server: srv.URL, max: 30, m: m}
	s.send(context.Background(), window("bad"))
	s.send(context.Background(), window("good")) // a rejected window neither blocks the next nor is sent again
	if len(got) != 1 || s.outcome(1) != "flushed 1 series" || m.windowsDropped.Load() != 1 || m.writeErrors.Load() != 1 {
		t.Fatalf("written %v pending %d dropped %d errors %d", got, len(s.pending), m.windowsDropped.Load(), m.writeErrors.Load())
	}
	s.refused = 3 // one write of several
	if o := s.outcome(10); o != "flushed 7 series, 3 refused by Parca" {
		t.Errorf("a window refused in part: %s", o)
	}
	s.send(context.Background(), window("slow")) // 429: transient, kept
	if len(s.pending) != 1 || m.windowsDropped.Load() != 1 {
		t.Fatalf("429: pending %d dropped %d", len(s.pending), m.windowsDropped.Load())
	}
}

// The certificate is read again for each connection: one renewed on disk needs no restart, which would lose the kept windows.
func TestUseClientCert(t *testing.T) {
	old := httpClient
	defer func() { httpClient = old }()
	if err := useClientCert("", ""); err != nil || httpClient != old {
		t.Fatalf("none: %v", err)
	}
	if err := useClientCert("c.pem", ""); err == nil {
		t.Fatal("cert without key accepted")
	}
	if err := useClientCert("/nonexistent/c.pem", "/nonexistent/k.pem"); err == nil {
		t.Fatal("missing files accepted")
	}
	cert, key := filepath.Join(t.TempDir(), "c.pem"), filepath.Join(t.TempDir(), "k.pem")
	issue := func(serial int64) {
		pub, priv, _ := ed25519.GenerateKey(nil)
		c := &x509.Certificate{SerialNumber: big.NewInt(serial), NotAfter: time.Now().Add(time.Hour)}
		der, err := x509.CreateCertificate(rand.Reader, c, c, pub, priv)
		if err != nil {
			t.Fatal(err)
		}
		pk, _ := x509.MarshalPKCS8PrivateKey(priv)
		_ = writeFile(cert, string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})))
		_ = writeFile(key, string(pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: pk})))
	}
	var seen int64
	srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seen = r.TLS.PeerCertificates[0].SerialNumber.Int64()
		_, _ = io.WriteString(w, "{}")
	}))
	srv.TLS = &tls.Config{ClientAuth: tls.RequireAnyClientCert}
	srv.StartTLS()
	defer srv.Close()
	for serial := int64(1); serial <= 2; serial++ {
		issue(serial)
		if serial == 1 {
			if err := useClientCert(cert, key); err != nil {
				t.Fatal(err)
			}
			httpClient.Transport.(*http.Transport).TLSClientConfig.InsecureSkipVerify = true
		}
		if err := writeRaw(context.Background(), srv.URL, "", window("w")); err != nil || seen != serial {
			t.Errorf("certificate %d on disk, the server saw %d: %v", serial, seen, err)
		}
		srv.CloseClientConnections()
		httpClient.CloseIdleConnections() // or the next request can still go out on the connection that was just closed
	}
}

// Only Parca's own answer means stored. A window stays for every answer that can change, and goes when it cannot.
func TestSenderAnswers(t *testing.T) {
	logs := captureLog(t)
	for _, c := range []struct {
		code       int
		loc, body  string
		kept, says string
	}{
		{302, "/login", "", "kept 1 series", "PRIOBY_TOKEN"},
		{307, "/login?state=abc", "", "kept 1 series", "sends on to /login: "},
		{200, "", "<html>Sign in</html>", "kept 1 series", "not Parca's answer"},
		{401, "", "no", "kept 1 series", "401"},
		{404, "", "no route", "kept 1 series", "404"},
		{429, "", "slow down", "kept 1 series", "429"},
		{503, "", "down", "kept 1 series", "503"},
		{400, "", `{"code":3, "message":"read tcp 10.0.0.1:7070->10.0.0.2:5: i/o timeout"}`, "kept 1 series", "i/o timeout"},
		{400, "", `{"code":3, "message":"failed to parse profile"}`, "lost 1 series: refused by Parca", "parse"},
		{413, "", "too large", "lost 1 series: refused by Parca", "413"},
	} {
		asked := 0
		srv := parcaServer(t, func(w http.ResponseWriter, r *http.Request, _ string) bool {
			asked++
			if r.URL.Path == "/login" { // what a client that follows the redirect sees
				return false
			}
			w.Header().Set("Location", c.loc)
			w.WriteHeader(c.code)
			_, _ = io.WriteString(w, c.body)
			return true
		})
		s := &sender{server: srv.URL, max: 30, m: &metrics{}}
		s.send(context.Background(), window("w"))
		kept := s.outcome(1)
		if l := logs(); kept != c.kept || asked != 1 || s.m.lastWrite.Load() != 0 || !strings.Contains(l, c.says) {
			t.Errorf("%d %s%s: %s after %d requests (want %s after 1), last write %d; logged %q (want %q in it)", c.code, c.loc, c.body, kept, asked, c.kept, s.m.lastWrite.Load(), l, c.says)
		}
	}
}

// The collector is stopped while Parca reads a write: that write is stored once, however long Parca needs, no other one
// begins, and the last flush sends the rest if there is time. A Parca that never answers holds the stop up until sender.end.
func TestWriteUnderWayAtTheStop(t *testing.T) {
	captureLog(t)
	for _, c := range []struct {
		answer time.Duration
		stored []string // by the write under way, then by the last flush
	}{{100 * time.Millisecond, []string{"a", "b"}}, {time.Second, []string{"a"}}, {time.Minute, nil}} {
		began := make(chan struct{}, 9)
		var stored []string
		srv := parcaServer(t, func(_ http.ResponseWriter, r *http.Request, body string) bool {
			began <- struct{}{}
			select {
			case <-time.After(c.answer): // stores it, also if nobody waits for the answer any more
				for _, name := range []string{"a", "b"} {
					if strings.Contains(body, `"value":"`+name+`"`) {
						stored = append(stored, name)
					}
				}
			case <-t.Context().Done():
			}
			return false
		})
		ctx, stop := context.WithCancel(context.Background())
		late, cancel := outlive(ctx, 500*time.Millisecond) // as main has them, but shorter
		end, giveUp := outlive(ctx, 1500*time.Millisecond)
		s, start := &sender{server: srv.URL, end: end, max: 30, m: &metrics{}}, time.Now()
		s.pending = append(encode(window("a")), encode(window("b"))...) // two that waited
		go func() { <-began; stop() }()
		s.send(ctx, nil)
		if took, n := time.Since(start), len(s.pending); took > 2*time.Second || n != 2-min(1, len(c.stored)) || !strings.HasPrefix(s.outcome(0), "kept") {
			t.Errorf("answer after %v: %d writes wait after %v (%s), want the first one ended and no other begun", c.answer, n, took, s.outcome(0))
		}
		if s.send(late, nil); !slices.Equal(stored, c.stored) {
			t.Errorf("answer after %v: stored %q, want %q", c.answer, stored, c.stored)
		}
		cancel()
		giveUp()
	}
}

// An outage is one line when it begins, and one when it is over.
func TestSenderLogsOutageOnce(t *testing.T) {
	logs := captureLog(t)
	var up atomic.Bool
	srv := parcaServer(t, func(w http.ResponseWriter, _ *http.Request, _ string) bool {
		if !up.Load() {
			w.WriteHeader(http.StatusInternalServerError)
		}
		return !up.Load()
	})
	s := &sender{server: srv.URL, max: 3, m: &metrics{}}
	for range 40 {
		s.send(context.Background(), window("w"))
	}
	if l := logs(); strings.Count(l, "\n") != 1 || *s.m.writeError.Load() == nil {
		t.Errorf("40 failed flushes logged %q", l)
	}
	up.Store(true)
	s.send(context.Background(), window("w"))
	s.send(context.Background(), window("w"))
	if l := logs(); strings.Count(l, "\n") != 1 || !strings.Contains(l, "37 windows dropped") || *s.m.writeError.Load() != nil {
		t.Errorf("the end of the outage logged %q", l)
	}
}

// captureLog collects what logf writes; each call of the result returns it and starts again.
func captureLog(t *testing.T) func() string {
	old := os.Stderr
	f, err := os.CreateTemp(t.TempDir(), "log")
	if err != nil {
		t.Fatal(err)
	}
	os.Stderr = f
	t.Cleanup(func() { os.Stderr = old; f.Close() })
	return func() string {
		b, _ := os.ReadFile(f.Name())
		_ = f.Truncate(0)
		_, _ = f.Seek(0, 0)
		return string(b)
	}
}

// A window of a busy node goes in several writes: a proxy's usual limit is 1 MiB. It counts as one window, sent or not.
func TestSenderSplitsWindow(t *testing.T) {
	var got, writes, largest int
	fail := 0
	srv := parcaServer(t, func(w http.ResponseWriter, _ *http.Request, b string) bool {
		if writes++; writes == fail {
			w.WriteHeader(http.StatusBadGateway)
			return true
		}
		got, largest = got+strings.Count(b, `"rawProfile"`), max(largest, len(b))
		return false
	})
	var ss []series
	for range 5 {
		ss = append(ss, busyWindow()...)
	}
	s := &sender{server: srv.URL, max: 2, m: &metrics{}}
	fail = 2
	s.send(context.Background(), ss) // its first part is stored, the second fails
	if n, _ := s.windows(); n != 1 || s.m.pendingWindows.Load() != 1 || writes != 2 {
		t.Fatalf("%d windows wait after %d writes", n, writes)
	}
	s.send(context.Background(), nil)
	if got != len(ss) || largest >= 1<<20 || len(s.pending) != 0 || s.m.windowsDropped.Load() != 0 {
		t.Errorf("%d of %d series stored in %d writes, the largest %d bytes; %d wait", got, len(ss), writes, largest, len(s.pending))
	}
	srv.Close()
	for range 4 {
		s.send(context.Background(), ss)
	}
	if n, _ := s.windows(); n != 2 || s.m.windowsDropped.Load() != 2 {
		t.Errorf("%d windows wait (want 2), %d dropped (want 2)", n, s.m.windowsDropped.Load())
	}
}

func TestAgentNodes(t *testing.T) {
	var q string
	answer := `{"series":[{"labelset":{"labels":[{"name":"node","value":"ob-node"}]}},{"labelset":{"labels":[{"name":"node","value":"a"}]}}]}`
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		q = r.URL.Query().Get("query") + " " + r.URL.Query().Get("sumBy")
		w.Write([]byte(answer))
	}))
	defer srv.Close()
	got, err := agentNodes(context.Background(), srv.URL, "")
	if err != nil || strings.Join(got, ",") != "a,ob-node" || q != "parca_agent:samples:count:cpu:nanoseconds:delta{} node" {
		t.Fatalf("nodes %v %v, query %q", got, err, q)
	}
	answer = "<!DOCTYPE html>" // Parca v0.30.1 without data
	if got, err = agentNodes(context.Background(), srv.URL, ""); len(got) != 0 || err != nil {
		t.Errorf("a new Parca: nodes %v %v", got, err)
	}
	for _, c := range []struct {
		agent []string
		err   error
		want  string
	}{
		{[]string{"a", "docker-host"}, nil, "ok    "},
		{nil, nil, "info  "},
		{[]string{"ob-node"}, nil, "warn  agent's node label: the agent writes node=ob-node, this collector node=docker-host"},
		{nil, io.EOF, "warn  agent's node label: cannot read"},
	} {
		if l := nodeLine("docker-host", c.agent, c.err); !strings.HasPrefix(l, c.want) {
			t.Errorf("%v %v: %s", c.agent, c.err, l)
		}
	}
}
