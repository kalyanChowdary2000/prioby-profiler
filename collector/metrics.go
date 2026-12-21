package main

import (
	"encoding/json"
	"fmt"
	"io"
	"maps"
	"net/http"
	"slices"
	"sync/atomic"
)

// metrics for operators (-metrics :9464 serves them on /metrics, Prometheus text format).
type metrics struct {
	seriesWritten, writeErrors, windowsDropped atomic.Uint64
	pendingWindows, lastWrite                  atomic.Int64
	traces                                     func() uint64 // stacks received from the tracer
	unjoined                                   func() uint64 // network rounds whose two halves never met
	inUnjoined                                 func() uint64 // the same for incoming requests
	missed                                     func() uint64 // hand-off rounds whose waker's stack did not arrive
	lock                                       *waitProbe    // -lock: its idle Go futex waits dropped; nil without -lock (set before serve, never changed)
	waits                                      []*waitProbe  // the wait probes running (set before serve, never changed)
	node                                       string
	checks                                     []check // the start-up host report (prioby -check)
}

// idleWaits is the idle Go runtime futex waits that -lock dropped: count and seconds.
func (m *metrics) idleWaits() (uint64, float64) {
	if m.lock == nil {
		return 0, 0
	}
	return m.lock.idleN.Load(), float64(m.lock.idleNs.Load()) / 1e9
}

// tracesLost: picked waits whose stack never arrived, over the wait probes (their time is kept).
func (m *metrics) tracesLost() (n uint64) {
	for _, w := range m.waits {
		n += w.tracesLost.Load()
	}
	return n
}

func (m *metrics) write(w io.Writer) {
	idleN, idleS := m.idleWaits()
	for _, l := range []struct {
		name, typ, help string
		v               any
	}{
		{"prioby_build_info", "gauge", "Version of the collector.", fmt.Sprintf("{version=%q} 1", version)},
		{"prioby_traces_total", "counter", "Stacks received from the tracer for prioby's probes.", m.traces()},
		{"prioby_net_unjoined_total", "counter", "Network rounds whose stack and duration never met (a duration alone is still counted, as [not unwound]).", m.unjoined()},
		{"prioby_in_unjoined_total", "counter", "Incoming requests whose stack and duration never met (a duration alone is still counted, as [not unwound]).", m.inUnjoined()},
		{"prioby_ring_lost_total", "counter", "Network rounds, incoming requests and Go calls lost because a probe's ring buffer was full.", ringLost.sum()},
		{"prioby_traces_lost_total", "counter", "Stacks of fsync, lock, file and run-queue waits the tracer had no room for; their time is still counted, under the process's other stacks or [not unwound].", m.tracesLost()},
		{"prioby_waits_lost_total", "counter", "fsync and lock waits lost because more threads were inside one at once than the probe's table holds.", waitsLost.sum()},
		{"prioby_go_calls_dropped_total", "counter", "Go calls and waits dropped because their process could not be read (exited, executable not found).", grpcDropped.Load()},
		{"prioby_handoff_missed_total", "counter", "Hand-off rounds charged to the hand-off thread because the waking thread's stack did not arrive.", m.missed()},
		{"prioby_lock_idle_dropped_total", "counter", "Futex waits of idle Go runtime threads that -lock left out.", idleN},
		{"prioby_lock_idle_dropped_seconds_total", "counter", "Seconds of the futex waits of idle Go runtime threads that -lock left out.", idleS},
		{"prioby_series_written_total", "counter", "Series written to Parca.", m.seriesWritten.Load()},
		{"prioby_write_errors_total", "counter", "Failed writes to Parca (the window is retried).", m.writeErrors.Load()},
		{"prioby_windows_dropped_total", "counter", "Flush windows dropped because Parca stayed unreachable or rejected them (HTTP 4xx).", m.windowsDropped.Load()},
		{"prioby_pending_windows", "gauge", "Flush windows waiting to be written.", m.pendingWindows.Load()},
		{"prioby_last_write_timestamp_seconds", "gauge", "Unix time of the last successful write.", m.lastWrite.Load()},
	} {
		v := fmt.Sprint(" ", l.v)
		if s, ok := l.v.(string); ok {
			v = s
		}
		fmt.Fprintf(w, "# HELP %s %s\n# TYPE %s %s\n%s%s\n", l.name, l.help, l.name, l.typ, l.name, v)
	}
	sh := shifts()
	fmt.Fprint(w, "# HELP prioby_sampling_shift Sampling shift per stream: about 1 in 2^shift events is unwound (net, connect, dns, in), or those under 2^shift ns are sampled (the others).\n# TYPE prioby_sampling_shift gauge\n")
	for _, n := range slices.Sorted(maps.Keys(sh)) {
		fmt.Fprintf(w, "prioby_sampling_shift{stream=%q} %d\n", n, sh[n])
	}
}

// status is the JSON of /status: what the Prioby UI shows for each host.
func (m *metrics) status(w io.Writer) error {
	type checkJSON struct {
		Name   string `json:"name"`
		Status string `json:"status"` // ok, warn or fail, as prioby -check prints it
		Detail string `json:"detail,omitempty"`
	}
	idleN, idleS := m.idleWaits()
	cs := []checkJSON{}
	for _, c := range m.checks {
		j := checkJSON{Name: c.name, Status: "ok"}
		if !c.ok {
			j.Status, j.Detail = "warn", c.detail
			if c.fatal {
				j.Status = "fail"
			}
		}
		cs = append(cs, j)
	}
	return json.NewEncoder(w).Encode(map[string]any{
		"version":                version,
		"node":                   m.node,
		"checks":                 cs,
		"traces":                 m.traces(),
		"netUnjoined":            m.unjoined(),
		"inUnjoined":             m.inUnjoined(),
		"ringLost":               ringLost.sum(),
		"tracesLost":             m.tracesLost(),
		"waitsLost":              waitsLost.sum(),
		"goCallsDropped":         grpcDropped.Load(),
		"handoffMissed":          m.missed(),
		"lockIdleDropped":        idleN,
		"lockIdleDroppedSeconds": idleS,
		"shifts":                 shifts(),
		"seriesWritten":          m.seriesWritten.Load(),
		"writeErrors":            m.writeErrors.Load(),
		"windowsDropped":         m.windowsDropped.Load(),
		"pendingWindows":         m.pendingWindows.Load(),
		"lastWrite":              m.lastWrite.Load(), // Unix seconds, 0 = none yet
	})
}

func (m *metrics) serve(addr string) {
	mux := http.NewServeMux()
	mux.HandleFunc("/metrics", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/plain; version=0.0.4")
		m.write(w)
	})
	mux.HandleFunc("/status", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = m.status(w)
	})
	go func() {
		if err := http.ListenAndServe(addr, mux); err != nil {
			logf("metrics: %v", err)
		}
	}()
}
