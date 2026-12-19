package main

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"sync/atomic"
)

// metrics for operators (-metrics :9464 serves them on /metrics, Prometheus text format).
type metrics struct {
	seriesWritten, writeErrors, windowsDropped atomic.Uint64
	pendingWindows, lastWrite                  atomic.Int64
	traces                                     func() uint64 // stacks received from the tracer
	unjoined                                   func() uint64 // network rounds whose two halves never met
	node                                       string
	checks                                     []check // the start-up host report (prioby -check)
}

func (m *metrics) write(w io.Writer) {
	for _, l := range []struct {
		name, typ, help string
		v               any
	}{
		{"prioby_build_info", "gauge", "Version of the collector.", fmt.Sprintf("{version=%q} 1", version)},
		{"prioby_traces_total", "counter", "Stacks received from the tracer for prioby's probes.", m.traces()},
		{"prioby_net_unjoined_total", "counter", "Network rounds dropped because the stack or the duration never arrived.", m.unjoined()},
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
}

// status is the JSON of /status: what the Prioby UI shows for each host.
func (m *metrics) status(w io.Writer) error {
	type checkJSON struct {
		Name   string `json:"name"`
		Status string `json:"status"` // ok, warn or fail, as prioby -check prints it
		Detail string `json:"detail,omitempty"`
	}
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
		"version":        version,
		"node":           m.node,
		"checks":         cs,
		"traces":         m.traces(),
		"netUnjoined":    m.unjoined(),
		"seriesWritten":  m.seriesWritten.Load(),
		"writeErrors":    m.writeErrors.Load(),
		"windowsDropped": m.windowsDropped.Load(),
		"pendingWindows": m.pendingWindows.Load(),
		"lastWrite":      m.lastWrite.Load(), // Unix seconds, 0 = none yet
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
