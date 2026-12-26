package main

import (
	"encoding/json"
	"fmt"
	"io"
	"maps"
	"net/http"
	"slices"
	"sync"
	"sync/atomic"
	"time"
)

// metrics for operators (-metrics :9464 serves them on /metrics, Prometheus text format).
type metrics struct {
	seriesWritten, writeErrors, windowsDropped atomic.Uint64
	pendingWindows, lastWrite                  atomic.Int64
	r                                          *traceReporter        // its np and cpu are set before serve, and never changed after it
	lock                                       *waitProbe            // -lock: its idle Go futex waits dropped; nil without -lock (set before serve, never changed)
	waits                                      []*waitProbe          // the wait probes running (set before serve, never changed)
	calls                                      *callCounter          // -calls; nil: off (set before serve, never changed)
	labels                                     *metaCache            // nil: off
	writeError                                 atomic.Pointer[error] // why the last write failed; nil or a nil error: it did not
	node                                       string
	mu                                         sync.Mutex
	checks                                     []check // the start-up host report (prioby -check), and what did not work since

	counted, lost uint64    // waits and calls written since the minute began, and lost before it (tally)
	minute        time.Time // its begin
	loss          atomic.Pointer[string]
}

// warn says that a part does not work here: in the log, and in /status once run has a metrics to keep it.
var warn = func(name, detail string) { logf("%s: %s", name, detail) }

func (m *metrics) warn(name, detail string) {
	logf("%s: %s", name, detail)
	m.mu.Lock()
	defer m.mu.Unlock()
	if len(m.checks) < 100 { // one per program without names (nameless), say
		m.checks = append(m.checks, check{name: name, detail: detail})
	}
}

// now is what does not work at this moment; it is gone when the trouble is.
func (m *metrics) now() (cs []check) {
	if err := m.writeError.Load(); err != nil && *err != nil {
		cs = append(cs, check{name: "writes to Parca", detail: fmt.Sprintf("%v; %d windows wait to be sent again, %d were dropped since the start", *err, m.pendingWindows.Load(), m.windowsDropped.Load())})
	}
	if err := m.labels.trouble(); err != nil {
		cs = append(cs, check{name: "container labels", detail: fmt.Sprintf("new containers show by their ID only, without a name or version: %v", err)})
	}
	if l := m.loss.Load(); l != nil && *l != "" {
		cs = append(cs, check{name: "exact counts", detail: *l})
	}
	for _, n := range m.calls.missing() {
		cs = append(cs, check{name: "calls of " + n + " (-calls)", detail: "no program that runs has a function of this name: use the name that Parca shows; a small one may be inlined, and a stripped program has none"})
	}
	return cs
}

var lossCounters = func() (ring, room, skips uint64) { return ringLost.sum(), waitsLost.sum(), skipped.sum() }

// tally notes the waits and calls of a window, and says once a minute what share of them was lost, if it is over 1%.
func (m *metrics) tally(ss []series, now time.Time) {
	for _, s := range ss {
		// prioby_cpu has nanoseconds there, and each call of prioby_slow is in prioby_net too
		if len(s.prof.SampleType) == 2 && s.prof.SampleType[1].Unit == "count" && s.labels["__name__"] != "prioby_slow" {
			for _, x := range s.prof.Sample {
				m.counted += uint64(x.Value[1])
			}
		}
	}
	if now.Sub(m.minute) < time.Minute {
		return
	}
	ring, room, skips := lossCounters()
	lost := ring + max(room, skips) // a run that was skipped is a wait without its start or end, or nothing: a server's reply, say
	if l := lost - m.lost; !m.minute.IsZero() {
		var says string
		if l*100 > m.counted+l {
			most := ""
			if skips > room {
				most = "up to "
			}
			says = fmt.Sprintf("%s%.0f%% of the waits and calls of the last minute are missing (%d of %d), so the numbers are that much too low; since the start, %d came while a ring buffer was full, %d had no room in the kernel's return probes, and %d probe runs were skipped by the kernel",
				most, 100*float64(l)/float64(m.counted+l), l, m.counted+l, ring, room, skips)
			if old := m.loss.Load(); old == nil || *old == "" {
				logf("exact counts: %s", says)
			}
		}
		m.loss.Store(&says)
	}
	m.counted, m.lost, m.minute = 0, lost, now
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
		{"prioby_traces_total", "counter", "Stacks received from the tracer for prioby's probes.", m.r.traces.Load()},
		{"prioby_net_unjoined_total", "counter", "Network calls whose stack and duration never met (a duration alone is still counted, like the calls not unwound).", m.r.j.unjoined()},
		{"prioby_in_unjoined_total", "counter", "Incoming requests whose stack and duration never met (a duration alone is still counted, like the requests not unwound).", m.r.inj.unjoined()},
		{"prioby_ring_lost_total", "counter", "Network calls, incoming requests and Go calls lost because a probe's ring buffer was full.", ringLost.sum()},
		{"prioby_traces_lost_total", "counter", "Stacks of fsync, lock, file and run-queue waits the tracer had no room for; their time is still counted, under the process's other stacks or [not unwound].", m.tracesLost()},
		{"prioby_waits_lost_total", "counter", "fsync, lock and file waits not counted because more threads were inside one at once than the probe has room for, or the kernel skipped the probe.", waitsLost.sum()},
		{"prioby_probe_skipped_total", "counter", "Runs of the kernel probes that the kernel skipped because another eBPF program held the CPU (busy hosts); a wait that loses its start or end this way is not counted.", skipped.sum()},
		{"prioby_go_calls_dropped_total", "counter", "Go calls and waits dropped because their process could not be read (exited, executable not found).", grpcDropped.Load()},
		{"prioby_handoff_missed_total", "counter", "Hand-off calls charged to the hand-off thread because the waking thread's stack did not arrive.", m.r.missed.Load()},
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
	fmt.Fprint(w, "# HELP prioby_sampling_shift Sampling per stream: calls and requests have a few of each shape unwound every 2^shift ns (net, connect, dns, in); waits are sampled if they took under 2^shift ns (the others).\n# TYPE prioby_sampling_shift gauge\n")
	for _, n := range slices.Sorted(maps.Keys(sh)) {
		fmt.Fprintf(w, "prioby_sampling_shift{stream=%q} %d\n", n, sh[n])
	}
}

// checkJSON is one of the checks in /status.
type checkJSON struct {
	Name   string `json:"name"`
	Status string `json:"status"` // ok, warn or fail, as prioby -check prints it
	Detail string `json:"detail,omitempty"`
}

// namedConn is a connection that is not timed, with the names of its container that the page calls an app by.
type namedConn struct {
	untimedConn
	Name      string `json:"container,omitempty"`
	Workload  string `json:"workload,omitempty"`
	Namespace string `json:"namespace,omitempty"`
}

func (m *metrics) named(conns []untimedConn) []namedConn {
	out := []namedConn{}
	for _, c := range conns {
		l := m.labels.known(c.Container)
		out = append(out, namedConn{c, l["container"], l["workload"], l["namespace"]})
	}
	return out
}

// status is the JSON of /status: what the Prioby UI shows for each host.
func (m *metrics) status(w io.Writer) error {
	idleN, idleS := m.idleWaits()
	cs := []checkJSON{}
	m.mu.Lock()
	all := slices.Concat(m.checks, m.now())
	m.mu.Unlock()
	for _, c := range all {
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
		"cpu":                    m.r.cpu.state(),
		"untimed":                m.named(m.r.np.untimed()),
		"traces":                 m.r.traces.Load(),
		"netUnjoined":            m.r.j.unjoined(),
		"inUnjoined":             m.r.inj.unjoined(),
		"ringLost":               ringLost.sum(),
		"tracesLost":             m.tracesLost(),
		"waitsLost":              waitsLost.sum(),
		"probeSkipped":           skipped.sum(),
		"goCallsDropped":         grpcDropped.Load(),
		"handoffMissed":          m.r.missed.Load(),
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
