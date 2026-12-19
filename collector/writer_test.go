package main

import (
	"context"
	"encoding/json"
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
	if got := strings.Join(names, ","); got != "__name__=prioby_net,comm=app,container_id=abc,node=n1,pid=7" {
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
	m := &metrics{traces: n(12), unjoined: n(3), inUnjoined: n(5), missed: n(6)}
	m.writeErrors.Add(2)
	var b strings.Builder
	m.write(&b)
	for _, want := range []string{"prioby_traces_total 12\n", "prioby_net_unjoined_total 3\n", "prioby_in_unjoined_total 5\n", "prioby_handoff_missed_total 6\n", "prioby_ring_lost_total 0\n", "prioby_write_errors_total 2\n", `prioby_build_info{version="dev"} 1` + "\n", "# TYPE prioby_pending_windows gauge\n"} {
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
