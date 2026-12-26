// prioby (named fwcollector before D27) profiles every process on a host and writes to a stock Parca server. It runs
// the OTel eBPF profiler's tracer (Parca's fork), which samples CPU and unwinds stacks, adds its own kprobes for fsync,
// outgoing TCP rounds, lock waits, file reads and writes, run-queue delay and incoming HTTP requests, times Go waits per
// goroutine with uprobes, names native functions from their files, and writes the result to the server's WriteRaw
// API: parca_agent (CPU, the stock agent's own type), prioby_fsync, prioby_net, prioby_lock, prioby_fileio, prioby_runq,
// prioby_chan, prioby_gc and prioby_in profiles.
package main

import (
	"cmp"
	"context"
	"flag"
	"fmt"
	"io/fs"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"runtime/debug"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
	"time"

	"go.opentelemetry.io/ebpf-profiler/interpreter/interpreterconfig"
	"go.opentelemetry.io/ebpf-profiler/libpf"
	"go.opentelemetry.io/ebpf-profiler/processmanager"
	"go.opentelemetry.io/ebpf-profiler/reporter/samples"
	"go.opentelemetry.io/ebpf-profiler/times"
	"go.opentelemetry.io/ebpf-profiler/tracer"
)

type traceReporter struct {
	net              *agg
	slow             *slowest
	waits            map[string]*waitProbe // prioby_fsync, prioby_lock, prioby_fileio, prioby_runq by sample type; set before tracing starts
	j                *joiner
	np               *netProbe // nil: off
	fr               *frameStats
	traces           atomic.Uint64
	handoffs, missed atomic.Uint64 // rounds charged to the waking thread; wakers' stacks that did not arrive
	gp               *grpcProbe    // nil: Go HTTP requests are not timed per caller
	in               *agg          // prioby_in: incoming HTTP requests, joined by inj like rounds
	cpu              *cpuSampler   // nil: off
	inj              *joiner
	routes           *routes
	touch            toucher
}

func newTraceReporter(slow int) *traceReporter {
	net := newAgg("prioby_net", "net_wait", "nanoseconds")
	in := newAgg("prioby_in", "request_time", "nanoseconds")
	in.count = "requests"
	return &traceReporter{net: net, slow: newSlowest(slow, net), j: newJoiner(), fr: newFrameStats(), waits: map[string]*waitProbe{}, in: in, inj: newJoiner(), routes: newRoutes(), touch: newToucher()}
}

// httpWriters send the requests of Go's net/http client from goroutines of their own (HTTP/1.1, HTTP/2).
var httpWriters = []string{"net/http.(*persistConn).writeLoop", "net/http.(*http2clientStream).doRequest"}

func hasFrame(fs []frame, fns []string) bool {
	for _, f := range fs {
		if slices.Contains(fns, fnOf(f)) {
			return true
		}
	}
	return false
}

// round adds a joined network call, under its waker's stack if a hand-off thread sent it.
func (r *traceReporter) round(h half) {
	if b := bunNames.Load(); b == nil || !b.hold(h) {
		r.addRound(h)
	}
}

func (r *traceReporter) addRound(h half) {
	fs, ok := r.j.withWaker(h)
	if h.wid != 0 {
		if ok {
			r.handoffs.Add(1)
		} else {
			r.missed.Add(1)
		}
	}
	k := h.key
	k.DPort, k.Kind, k.Shape = h.dport, h.kind, h.fp
	if r.gp != nil && hasFrame(fs, httpWriters) && r.gp.timesHTTP(uint32(k.PID)) {
		fs = dropFrames // the same request is timed under its caller (grpc.go), with its share of the calls not unwound
	}
	claimNs, claimN := coinClaim(h.dur, h.s)
	r.netCall(k, fs, h.dur, h.start, claimNs, claimN)
}

// onDur takes the rest of a call, once it is over (net.bpf.c) or has fallen silent (sweep): one not unwound is added at once.
func (r *traceReporter) onDur(id uint64, e netEvent, sweep bool) {
	switch ns, first := r.j.fresh(id, e.dur, sweep); {
	case first && id&noStackBit != 0:
		r.unwoundNot(e)
	case first:
		procs.warm(e.pid) // its stack may never come, and settle asks for its name when it is gone
		e.s = idShift(id)
		if h, ok := r.j.addDur(id, e, time.Now()); ok {
			r.round(h)
		}
	case ns > 0: // the reply of a call already counted went on: its time grows, in the same latency bucket
		k := netKey(seriesKey{PID: int64(e.pid), DPort: e.dport, Kind: e.kind, Shape: e.fp}, e.dur-ns)
		r.net.addRest(k, int64(ns), 0)
		k.Le, k.Start, k.Dur = 0, e.start, e.dur
		r.slow.add(k, nil)
	}
}

// unwoundNot adds a call whose stack was not taken, or is lost.
func (r *traceReporter) unwoundNot(e netEvent) {
	r.netCall(seriesKey{PID: int64(e.pid), DPort: e.dport, Kind: e.kind, Shape: e.fp}, nil, e.dur, e.start, 0, 0)
}

// netKey completes k for a call that took dur.
func netKey(k seriesKey, dur uint64) seriesKey {
	if k.Proto == "" && k.Kind&0xf0 != kindUDP && k.Kind&0xf0 != kindUnix {
		k.Proto = "tcp" // every call carries proto: Parca's regex matchers never match a missing label
	}
	k.Le = leOf(dur)
	return k
}

// netCall adds one timed network call (start: unix ns) to prioby_net, in its latency bucket, with its
// claim on the calls not unwound (addW), and offers it to prioby_slow. fs nil: a call not unwound.
func (r *traceReporter) netCall(k seriesKey, fs []frame, dur uint64, start int64, claimNs, claimN float64) {
	k = netKey(k, dur)
	if fs == nil {
		r.net.addRest(k, int64(dur), 1)
	} else {
		r.net.addW(k, fs, int64(dur), claimNs, claimN)
	}
	k.Le, k.Start, k.Dur = 0, start, dur
	r.slow.add(k, fs)
}

// onReq takes the rest of an incoming request (in.bpf.c), as onDur.
func (r *traceReporter) onReq(id uint64, e netEvent, sweep bool) {
	switch ns, first := r.inj.fresh(id, e.dur, sweep); {
	case first && id&noStackBit != 0:
		r.in.addRest(r.reqKey(seriesKey{PID: int64(e.pid)}, e), int64(e.dur), 1)
	case first:
		e.s = idShift(id)
		if h, ok := r.inj.addDur(id, e, time.Now()); ok {
			r.request(h)
		}
	case ns > 0:
		e.dur -= ns
		r.in.addRest(r.reqKey(seriesKey{PID: int64(e.pid)}, e), int64(ns), 0)
	}
}

// request adds a joined incoming HTTP request to prioby_in.
func (r *traceReporter) request(h half) {
	claimNs, claimN := coinClaim(h.dur, h.s)
	r.in.addW(r.reqKey(h.key, h.netEvent), h.frames, int64(h.dur), claimNs, claimN)
}

func (r *traceReporter) reqKey(k seriesKey, e netEvent) seriesKey {
	k.Route, k.Status, k.Port, k.Le, k.Shape = r.routes.of(k.PID, e.line), statusClass(e.status), e.dport, leOf(e.dur), e.fp
	return k
}

func (r *traceReporter) ReportTraceEvent(t *libpf.Trace, m *samples.TraceEventMeta) error {
	if m.ProfileType == nil || len(m.ProfileType.SampleTypes) == 0 {
		return nil
	}
	ty := m.ProfileType.SampleTypes[0].Type
	var cpu *agg
	fs := []frame(t.Frames)
	if ty == "samples" { // the tracer's perf-event CPU sample: no context value
		if r.cpu == nil {
			return nil
		}
		js := false
		if b := bunNames.Load(); b != nil {
			fs, js = b.name(uint32(m.PID), m.CPU, time.Unix(0, int64(m.Timestamp)), fs)
		}
		if cpu = r.cpu.agg(t, js); cpu == nil {
			return nil
		}
	} else if len(m.ContextValues) == 0 {
		return nil
	}
	k := procs.runs(uint32(m.PID), m.ExecutablePath)
	if k.Comm == "" { // it has exited: the tracer read its container before
		k.Comm, k.Container = m.Comm.String(), m.ContainerID.String()
	}
	fs = slices.DeleteFunc(fs, func(f frame) bool { // why the unwinder stopped
		v := f.Value()
		if outOfReach(&v) {
			r.touch.ask(uint32(m.PID))
		}
		return v.Type.IsError()
	})
	if len(fs) == 0 {
		fs = notUnwound
	}
	syms.see(m.PID, fs)
	r.fr.count(m.PID, fs)
	switch ty {
	case "samples":
		if strings.HasPrefix(m.Comm.String(), runcComm) { // it starts the container, or a health check or docker exec in it: not the app's code
			cpu.add(k, runcFrames, 1)
		} else {
			cpu.addW(k, fs, 1, 1, 1) // each takes a like share of the samples without a stack (addUnread)
		}
	case "net_wait":
		r.traces.Add(1)
		id := m.ContextValues[0]
		netStreams[min(idStream(id), 2)].seen()
		if r.np != nil {
			r.np.followHandoffs(m.Comm.String())
		}
		if id&wakerBit != 0 {
			r.j.addWaker(id, fs, time.Now())
		} else if h, ok := r.j.addStack(id, k, fs, time.Now()); ok {
			r.round(h)
		}
	case "request_time":
		r.traces.Add(1)
		inStream.seen()
		if h, ok := r.inj.addStack(m.ContextValues[0], k, fs, time.Now()); ok {
			r.request(h)
		}
	default:
		if w := r.waits[ty]; w != nil {
			r.traces.Add(1)
			w.st.seen()
			if !w.received(uint32(m.PID), m.ContextValues[0]) {
				return nil
			}
			v, e, op := w.value(m.ContextValues[0])
			k.Op, k.Len = op, lenOf(v)
			cNs, cN := ppsClaim(v, e)
			if op == "futex" && (goIdle(fs) || unread(fs) && goProgram(uint32(m.PID))) { // not contention, and nearly all of a Go app's futex time (docs/numbers.md)
				w.idleN.Add(1)
				w.idleNs.Add(v)
				w.learnGo(uint32(m.PID), m.ExecutablePath.String()) // its next ones are summed in the kernel, never unwound
				fs = dropFrames                                     // takes its share of the futex waits not unwound, then is left out
			}
			w.agg.addW(k, fs, int64(v), cNs, cN)
		}
	}
	return nil
}

// setMemoryLimit: under a container memory limit, the Go heap is held to 3/4 of it, so the
// garbage collector works harder near the limit instead of the collector being killed; the rest is for
// the eBPF maps and ring buffers, charged to the same limit. GOMEMLIMIT, if set, wins.
func setMemoryLimit() {
	if os.Getenv("GOMEMLIMIT") != "" {
		return
	}
	own, _ := os.ReadFile("/proc/self/cgroup")
	if n := cgroupMemoryMax("/sys/fs/cgroup", string(own), os.Getpid()); n > 0 {
		debug.SetMemoryLimit(n / 4 * 3)
		logf("memory: Go heap held to %d MiB (3/4 of the container's limit)", n/4*3>>20)
	}
}

// cgroupMemoryMax: the smallest memory limit in bytes of pid's cgroup and those above it; 0 if none. own: its /proc/self/cgroup.
// root holds the host's cgroups or, without that mount, the container's own. A Kubernetes pod with the host's is told that its
// cgroup is "/": then the one that lists pid is looked for (once, at start).
func cgroupMemoryMax(root, own string, pid int) (limit int64) {
	for _, v := range []struct{ line, dir, file string }{{"0::", root, "memory.max"}, {":memory:", root + "/memory", "memory.limit_in_bytes"}} { // cgroup v2, v1
		_, path, ok := strings.Cut(own, v.line)
		if !ok {
			continue
		}
		path, _, _ = strings.Cut(path, "\n")
		has := func(dir string) bool {
			b, _ := os.ReadFile(dir + "/cgroup.procs")
			return slices.Contains(strings.Fields(string(b)), strconv.Itoa(pid))
		}
		dir := filepath.Join(v.dir, path)
		if !has(dir) {
			_ = filepath.WalkDir(v.dir, func(p string, d fs.DirEntry, err error) error {
				if err == nil && d.IsDir() && has(p) {
					dir = p
					return fs.SkipAll
				}
				return nil
			})
		}
		for ; len(dir) >= len(v.dir); dir = filepath.Dir(dir) {
			b, _ := os.ReadFile(dir + "/" + v.file)
			if n, err := strconv.ParseInt(strings.TrimSpace(string(b)), 10, 64); err == nil && n < 1<<60 && (limit == 0 || n < limit) { // v2: "max", v1: 2^63 less a page
				limit = n
			}
		}
	}
	return limit
}

// version is set at build time: -ldflags "-X main.version=v0.1.0".
var version = "dev"

func main() { os.Exit(run()) }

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

// intervals: the stacks are read together with the other rings.
type intervals struct{ *times.Times }

func (intervals) TracePollInterval() time.Duration { return nextRead() }

// newTracer loads the profiler's tracer, with r as its reporter.
func newTracer(ctx context.Context, r *traceReporter, hz int) (*tracer.Tracer, error) {
	times.StartRealtimeSync(ctx, 3*time.Minute)
	interp := interpreterconfig.AllInterpreters() // Go is symbolized in-process from gopclntab
	interp.CUDA.Disabled = true
	// Our probes fire inside a C method (IO#fsync, PG::Connection#exec): native resume would drop every Ruby frame (NOTES.md, Ruby track).
	interp.Ruby.SkipNativeResume = true
	processmanager.OpenProgram = openProgram
	pidns := tracer.PIDNamespaceTranslationModeNone
	if pidNS() != 0 {
		pidns = tracer.PIDNamespaceTranslationModeAuto // the same as parca-agent --pid-namespace-translation-mode=auto
	}
	trc, err := tracer.NewTracer(ctx, &tracer.Config{
		ExecutableReporter:          syms,
		TraceReporter:               r,
		InterpretersConfig:          interp,
		Intervals:                   intervals{times.New(5*time.Second, 5*time.Second, time.Minute)},
		SamplesPerSecond:            hz,    // also sizes the stack ring (8 lost most -lock stacks)
		FilterErrorFrames:           false, // true also drops a CPU sample with no other frame: code that Bun, Deno or PyPy compiled while running
		FilterIdleFrames:            true,
		KernelVersionCheck:          true,
		TraceBufferSizeMultiplier:   1,
		PIDNamespaceTranslationMode: pidns,
	})
	if err == nil {
		trc.StartPIDEventProcessor(ctx)
	}
	return trc, err
}

func run() int {
	server := flag.String("server", "http://parca:7070", "Parca server base URL (WriteRaw over the HTTP gateway); env PRIOBY_TOKEN, if set, is sent as a bearer token")
	doFsync := flag.Bool("fsync", false, "enable the fsync probe (profile prioby_fsync)")
	doNet := flag.Bool("net", false, "enable the outgoing-TCP round, TCP connect and DNS probe and, on kernel 6.6+, Go client calls per caller: gRPC unary calls, gRPC stream receives, net/http requests (profiles prioby_net with label proto, prioby_slow)")
	doLock := flag.Bool("lock", false, "time lock waits per stack: futex waits (label lock=futex; idle Go runtime threads left out) and, on kernel 6.6+, Go sync.Mutex and RWMutex waits (lock=go-mutex) (profile prioby_lock)")
	doChan := flag.Bool("chan", false, "time Go channel waits (blocked send, receive, select) per goroutine stack, kernel 6.6+; goroutines idle on a channel (worker loops) show their whole idle time (profile prioby_chan)")
	doGC := flag.Bool("gc", false, "time Go GC stop-the-world pauses per process, kernel 6.6+, Go 1.21+ (profile prioby_gc)")
	doFileio := flag.Bool("fileio", false, "time reads and writes of regular files per stack (profile prioby_fileio, label op)")
	cpuRate := flag.String("cpu", "auto", "CPU samples per second on each CPU, of every process (profile parca_agent, the type the stock Parca agent writes); 0 = off; auto = 19, or none while a stock parca-agent runs on this host, so that no CPU time is counted twice")
	doRubyCPU := flag.Bool("ruby-cpu", false, "beside a stock parca-agent, which names no function of Ruby or Bun: also sample the CPU of Ruby and Bun apps, as prioby_cpu (without that agent, -cpu has them)")
	doRunq := flag.Bool("runq", false, "time CPU run-queue delay, waits to run after a wakeup or a preemption (the kernel's schedstat run_delay), per stack (profile prioby_runq)")
	doOffCPU := flag.Bool("off-cpu", false, "time every wait that took a thread off its CPU, whatever for, per stack: idle threads show their whole idle time (profile prioby_offcpu)")
	flag.BoolVar(&unixRounds, "unix", false, "with -net, also time calls on Unix stream sockets: databases and other servers reached over a socket path (label proto=unix, no dport)")
	doIn := flag.Bool("in", false, "time incoming HTTP/1.x requests on server sockets, from the request's first bytes read to its last response write, per route, status class and listening port, under the stack that wrote the response (profile prioby_in); HTTPS, HTTP/2 and gRPC servers are not seen")
	slowN := flag.Int("slow", 1, "slowest network calls kept per program in a container and flush window, each written as its own prioby_slow series with labels start and duration (0 = off)")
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
	*server = strings.TrimRight(*server, "/") // Parca redirects //api/..., and no redirect is followed (writer.go)
	hz, auto, err := cpuFlag(*cpuRate)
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
		a.add(seriesKey{Comm: "prioby", PID: int64(os.Getpid())}, []frame{marker("ping")}, 1)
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

	none := !*doFsync && !*doNet && !*doLock && !*doFileio && !*doRunq && !*doOffCPU && !*doChan && !*doGC && !*doIn && hz == 0 && !*doRubyCPU && len(calls) == 0
	if *doCheck { // what every install turns on
		*doNet, *doFsync = true, true
	}
	h := readHost()
	cs := hostChecks(h, func(name string) bool { v := flag.Lookup(name).Value.String(); return v != "" && v != "false" })
	if *doCheck {
		say := func(l string) { fmt.Println(l) }
		say("prioby " + version)
		good := report(cs, say)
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
		if agentRuns() {
			say("info  CPU samples: a stock parca-agent runs on this host; -cpu auto leaves them to it")
		}
		if pingErr == nil && agentRuns() {
			nctx, cancel := context.WithTimeout(ctx, 20*time.Second)
			an, err := agentNodes(nctx, *server, token)
			cancel()
			say(nodeLine(*node, an, err))
		}
		for _, l := range runningLines(ctx, cs) {
			say(l)
		}
		if !good {
			return 1
		}
		return 0
	}
	if unixRounds && !*doNet {
		logf("-unix needs -net: calls on Unix sockets are part of the network probe")
		return 2
	}
	if none {
		logf("nothing to do: pass -cpu, -fsync, -net, -lock, -fileio, -runq, -off-cpu, -chan, -gc, -in, -ruby-cpu and/or -calls")
		return 2
	}
	cs = slices.DeleteFunc(cs, func(c check) bool { return c.info })
	can := func(part string) bool {
		return !slices.ContainsFunc(cs, func(c check) bool { return c.part == part && !c.ok })
	}
	if !report(cs, func(l string) {
		if !strings.HasPrefix(l, "ok") {
			logf("%s", l)
		}
	}) {
		logf("this host cannot run prioby (see FAIL above; prioby -check prints the full report)")
		return 1
	}
	mc, how, err := newMeta(*meta, *node)
	if err != nil {
		logf("%v", err)
		return 2
	}
	logf("prioby %s: node %q, container labels %s", version, *node, how)
	procs.see = func(id string) { mc.see(id) }

	r := newTraceReporter(*slowN)
	m := &metrics{r: r, node: *node, checks: cs, labels: mc}
	warn = m.warn

	setMemoryLimit()
	trc, err := newTracer(ctx, r, cmp.Or(hz, cpuHz))
	if err != nil {
		logf("load tracer: %v", err)
		if strings.Contains(err.Error(), "system analysis request was not handled") {
			logf("this happens when the node's PIDs are not the kernel's own (kind, k3d, Docker in Docker) and were not detected as such; the stock Parca agent needs --pid-namespace-translation-mode=auto there")
		}
		return 1
	}
	defer trc.Close()
	if err := trc.AttachSchedMonitor(); err != nil {
		logf("sched monitor: %v", err)
		return 1
	}
	var early atomic.Pointer[grpcProbe] // gp, once it is there
	started := make(chan []string, 16)  // programs to probe now, not at the next scan (below)
	starts := newStarts()
	if err := readStarts(ctx, func(pid libpf.PID, first bool) {
		if g := early.Load(); g != nil && first {
			g.started(uint32(pid))
		}
		if b := bunNames.Load(); b != nil && first {
			b.started(uint32(pid))
		}
		go trc.ForceProcessPID(pid) // it waits while the profiler is busy with others
	}, func(pids []string) {
		starts.add(pids)
		select {
		case started <- pids:
		default: // the next scan finds them
		}
	}); err != nil {
		logf("programs that run for less than a second will miss calls and CPU samples: %v", err)
	}

	// An optional part that cannot load is logged, skipped and shown in /status as a warning: the others keep running.
	skip := func(name string, err error) { m.warn(name, "skipped: "+err.Error()) }
	var probes []*extProbe
	if *doNet {
		r.np = newNetProbe(*server, r.onDur, func(what string, err error) { m.warn(what, err.Error()) })
		probes = append(probes, r.np.extProbe)
	}
	var waits []*waitProbe
	if *doFsync {
		waits = append(waits, fsyncProbe())
	}
	if *doLock && can(partLock) {
		waits = append(waits, lockProbe())
	}
	if *doFileio && can(partFileio) {
		waits = append(waits, fileioProbe())
	}
	if *doRunq && can(partRunq) {
		if w, err := runqProbe(); err != nil {
			skip(measures["runq_wait"], err)
		} else {
			waits = append(waits, w)
		}
	}
	if *doOffCPU {
		if w, err := offcpuProbe(); err != nil {
			skip(measures["offcpu_wait"], err)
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
			skip(measures[p.meta.SampleTypes[0].Type], err)
			switch { // its maps are closed: nothing to read at a flush
			case r.np != nil && p == r.np.extProbe:
				r.np = nil
			case in != nil && p == in.extProbe:
				in = nil
			}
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
	if hz > 0 || *doRubyCPU {
		r.cpu = newCPUSampler(hz, auto, *doRubyCPU, func() error { // the perf events close with the tracer (trc.Close)
			trc.BeforeSample = r.cpu.countUnread(ctx, trc.GetEbpfMaps()["pid_page_to_mapping_info"])
			if err := trc.AttachTracer(nil); err != nil {
				return err
			}
			return trc.EnableProfiling()
		})
		if err := r.cpu.check(agentRuns()); err != nil {
			skip("-cpu", err)
			r.cpu = nil
		} else {
			attached++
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
	gw := newGoWaits()
	var gp *grpcProbe
	if len(kinds) > 0 && can(partGo) {
		if gp, err = newGrpcProbe(goFuncsOf(kinds...), func(k seriesKey, fs []frame, dur uint64, e uint) {
			claimNs, claimN := ppsClaim(dur, e)
			k.Len = lenOf(dur)
			if !gw.add(k, fs, dur, claimNs, claimN) {
				r.netCall(k, fs, dur, time.Now().UnixNano()-int64(dur), claimNs, claimN) // sent when the call returns
			}
		}); err != nil {
			skip("Go calls and waits (uprobes)", fmt.Errorf("%w (Go gRPC and HTTP calls, mutex and channel waits and GC pauses are not timed)", err))
			gp = nil
		} else {
			defer gp.Close()
			early.Store(gp)
			gp.scan() // the first scan before tracing; later ones on their own goroutine (below)
			r.gp = gp // before the trace loop below, which completes the rounds
		}
	}

	var cc *callCounter
	if len(calls) > 0 && can(partCalls) {
		if cc, err = newCallCounter(calls); err != nil {
			skip("-calls", err)
			cc = nil
		} else {
			defer cc.Close()
			cc.scan()
		}
	}
	if b := bunNames.Load(); b != nil && r.np != nil && r.np.maps.Buns != nil {
		if err := b.follow(r.np); err != nil {
			logf("the network calls of Bun have no JavaScript functions: %v", err)
		}
	}
	if attached == 0 && gp == nil && cc == nil {
		logf("no probe could load (see above): running with nothing to write") // a restart would fail the same way
	}
	if *metricsAddr != "" {
		m.lock = r.waits["lock_wait"] // after the probes: a skipped one is gone from r.waits
		m.waits, m.calls = waits, cc
		m.serve(*metricsAddr)
	}

	// buffered: the tracer drains its ring into this channel every 50 ms; a slow HandleTrace (a new process
	// to read) then does not leave the ring full
	traceCh := make(chan *libpf.EbpfTrace, 1024)
	if err := trc.StartMapMonitors(ctx, traceCh); err != nil {
		logf("map monitors: %v", err)
		return 1
	}

	go r.touch.run(ctx, trc.GetInterpretersForPID)

	// shortcut: 30 windows (5 min at -flush 10s) kept in memory while Parca is down; make it a flag if users need longer.
	snd := &sender{server: *server, token: token, max: 30, m: m}
	last, lastStats := time.Now(), time.Now()
	var idleLogged [2]uint64 // idle futex waits (count, ns) at the last log line: the counters stay totals for /metrics
	var held []series        // of new containers that have no name yet (addLabels)
	flush := func(ctx context.Context, final bool) {
		now := time.Now() // not the ticker's: after a slow write its tick is old, and the window would say less time than it has
		if r.np != nil {
			for _, e := range r.j.settle(now, final, r.np.sweep) { // lost its stack, not its time
				r.unwoundNot(e)
			}
			if b := bunNames.Load(); b != nil {
				for _, h := range b.answered(now, final) {
					r.addRound(h)
				}
			}
		}
		if in != nil {
			for _, e := range r.inj.settle(now, final, in.sweep) {
				r.in.addRest(r.reqKey(seriesKey{PID: int64(e.pid)}, e), int64(e.dur), 1)
			}
			r.routes.forget()
		}
		ss := append(append(r.net.flush(last, now.Sub(last)), r.slow.flush(last, now.Sub(last))...), r.in.flush(last, now.Sub(last))...)
		for _, w := range waits {
			ss = append(ss, w.flush(last, now.Sub(last), final)...)
		}
		ss = append(ss, gw.flush(last, now.Sub(last))...)
		ss = append(ss, starts.flush(last, now.Sub(last))...)
		if r.cpu != nil {
			ss = append(ss, r.cpu.flush(last, now.Sub(last))...)
		}
		if cc != nil {
			ss = append(ss, cc.flush(last, now.Sub(last))...)
		}
		if b := bunNames.Load(); b != nil {
			b.forget()
		}
		procs.forget() // after the flush: the processes that exited in this window kept their labels
		ss, held = addLabels(ctx, append(held, ss...), *node, mc, final)
		noNames.tell(ctx, mc)
		m.tally(ss, now)
		snd.send(ctx, ss)
		logf("%s; traces=%d unjoined=%d in_unjoined=%d", snd.outcome(len(ss)), r.traces.Load(), r.j.unjoined(), r.inj.unjoined())
		last = now
		if now.Sub(lastStats) >= time.Minute {
			logf("frames (type=total/unnamed; native ones are named at the flush): %s", r.fr.summary())
			logf("sampling (per stream: 2^n ns): %s", streamShifts())
			if n, miss := r.handoffs.Load(), r.missed.Load(); n+miss > 0 {
				logf("hand-off threads: %d calls charged to the waking thread, %d without its stack", n, miss)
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
		// SIGTERM: the last flush begins writes in the 5 s after it, and every write has 8 s from then, also one that the flush
		// before it began: given up sooner, Parca may store it all the same, and the last flush would send it again. Docker
		// kills after 10 s, or as the installs say (15 s), and probes that let go can take up to 3 s more.
		late, cancel := outlive(ctx, 5*time.Second)
		defer cancel()
		end, giveUp := outlive(ctx, 8*time.Second)
		defer giveUp()
		snd.end = end
		for {
			select {
			case <-ctx.Done():
				flush(late, true)
				if n, _ := snd.windows(); n > 0 {
					logf("stopping: %d windows that Parca has not taken are lost", n)
				}
				return
			case <-t.C:
				if ctx.Err() == nil { // both can be ready: then the last flush is next
					flush(ctx, false)
				}
			}
		}
	}()

	go func() {
		for range time.Tick(time.Second) {
			tickStreams()
		}
	}()
	if r.cpu != nil {
		go func() {
			for range time.Tick(10 * time.Second) { // it reads 5 µs per process of the host
				if err := r.cpu.check(agentRuns()); err != nil {
					logf("-cpu: %v", err)
				}
			}
		}()
	}

	// executables started since the last scan: reading a large one takes seconds, so not in flush, which
	// would write late
	go func() {
		t := time.NewTicker(min(*every, 10*time.Second))
		defer t.Stop()
		for {
			var pids []string // all
			select {
			case <-ctx.Done():
				return
			case pids = <-started:
			case <-t.C:
			}
			if cc != nil {
				cc.scan(pids...)
			}
			if gp != nil {
				gp.scan(pids...)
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
			stop()
			<-flushed // as at SIGTERM
			return 1  // non-zero, so restart: on-failure / Kubernetes restart it
		case err := <-ringBroken:
			logf("%v: starting again", err)
			stop()
			<-flushed
			return 1
		case <-ctx.Done():
			<-flushed // the last window is written (or 8 s passed)
			return 0
		}
	}
}
