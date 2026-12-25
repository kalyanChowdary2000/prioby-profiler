package main

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// What does not work now is a warning in /status, and gone when it works again.
func TestStatusNow(t *testing.T) {
	labels := map[string]map[string]string{"abc": {"container": "shop"}}
	var down error
	mc := newMetaCache(listFunc(func() (map[string]map[string]string, error) { return labels, down }))
	mc.every = 0
	m := &metrics{r: newTraceReporter(1), labels: mc}
	captureLog(t)
	warns := func() string {
		var b strings.Builder
		if err := m.status(&b); err != nil {
			t.Fatal(err)
		}
		var st struct{ Checks []checkJSON }
		_ = json.Unmarshal([]byte(b.String()), &st)
		var out []string
		for _, c := range st.Checks {
			if c.Status == "warn" {
				out = append(out, c.Name+": "+c.Detail)
			}
		}
		return strings.Join(out, "\n")
	}
	if w := warns(); w != "" {
		t.Errorf("nothing is wrong: %s", w)
	}
	srv := httptest.NewServer(http.NotFoundHandler())
	srv.Close()
	s := &sender{server: srv.URL, max: 30, m: m}
	s.send(context.Background(), window("w"))
	down = errors.New("docker: connection refused")
	mc.labels(context.Background(), "new")
	m.warn("lock waits (-lock)", "skipped: it did not load")
	if w := warns(); !strings.Contains(w, "writes to Parca: ") || !strings.Contains(w, "1 windows wait") || !strings.Contains(w, "container labels: ") ||
		!strings.Contains(w, "docker: connection refused") || !strings.Contains(w, "lock waits (-lock): skipped") {
		t.Errorf("while all is wrong: %s", w)
	}
	down = nil
	mc.labels(context.Background(), "new2")
	s.server = parcaServer(t, func(http.ResponseWriter, *http.Request, string) bool { return false }).URL
	s.send(context.Background(), nil)
	if w := warns(); w != "lock waits (-lock): skipped: it did not load" {
		t.Errorf("after both are back: %s", w)
	}
}

// Losses are said when they matter: over 1% of what was measured in the last minute.
func TestTally(t *testing.T) {
	captureLog(t)
	m := &metrics{}
	lost := uint64(0)
	old := lossCounters
	lossCounters = func() (ring, room, skips uint64) { return 0, lost, 0 }
	defer func() { lossCounters = old }()
	now := time.Unix(1000, 0)
	minute := func(n int64) string {
		a := newAgg("prioby_fsync", "fsync_wait", "nanoseconds")
		a.addRest(seriesKey{PID: 7}, 1e6*n, n)
		now = now.Add(time.Minute)
		m.tally(a.flush(now, time.Minute), now)
		if m.loss.Load() == nil {
			return ""
		}
		return *m.loss.Load()
	}
	minute(1000)
	lost = 5
	if s := minute(1000); s != "" {
		t.Errorf("5 of 1005: %s", s)
	}
	lost += 250
	if s := minute(750); !strings.HasPrefix(s, "25% of the waits and calls of the last minute are missing (250 of 1000)") {
		t.Errorf("250 of 1000: %s", s)
	}
	if s := minute(1000); s != "" {
		t.Errorf("a minute without a loss: %s", s)
	}
}
