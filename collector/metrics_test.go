package main

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// What does not work now is a warning in /status, and gone when it works again.
func TestStatusNow(t *testing.T) {
	var down atomic.Bool
	mc := newMetaCache(listFunc(func() (map[string]map[string]string, error) {
		if down.Load() {
			return nil, errors.New("docker: connection refused")
		}
		return map[string]map[string]string{"abc": {"container": "shop"}}, nil
	}))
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
	down.Store(true)
	mc.labels(context.Background(), "new")
	m.warn("lock waits (-lock)", "skipped: it did not load")
	if w := warns(); !strings.Contains(w, "writes to Parca: ") || !strings.Contains(w, "1 windows wait") || !strings.Contains(w, "container labels: ") ||
		!strings.Contains(w, "docker: connection refused") || !strings.Contains(w, "lock waits (-lock): skipped") {
		t.Errorf("while all is wrong: %s", w)
	}
	down.Store(false)
	s.server = parcaServer(t, func(http.ResponseWriter, *http.Request, string) bool { return false }).URL
	s.send(context.Background(), nil)
	for i := 0; i < 200 && strings.Contains(warns(), "container labels"); i++ { // the next list, read because somebody looks
		time.Sleep(10 * time.Millisecond)
	}
	if w := warns(); w != "lock waits (-lock): skipped: it did not load" {
		t.Errorf("after both are back: %s", w)
	}
}

// A connection that is not timed names its container as the page names the app: on Kubernetes many are called app.
func TestStatusNamesConnections(t *testing.T) {
	id := func(c string) string { return strings.Repeat(c, 64) }
	conns := []untimedConn{{Comm: "node", Container: id("a"), Port: 6379}, {Comm: "node", Container: id("b")}, {Comm: "shop", Container: "shop.service"}, {Comm: "kworker"}}
	kube := &metrics{labels: newMetaCache(fakeSource{id("a"): {"container": "app", "workload": "shop-api", "namespace": "prod", "team": "x"}, id("b"): {"container": "db"}})}
	kube.labels.labels(context.Background(), id("a"))
	for m, want := range map[*metrics]string{
		kube: `[{"comm":"node","containerId":"` + id("a") + `","pid":0,"port":6379,"why":"","connections":0,"container":"app","workload":"shop-api","namespace":"prod"},` +
			`{"comm":"node","containerId":"` + id("b") + `","pid":0,"port":0,"why":"","connections":0,"container":"db"},` +
			`{"comm":"shop","containerId":"shop.service","pid":0,"port":0,"why":"","connections":0,"container":"shop.service"},{"comm":"kworker","pid":0,"port":0,"why":"","connections":0}]`,
		{}: `"containerId":"` + id("a") + `","pid":0,"port":6379,"why":"","connections":0,"container":"aaaaaaaaaaaa"}`, // nobody to ask
	} {
		if js, err := json.Marshal(m.named(conns)); err != nil || !strings.Contains(string(js), want) {
			t.Errorf("got  %s (%v)\nwant %s", js, err, want)
		}
	}
	if js, _ := json.Marshal(kube.named(nil)); string(js) != "[]" {
		t.Errorf("none: %s", js)
	}
}

// Losses are said when they matter: over 1% of what was measured in the last minute.
func TestTally(t *testing.T) {
	captureLog(t)
	m := &metrics{}
	lost, skips := uint64(0), uint64(0)
	old := lossCounters
	lossCounters = func() (uint64, uint64, uint64) { return 0, lost, skips }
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
	// CPU samples (-ruby-cpu) carry nanoseconds where the others have their count
	lost += 250
	c := newCPUSampler(0, false, true, nil)
	c.ruby.add(seriesKey{PID: 7}, []frame{marker("Shop#checkout")}, 100)
	m.tally(c.flush(now, time.Minute), now)
	if s := minute(750); !strings.HasPrefix(s, "25% ") {
		t.Errorf("250 of 1000, beside CPU samples: %q", s)
	}
	skips = lost + 250 // not each skipped run of a probe is a call
	if s := minute(750); !strings.HasPrefix(s, "up to 25% ") {
		t.Errorf("250 skipped runs beside 750 calls: %q", s)
	}
}
