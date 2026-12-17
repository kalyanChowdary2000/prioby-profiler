package main

import (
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
		{"prioby_windows_dropped_total", "counter", "Flush windows dropped because Parca stayed unreachable.", m.windowsDropped.Load()},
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

func (m *metrics) serve(addr string) {
	mux := http.NewServeMux()
	mux.HandleFunc("/metrics", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/plain; version=0.0.4")
		m.write(w)
	})
	go func() {
		if err := http.ListenAndServe(addr, mux); err != nil {
			logf("metrics: %v", err)
		}
	}()
}
