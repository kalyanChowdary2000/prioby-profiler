// prioby (named fwcollector before D27): a companion to stock Parca. It runs the OTel eBPF profiler's tracer
// (Parca's fork) WITHOUT perf sampling, adds its own kprobes for fsync, outgoing TCP rounds,
// lock waits, file reads and writes, run-queue delay and incoming HTTP requests, lets the tracer
// unwind and name the stacks, times Go waits per goroutine with uprobes, and writes the result to the
// Parca server's WriteRaw API as prioby_fsync, prioby_net, prioby_lock, prioby_fileio, prioby_runq,
// prioby_chan, prioby_gc and prioby_in profiles.
package main

import (
	"context"
	"flag"
	"fmt"
	"net/url"
	"os"
	"os/signal"
	"runtime/debug"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
	"time"

	"go.opentelemetry.io/ebpf-profiler/interpreter/interpreterconfig"
	"go.opentelemetry.io/ebpf-profiler/libpf"
	"go.opentelemetry.io/ebpf-profiler/reporter"
	"go.opentelemetry.io/ebpf-profiler/reporter/samples"
	"go.opentelemetry.io/ebpf-profiler/times"
	"go.opentelemetry.io/ebpf-profiler/tracer"
)

type traceReporter struct {
	net              *agg
	slow             *slowest
	waits            map[string]*waitProbe // prioby_fsync, prioby_lock, prioby_fileio, prioby_runq by sample type; set before tracing starts
	j                *joiner
	fr               *frameStats
	traces           atomic.Uint64
	handoffs, missed atomic.Uint64 // rounds charged to the waking thread; wakers' stacks that did not arrive
	gp               *grpcProbe    // nil: Go HTTP requests are not timed per caller
	in               *agg          // prioby_in: incoming HTTP requests, joined by inj like rounds
	cpu              *agg          // -ruby-cpu: perf-event CPU samples of Ruby threads (prioby_cpu); nil: off
	inj              *joiner
	routes           *routes
}

// httpWriters send the requests of Go's net/http client from goroutines of their own (HTTP/1.1, HTTP/2).
var httpWriters = []string{"net/http.(*persistConn).writeLoop", "net/http.(*http2clientStream).doRequest"}

func hasFrame(fs []frame, fns []string) bool {
	for _, f := range fs {
		if slices.Contains(fns, f.Fn) {
			return true
		}
	}
	return false
}

// round adds a joined network round, under its waker's stack if a hand-off thread sent it.
func (r *traceReporter) round(h half) {
	fs, ok := r.j.withWaker(h)
	if h.wid != 0 {
		if ok {
			r.handoffs.Add(1)
		} else {
			r.missed.Add(1)
		}
	}
	netStreams[min(h.kind>>4&3, 2)].seen() // kindUnix (0x40): stream 0, the TCP rounds'
	k := h.key
	k.DPort, k.Kind = h.dport, h.kind
	if r.gp != nil && hasFrame(fs, httpWriters) && r.gp.timesHTTP(uint32(k.PID)) {
		fs = dropFrames // the same request is timed under its caller (grpc.go), with its share of the rounds not unwound
	}
	claimNs, claimN := coinClaim(h.dur, h.s)
	r.netCall(k, fs, h.dur, h.start, claimNs, claimN)
}

// onDur takes the duration side of a round (net.bpf.c): one not unwound is added at once, never joined.
func (r *traceReporter) onDur(id uint64, e netEvent) {
	if id&noStackBit != 0 {
		r.netCall(seriesKey{PID: int64(e.pid), DPort: e.dport, Kind: e.kind}, nil, e.dur, e.start, 0, 0)
		return
	}
	e.s = idShift(id)
	if h, ok := r.j.addDur(id, e, time.Now()); ok {
		r.round(h)
	}
}

// netCall adds one timed network call (start: unix ns) to prioby_net, in its latency bucket, with its
// claim on the calls not unwound (addW), and offers it to prioby_slow. fs nil: a call not unwound.
func (r *traceReporter) netCall(k seriesKey, fs []frame, dur uint64, start int64, claimNs, claimN float64) {
	if k.Proto == "" && k.Kind&0xf0 != kindUDP && k.Kind&0xf0 != kindUnix {
		k.Proto = "tcp" // every call carries proto: Parca's regex matchers never match a missing label
	}
	k.Le = leOf(dur)
	if fs == nil {
		r.net.addRest(k, int64(dur), 1)
		fs = notUnwound
	} else {
		r.net.addW(k, fs, int64(dur), claimNs, claimN)
	}
	if len(fs) == 1 && fs[0] == dropFrames[0] {
		return
	}
	k.Le, k.Start, k.Dur = 0, start, dur
	r.slow.add(k, fs)
}

// onReq takes the rest of an incoming request (in.bpf.c, or in.go sweep): one not unwound is added at once.
func (r *traceReporter) onReq(id uint64, e netEvent) {
	if id&noStackBit != 0 {
		r.in.addRest(r.reqKey(seriesKey{PID: int64(e.pid)}, e), int64(e.dur), 1)
		return
	}
	e.s = idShift(id)
	if h, ok := r.inj.addDur(id, e, time.Now()); ok {
		r.request(h)
	}
}

// request adds a joined incoming HTTP request to prioby_in.
func (r *traceReporter) request(h half) {
	inStream.seen()
	claimNs, claimN := coinClaim(h.dur, h.s)
	r.in.addW(r.reqKey(h.key, h.netEvent), h.frames, int64(h.dur), claimNs, claimN)
}

func (r *traceReporter) reqKey(k seriesKey, e netEvent) seriesKey {
	k.Route, k.Status, k.Port, k.Le = r.routes.of(k.PID, e.line), statusClass(e.status), e.dport, leOf(e.dur)
	return k
}

func (r *traceReporter) ReportTraceEvent(t *libpf.Trace, m *samples.TraceEventMeta) error {
	if m.ProfileType == nil || len(m.ProfileType.SampleTypes) == 0 {
		return nil
	}
	k := seriesKey{Comm: m.Comm.String(), Container: m.ContainerID.String(), PID: int64(m.PID)}
	if m.ProfileType.SampleTypes[0].Type == "samples" { // the tracer's perf-event CPU sample (-ruby-cpu): no context value
		if r.cpu != nil && hasRuby(t) { // the stock agent names every other language; Ruby only with the patched library
			r.cpu.add(k, toFrames(t), 1)
		}
		return nil
	}
	if len(m.ContextValues) == 0 {
		return nil
	}
	for _, h := range t.Frames {
		f := h.Value()
		r.fr.count(f.Type.String(), f.FunctionName.String())
	}
	switch m.ProfileType.SampleTypes[0].Type {
	case "net_wait":
		r.traces.Add(1)
		if id := m.ContextValues[0]; id&wakerBit != 0 {
			netStreams[0].seen()
			r.j.addWaker(id, toFrames(t), time.Now())
		} else if h, ok := r.j.addStack(id, k, toFrames(t), time.Now()); ok {
			r.round(h)
		}
	case "request_time":
		r.traces.Add(1)
		if h, ok := r.inj.addStack(m.ContextValues[0], k, toFrames(t), time.Now()); ok {
			r.request(h)
		}
	default:
		if w := r.waits[m.ProfileType.SampleTypes[0].Type]; w != nil {
			r.traces.Add(1)
			w.st.seen()
			w.received(uint32(m.PID), m.ContextValues[0])
			v, e, op := w.value(m.ContextValues[0])
			k.Op = op
			fs := toFrames(t)
			cNs, cN := ppsClaim(v, e)
			if op == "futex" && goIdle(fs) { // not contention, and nearly all of a Go app's futex time (docs/numbers.md)
				w.idleN.Add(1)
				w.idleNs.Add(v)
				w.learnGo(uint32(m.PID)) // its next ones are summed in the kernel, never unwound
				fs = dropFrames          // takes its share of the futex waits not unwound, then is left out
			}
			w.agg.addW(k, fs, int64(v), cNs, cN)
		}
	}
	return nil
}

// hasRuby: the trace has a Ruby frame (a thread running Ruby code, or C code that Ruby called).
func hasRuby(t *libpf.Trace) bool {
	for _, h := range t.Frames {
		if h.Value().Type == libpf.RubyFrame {
			return true
		}
	}
	return false
}

// setMemoryLimit: under a container memory limit (cgroup v2), the Go heap is held to 3/4 of it, so the
// garbage collector works harder near the limit instead of the collector being killed; the rest is for
// the eBPF maps and ring buffers, charged to the same limit. GOMEMLIMIT, if set, wins.
func setMemoryLimit() {
	if os.Getenv("GOMEMLIMIT") != "" {
		return
	}
	if n := cgroupMemoryMax(os.ReadFile); n > 0 {
		debug.SetMemoryLimit(n / 4 * 3)
		logf("memory: Go heap held to %d MiB (3/4 of the container's limit)", n/4*3>>20)
	}
}

// cgroupMemoryMax: this process's cgroup v2 memory.max in bytes; 0 if none (unlimited, cgroup v1, not readable).
func cgroupMemoryMax(read func(string) ([]byte, error)) int64 {
	b, err := read("/proc/self/cgroup")
	if err != nil {
		return 0
	}
	var path string
	for _, l := range strings.Split(string(b), "\n") {
		if p, ok := strings.CutPrefix(l, "0::"); ok {
			path = p
		}
	}
	// the cgroup's own directory when /sys/fs/cgroup is the host's; its root inside a cgroup namespace
	for _, f := range []string{"/sys/fs/cgroup" + strings.TrimSuffix(path, "/") + "/memory.max", "/sys/fs/cgroup/memory.max"} {
		if b, err := read(f); err == nil {
			n, _ := strconv.ParseInt(strings.TrimSpace(string(b)), 10, 64) // "max": 0
			return n
		}
	}
	return 0
}

type noExec struct{}

func (noExec) ReportExecutable(*reporter.ExecutableMetadata) {}

// version is set at build time: -ldflags "-X main.version=v0.1.0".
var version = "dev"

func main() { os.Exit(run()) }

// config is the validated command line.
type config struct {
	server, node, meta, metricsAddr, token string
	calls                                  []string
	every                                  time.Duration
}

// validate checks the flags before anything loads, so a typo fails at once with a clear message.
func validate(server, callNames string, every time.Duration) ([]string, error) {
	u, err := url.Parse(server)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return nil, fmt.Errorf("-server %q: want a URL like http://parca:7070", server)
	}
	if every < time.Second || every > 10*time.Minute {
		return nil, fmt.Errorf("-flush %v: want between 1s and 10m", every)
	}
	var calls []string
	if callNames != "" {
		for _, n := range strings.Split(callNames, ",") {
			n = strings.TrimSpace(n)
			if n == "" || strings.ContainsAny(n, " \t") {
				return nil, fmt.Errorf("-calls %q: want function names separated by commas, e.g. main.scoreOrders,score_orders", callNames)
			}
			calls = append(calls, n)
		}
	}
	return calls, nil
}

func defaultNode() string {
	if n := os.Getenv("NODE_NAME"); n != "" {
		return n
	}
	h, _ := os.Hostname()
	return h
}

func run() int {
	server := flag.String("server", "http://parca:7070", "Parca server base URL (WriteRaw over the HTTP gateway); env PRIOBY_TOKEN, if set, is sent as a bearer token")
	doFsync := flag.Bool("fsync", false, "enable the fsync probe (profile prioby_fsync)")
	doNet := flag.Bool("net", false, "enable the outgoing-TCP round, TCP connect and DNS probe and, on kernel 6.6+, Go client calls per caller: gRPC unary calls, gRPC stream receives, net/http requests (profiles prioby_net with label proto, prioby_slow)")
	doLock := flag.Bool("lock", false, "time lock waits per stack: futex waits (label lock=futex; idle Go runtime threads left out) and, on kernel 6.6+, Go sync.Mutex and RWMutex waits (lock=go-mutex) (profile prioby_lock)")
	doChan := flag.Bool("chan", false, "time Go channel waits (blocked send, receive, select) per goroutine stack, kernel 6.6+; goroutines idle on a channel (worker loops) show their whole idle time (profile prioby_chan)")
	doGC := flag.Bool("gc", false, "time Go GC stop-the-world pauses per process, kernel 6.6+, Go 1.21+ (profile prioby_gc)")
	doFileio := flag.Bool("fileio", false, "time reads and writes of regular files per stack (profile prioby_fileio, label op)")
	doRubyCPU := flag.Bool("ruby-cpu", false, "sample the CPU of Ruby threads at 19 Hz with the patched Ruby unwinder and send it as prioby_cpu (the stock agent names no Ruby frame); unwinds every process on the host like the agent's CPU profiling, so it costs about as much")
	doRunq := flag.Bool("runq", false, "time CPU run-queue delay, waits to run after a wakeup or a preemption (the kernel's schedstat run_delay), per stack (profile prioby_runq)")
	flag.BoolVar(&unixRounds, "unix", false, "with -net, also time rounds on Unix stream sockets: databases and other servers reached over a socket path (label proto=unix, no dport)")
	doIn := flag.Bool("in", false, "time incoming HTTP/1.x requests on server sockets, from the request's first bytes read to its last response write, per route, status class and listening port, under the stack that wrote the response (profile prioby_in); HTTPS, HTTP/2 and gRPC servers are not seen")
	slowN := flag.Int("slow", 1, "slowest network calls kept per process and flush window, each written as its own prioby_slow series with labels start and duration (0 = off)")
	tlsCert := flag.String("tls-cert", "", "client certificate (PEM) for a Parca server or proxy that wants mutual TLS; with -tls-key. CA certificates: the system's, or SSL_CERT_FILE")
	tlsKey := flag.String("tls-key", "", "the private key (PEM) of -tls-cert")
	callNames := flag.String("calls", "", "count calls of these native functions, comma-separated, named as Parca shows them (e.g. main.scoreOrders, score_orders); uprobes, kernel >= 6.6 (profile prioby_calls)")
	every := flag.Duration("flush", 10*time.Second, "how often profiles are written to Parca")
	node := flag.String("node", defaultNode(), "node label on every profile (default: env NODE_NAME, else the host name)")
	meta := flag.String("meta", "auto", "container name and version labels from: auto, docker (the Docker socket), kubernetes (the API, this node's pods) or off")
	metricsAddr := flag.String("metrics", "", "serve operator metrics on this address, e.g. :9464 (/metrics: Prometheus text; /status: JSON for the Prioby UI); empty = off")
	doCheck := flag.Bool("check", false, "print what this host supports and exit (0 = ready, 1 = something required is missing)")
	ping := flag.Bool("ping", false, "write one synthetic profile to the server and exit (health check)")
	showVersion := flag.Bool("version", false, "print the version and exit")
	flag.Parse()
	if *showVersion {
		fmt.Println(version)
		return 0
	}
	calls, err := validate(*server, *callNames, *every)
	if err != nil {
		logf("%v", err)
		return 2
	}
	if *slowN < 0 {
		logf("-slow %d: want 0 or more", *slowN)
		return 2
	}
	if err := useClientCert(*tlsCert, *tlsKey); err != nil {
		logf("%v", err)
		return 2
	}
	token := os.Getenv("PRIOBY_TOKEN")

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	pingServer := func() error {
		a := newAgg("prioby_ping", "wait", "nanoseconds")
		a.add(seriesKey{Comm: "prioby", PID: int64(os.Getpid())}, []frame{{Fn: "ping"}}, 1)
		return writeRaw(ctx, *server, token, a.flush(time.Now(), time.Second))
	}
	if *ping {
		if err := pingServer(); err != nil {
			logf("ping failed: %v", err)
			return 1
		}
		logf("ping ok")
		return 0
	}

	h := readHost()
	if *doCheck {
		say := func(l string) { fmt.Println(l) }
		say("prioby " + version)
		good := report(hostChecks(h, len(calls) > 0), say)
		pingErr := pingServer()
		if pingErr != nil {
			say("FAIL  Parca server " + *server + ": " + pingErr.Error())
			good = false
		} else {
			say("ok    Parca server " + *server)
		}
		mc, how, err := newMeta(*meta, *node)
		switch {
		case err != nil:
			say("FAIL  container labels: " + err.Error())
			good = false
		case mc == nil:
			say("info  container labels: " + how)
		default:
			if l, err := mc.src.list(ctx); err != nil {
				say("warn  container labels: " + how + ": " + err.Error())
			} else {
				say(fmt.Sprintf("ok    container labels: %s: %d containers", how, len(l)))
			}
		}
		say("info  node label: " + *node)
		if pingErr == nil {
			nctx, cancel := context.WithTimeout(ctx, 20*time.Second)
			an, err := agentNodes(nctx, *server, token)
			cancel()
			say(nodeLine(*node, an, err))
		}
		if !good {
			return 1
		}
		return 0
	}
	if unixRounds && !*doNet {
		logf("-unix needs -net: Unix-socket rounds are part of the network probe")
		return 2
	}
	if !*doFsync && !*doNet && !*doLock && !*doFileio && !*doRunq && !*doChan && !*doGC && !*doIn && !*doRubyCPU && len(calls) == 0 {
		logf("nothing to do: pass -fsync, -net, -lock, -fileio, -runq, -chan, -gc, -in, -ruby-cpu and/or -calls")
		return 2
	}
	cs := hostChecks(h, len(calls) > 0)
	if !report(cs, func(l string) {
		if !strings.HasPrefix(l, "ok") {
			logf("%s", l)
		}
	}) {
		logf("this host cannot run prioby (see FAIL above; prioby -check prints the full report)")
		return 1
	}
	if len(calls) > 0 && h.uprobeMulti != nil {
		calls = nil // warned above
	}
	mc, how, err := newMeta(*meta, *node)
	if err != nil {
		logf("%v", err)
		return 2
	}
	logf("prioby %s: node %q, container labels %s", version, *node, how)

	r := &traceReporter{net: newAgg("prioby_net", "net_wait", "nanoseconds"), slow: newSlowest(*slowN), j: newJoiner(), fr: newFrameStats(), waits: map[string]*waitProbe{}, in: newAgg("prioby_in", "request_time", "nanoseconds"), inj: newJoiner(), routes: newRoutes()}
	r.in.count = "requests"
	m := &metrics{traces: r.traces.Load, unjoined: r.j.unjoined, inUnjoined: r.inj.unjoined, missed: r.missed.Load, node: *node, checks: cs}

	setMemoryLimit()
	times.StartRealtimeSync(ctx, 3*time.Minute)
	interp := interpreterconfig.AllInterpreters() // Go is symbolized in-process from gopclntab
	interp.CUDA.Disabled = true
	// Our probes fire inside a C method (IO#fsync, PG::Connection#exec): native resume would drop every Ruby frame (NOTES.md, Ruby track).
	interp.Ruby.SkipNativeResume = true
	pidns := tracer.PIDNamespaceTranslationModeNone
	if h.pidNested {
		pidns = tracer.PIDNamespaceTranslationModeAuto // the same as parca-agent --pid-namespace-translation-mode=auto
	}
	hz := 8 // sizes the tracer's stack ring (hz x CPUs x the largest trace): the budgeted walks need far less than 19 a second
	if *doRubyCPU {
		hz = cpuHz // perf sampling is attached only with -ruby-cpu
	}
	trc, err := tracer.NewTracer(ctx, &tracer.Config{
		ExecutableReporter:          noExec{},
		TraceReporter:               r,
		InterpretersConfig:          interp,
		Intervals:                   times.New(5*time.Second, 5*time.Second, time.Minute),
		SamplesPerSecond:            hz,
		FilterErrorFrames:           true,
		FilterIdleFrames:            true,
		KernelVersionCheck:          true,
		TraceBufferSizeMultiplier:   1,
		PIDNamespaceTranslationMode: pidns,
	})
	if err != nil {
		logf("load tracer: %v", err)
		if strings.Contains(err.Error(), "system analysis request was not handled") {
			logf("this happens when the node's PIDs are not the kernel's own (kind, k3d, Docker in Docker) and were not detected as such; the stock Parca agent needs --pid-namespace-translation-mode=auto there")
		}
		return 1
	}
	defer trc.Close()
	trc.StartPIDEventProcessor(ctx)
	if err := trc.AttachSchedMonitor(); err != nil {
		logf("sched monitor: %v", err)
		return 1
	}

	// An optional part that cannot load is logged, skipped and shown in /status as a warning: the others keep running.
	skip := func(name string, err error) {
		logf("%s: skipped: %v", name, err)
		m.checks = append(m.checks, check{name: name, detail: err.Error()})
	}
	var probes []*extProbe
	if *doNet {
		probes = append(probes, netProbe(r.onDur, *server))
	}
	var waits []*waitProbe
	if *doFsync {
		waits = append(waits, fsyncProbe())
	}
	if *doLock {
		waits = append(waits, lockProbe())
	}
	if *doFileio {
		waits = append(waits, fileioProbe())
	}
	if *doRunq {
		if w, err := runqProbe(); err != nil {
			skip("probe runq_wait", err)
		} else {
			waits = append(waits, w)
		}
	}
	var in *inProbe
	if *doIn {
		in = newInProbe(r.onReq)
		probes = append(probes, in.extProbe)
	}
	removeStaleKprobes()
	for _, w := range waits {
		r.waits[w.meta.SampleTypes[0].Type] = w
		probes = append(probes, w.extProbe)
	}
	attached := 0
	for _, p := range probes {
		if err := trc.Enable(ctx, p); err != nil {
			_ = p.Unload() // what it attached before the error
			skip("probe "+p.meta.SampleTypes[0].Type, err)
			for i, w := range waits { // a skipped wait probe is not flushed: its maps are closed
				if w.extProbe == p {
					waits = append(waits[:i], waits[i+1:]...)
					delete(r.waits, w.meta.SampleTypes[0].Type)
					break
				}
			}
			continue
		}
		defer p.Unload()
		attached++
		logf("probe %s attached", p.meta.SampleTypes[0].Type)
	}
	if *doRubyCPU { // the perf events close with the tracer (trc.Close)
		if err := trc.AttachTracer(nil); err != nil {
			skip("-ruby-cpu", err)
		} else if err := trc.EnableProfiling(); err != nil {
			skip("-ruby-cpu", err)
		} else {
			r.cpu = newAgg("prioby_cpu", "samples", "count")
			attached++
			logf("Ruby CPU sampling at %d Hz attached", cpuHz)
		}
	}

	// Go calls and waits timed per goroutine (grpc.go): uprobe_multi, kernel 6.6+
	var kinds []int
	if *doNet {
		kinds = append(kinds, kindInvoke, kindRecv, kindHTTP)
	}
	if *doLock {
		kinds = append(kinds, kindMutex)
	}
	if *doChan {
		kinds = append(kinds, kindChan)
	}
	if *doGC {
		kinds = append(kinds, kindGC)
	}
	chans, gcs := newAgg("prioby_chan", "chan_wait", "nanoseconds"), newAgg("prioby_gc", "gc_pause", "nanoseconds")
	gcs.count = "pauses"
	gcFrame := []frame{{Fn: "[GC stop-the-world]"}}
	var gp *grpcProbe
	if len(kinds) > 0 {
		if h.uprobeMulti != nil {
			logf("grpc: Go gRPC and HTTP calls, mutex and channel waits and GC pauses are not timed: %v", h.uprobeMulti)
		} else if h.pidNested { // its events carry the kernel's PIDs, which /proc here does not show: calls would be lost or mislabelled
			logf("grpc: Go gRPC calls, mutex and channel waits and GC pauses are not timed in a nested PID namespace (kind); HTTP calls are timed as network rounds")
		} else if gp, err = newGrpcProbe(goFuncsOf(kinds...), func(k seriesKey, fs []frame, dur uint64, e uint) {
			claimNs, claimN := ppsClaim(dur, e)
			add := func(a *agg) { // fs nil: not unwound, its time shared among the stacks that were
				if fs == nil {
					a.addRest(k, int64(dur), 1)
				} else {
					a.addW(k, fs, int64(dur), claimNs, claimN)
				}
			}
			switch kind := k.Proto; kind {
			case "go-mutex":
				k.Proto, k.Op = "", kind
				add(r.waits["lock_wait"].agg)
			case "chan":
				k.Proto = ""
				if fs != nil && !userWait(fs) {
					fs = dropFrames // the runtime's own goroutines: they take their share of the waits not unwound, then are left out
				}
				add(chans)
			case "gc":
				k.Proto = ""
				gcs.add(k, gcFrame, int64(dur))
			default:
				r.netCall(k, fs, dur, time.Now().UnixNano()-int64(dur), claimNs, claimN) // sent when the call returns
			}
		}); err != nil {
			skip("Go calls and waits (uprobes)", fmt.Errorf("%w (Go gRPC and HTTP calls, mutex and channel waits and GC pauses are not timed)", err))
			gp = nil
		} else {
			defer gp.Close()
			gp.scan() // the first scan before tracing; later ones on their own goroutine (below)
			r.gp = gp // before the trace loop below, which completes the rounds
		}
	}

	var cc *callCounter
	if len(calls) > 0 {
		if cc, err = newCallCounter(calls); err != nil {
			skip("-calls", err)
			cc = nil
		} else {
			defer cc.Close()
			cc.scan()
		}
	}
	if attached == 0 && gp == nil && cc == nil {
		logf("no probe could load (see above): running with nothing to write") // a restart would fail the same way
	}
	if *metricsAddr != "" {
		m.lock = r.waits["lock_wait"] // after the probes: a skipped one is gone from r.waits
		m.waits = waits
		m.serve(*metricsAddr) // after the probes: m.checks is final
	}

	// buffered: the tracer drains its ring into this channel every 250 ms; a slow HandleTrace (a new process
	// to read) then does not leave the ring full
	traceCh := make(chan *libpf.EbpfTrace, 1024)
	if err := trc.StartMapMonitors(ctx, traceCh); err != nil {
		logf("map monitors: %v", err)
		return 1
	}

	// shortcut: 30 windows (5 min at -flush 10s) kept in memory while Parca is down; make it a flag if users need longer.
	snd := &sender{server: *server, token: token, max: 30, m: m}
	last, lastStats := time.Now(), time.Now()
	var idleLogged [2]uint64 // idle futex waits (count, ns) at the last log line: the counters stay totals for /metrics
	flush := func(ctx context.Context, now time.Time, final bool) {
		// a call that waits longer (or the round before a longer idle gap) loses its stack, not its time
		for _, e := range r.j.expire(now, 2*time.Minute) {
			r.onDur(noStackBit, e)
		}
		if in != nil {
			in.sweep()
			for _, e := range r.inj.expire(now, 2*time.Minute) {
				r.onReq(noStackBit, e)
			}
			r.routes.forget()
		}
		ss := append(append(r.net.flush(last, now.Sub(last)), r.slow.flush(last, now.Sub(last))...), r.in.flush(last, now.Sub(last))...)
		for _, w := range waits {
			ss = append(ss, w.flush(last, now.Sub(last))...)
		}
		ss = append(append(ss, chans.flush(last, now.Sub(last))...), gcs.flush(last, now.Sub(last))...)
		if r.cpu != nil {
			ss = append(ss, cpuSeries(r.cpu.flush(last, now.Sub(last)))...)
		}
		if cc != nil {
			ss = append(ss, cc.flush(last, now.Sub(last))...)
		}
		procs.forget() // after the flush: the processes that exited in this window kept their labels
		addLabels(ctx, ss, *node, mc)
		snd.send(ctx, ss)
		logf("flushed %d series; traces=%d unjoined=%d in_unjoined=%d", len(ss), r.traces.Load(), r.j.unjoined(), r.inj.unjoined())
		last = now
		if now.Sub(lastStats) >= time.Minute {
			logf("frames (type=total/unnamed; native names come from the server): %s", r.fr.summary())
			logf("sampling (shift per stream): %s", streamShifts())
			if n, miss := r.handoffs.Load(), r.missed.Load(); n+miss > 0 {
				logf("hand-off threads: %d rounds charged to the waking thread, %d without its stack", n, miss)
			}
			if l := r.waits["lock_wait"]; l != nil {
				if n, ns := l.idleN.Load(), l.idleNs.Load(); n > idleLogged[0] {
					logf("lock: dropped %d futex waits (%.1f s) of idle Go runtime threads", n-idleLogged[0], float64(ns-idleLogged[1])/1e9)
					idleLogged = [2]uint64{n, ns}
				}
			}
			lastStats = now
		}
	}
	flushed := make(chan struct{})
	go func() {
		defer close(flushed)
		t := time.NewTicker(*every)
		defer t.Stop()
		for {
			select {
			case <-ctx.Done():
				// SIGTERM: write the current window and the pending ones, within 5 s (Docker kills after 10 s).
				fctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
				flush(fctx, time.Now(), true)
				cancel()
				return
			case now := <-t.C:
				flush(ctx, now, false)
			}
		}
	}()

	go func() {
		for range time.Tick(time.Second) {
			tickStreams()
		}
	}()

	// executables started since the last scan: reading a large one takes seconds, so not in flush, which
	// would write late
	go func() {
		t := time.NewTicker(*every)
		defer t.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-t.C:
				if cc != nil {
					cc.scan()
				}
				if gp != nil {
					gp.scan()
				}
			}
		}
	}()

	for {
		select {
		case t := <-traceCh:
			if t != nil {
				trc.HandleTrace(t)
			}
		case <-trc.Done():
			logf("tracer stopped: unrecoverable error")
			return 1 // non-zero, so restart: on-failure / Kubernetes restart it
		case <-ctx.Done():
			<-flushed // the last window is written (or 5 s passed)
			return 0
		}
	}
}
