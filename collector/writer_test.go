package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func writeFile(p, s string) error { return os.WriteFile(p, []byte(s), 0o600) }

func window(name string) []series {
	a := newAgg(name, "wait", "nanoseconds")
	a.add(seriesKey{Comm: "app", PID: 7, Container: "abc"}, []frame{{Fn: "f"}}, 5)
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
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		auth = r.Header.Get("Authorization")
		b, _ := io.ReadAll(r.Body)
		json.Unmarshal(b, &body)
	}))
	defer srv.Close()
	ss := window("prioby_net")
	addLabels(context.Background(), ss, "n1", nil)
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
	if got := strings.Join(names, ","); got != "__name__=prioby_net,comm=app,container_id=abc,node=n1,pid=7,prioby_version=dev" {
		t.Errorf("labels %s", got)
	}
	if err := writeRaw(context.Background(), srv.URL, "", ss); err != nil || auth != "" {
		t.Errorf("no token must send no header: %q %v", auth, err)
	}
}

func TestSenderRetriesAndDrops(t *testing.T) {
	var up atomic.Bool
	var got []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !up.Load() {
			http.Error(w, "down", http.StatusServiceUnavailable)
			return
		}
		b, _ := io.ReadAll(r.Body)
		for _, n := range []string{"w1", "w2", "w3", "w4"} {
			if strings.Contains(string(b), `"value":"`+n+`"`) {
				got = append(got, n)
			}
		}
	}))
	defer srv.Close()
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
	n := func(v uint64) func() uint64 { return func() uint64 { return v } }
	m := &metrics{traces: n(12), unjoined: n(3), inUnjoined: n(5), missed: n(6), lock: &waitProbe{}}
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
	n := func(v uint64) func() uint64 { return func() uint64 { return v } }
	m := &metrics{traces: n(12), unjoined: n(3), inUnjoined: n(0), missed: n(0), node: "n1",
		checks: []check{{name: "BTF", ok: true}, {name: "arch", detail: "tested on arm64 only"}, {name: "tracefs", detail: "mount it", fatal: true}}}
	m.windowsDropped.Add(4)
	var b strings.Builder
	if err := m.status(&b); err != nil {
		t.Fatal(err)
	}
	var got struct {
		Node           string
		WindowsDropped uint64
		Traces         uint64
		Checks         []struct{ Name, Status, Detail string }
	}
	if err := json.Unmarshal([]byte(b.String()), &got); err != nil {
		t.Fatal(err)
	}
	if got.Node != "n1" || got.WindowsDropped != 4 || got.Traces != 12 || len(got.Checks) != 3 ||
		got.Checks[0].Status != "ok" || got.Checks[1].Status != "warn" || got.Checks[2].Status != "fail" || got.Checks[2].Detail != "mount it" {
		t.Errorf("status: %s", b.String())
	}
}

func TestSenderDropsRejectedWindow(t *testing.T) {
	var got []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		if strings.Contains(string(b), `"value":"bad"`) {
			http.Error(w, "too large", http.StatusRequestEntityTooLarge)
			return
		}
		if strings.Contains(string(b), `"value":"slow"`) {
			http.Error(w, "slow down", http.StatusTooManyRequests)
			return
		}
		got = append(got, "ok")
	}))
	defer srv.Close()
	m := &metrics{}
	s := &sender{server: srv.URL, max: 30, m: m}
	s.send(context.Background(), window("bad"))
	s.send(context.Background(), window("good")) // a rejected window neither blocks the next nor is sent again
	if len(got) != 1 || len(s.pending) != 0 || m.windowsDropped.Load() != 1 || m.writeErrors.Load() != 1 {
		t.Fatalf("written %v pending %d dropped %d errors %d", got, len(s.pending), m.windowsDropped.Load(), m.writeErrors.Load())
	}
	s.send(context.Background(), window("slow")) // 429: transient, kept
	if len(s.pending) != 1 || m.windowsDropped.Load() != 1 {
		t.Fatalf("429: pending %d dropped %d", len(s.pending), m.windowsDropped.Load())
	}
}

func TestUseClientCert(t *testing.T) {
	if err := useClientCert("", ""); err != nil || httpClient != http.DefaultClient {
		t.Fatalf("none: %v", err)
	}
	if err := useClientCert("c.pem", ""); err == nil {
		t.Fatal("cert without key accepted")
	}
	if err := useClientCert("/nonexistent/c.pem", "/nonexistent/k.pem"); err == nil {
		t.Fatal("missing files accepted")
	}
}

func TestAgentNodes(t *testing.T) {
	var q string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		q = r.URL.Query().Get("query") + " " + r.URL.Query().Get("sumBy")
		w.Write([]byte(`{"series":[{"labelset":{"labels":[{"name":"node","value":"ob-node"}]}},{"labelset":{"labels":[{"name":"node","value":"a"}]}}]}`))
	}))
	defer srv.Close()
	got, err := agentNodes(context.Background(), srv.URL, "")
	if err != nil || strings.Join(got, ",") != "a,ob-node" || q != "parca_agent:samples:count:cpu:nanoseconds:delta{} node" {
		t.Fatalf("nodes %v %v, query %q", got, err, q)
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

func TestPermanent(t *testing.T) {
	for code, want := range map[int]bool{400: true, 413: true, 401: false, 403: false, 408: false, 429: false, 500: false, 503: false} {
		if got := permanent(&statusError{code: code}); got != want {
			t.Errorf("%d: permanent=%v, want %v", code, got, want)
		}
	}
	if permanent(errors.New("dial: refused")) {
		t.Error("a network error is not permanent")
	}
}
