// prioby (named fwcollector before D27): a companion to stock Parca. It runs the OTel eBPF profiler's tracer
// (Parca's fork) WITHOUT perf sampling, adds its own kprobes for fsync and outgoing
// TCP rounds, lets the tracer unwind and name the stacks, and writes the result to
// the Parca server's WriteRaw API as fireweave_fsync / fireweave_net profiles.
package main

import (
	"context"
	"flag"
	"fmt"
	"os"
	"os/signal"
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
	fs, net *agg
	j       *joiner
	fr      *frameStats
	traces  atomic.Uint64
}

func (r *traceReporter) ReportTraceEvent(t *libpf.Trace, m *samples.TraceEventMeta) error {
	if m.ProfileType == nil || len(m.ProfileType.SampleTypes) == 0 || len(m.ContextValues) == 0 {
		return nil
	}
	k := seriesKey{Comm: m.Comm.String(), Container: m.ContainerID.String(), PID: int64(m.PID)}
	for _, h := range t.Frames {
		f := h.Value()
		r.fr.count(f.Type.String(), f.FunctionName.String())
	}
	switch m.ProfileType.SampleTypes[0].Type {
	case "fsync_wait":
		r.traces.Add(1)
		r.fs.add(k, toFrames(t), int64(m.ContextValues[0]))
	case "net_wait":
		r.traces.Add(1)
		if h, ok := r.j.addStack(m.ContextValues[0], k, toFrames(t), time.Now()); ok {
			k.DPort = h.dport
			r.net.add(k, h.frames, int64(h.dur))
		}
	}
	return nil
}

type noExec struct{}

func (noExec) ReportExecutable(*reporter.ExecutableMetadata) {}

// version is set at build time: -ldflags "-X main.version=v0.1.0".
var version = "dev"

func main() {
	server := flag.String("server", "http://parca:7070", "Parca server base URL (WriteRaw over the HTTP gateway)")
	doFsync := flag.Bool("fsync", false, "enable the fsync probe (profile fireweave_fsync)")
	doNet := flag.Bool("net", false, "enable the outgoing-TCP round probe (profile fireweave_net)")
	callNames := flag.String("calls", "", "count calls of these native functions, comma-separated, named as Parca shows them (e.g. main.scoreOrders, score_orders); uprobes, kernel >= 6.6 (profile prioby_calls)")
	every := flag.Duration("flush", 10*time.Second, "how often profiles are written to Parca")
	ping := flag.Bool("ping", false, "write one synthetic profile to the server and exit (health check)")
	showVersion := flag.Bool("version", false, "print the version and exit")
	flag.Parse()
	if *showVersion {
		fmt.Println(version)
		return
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	if *ping {
		a := newAgg("fireweave_ping", "wait", "nanoseconds")
		a.add(seriesKey{Comm: "prioby", PID: int64(os.Getpid())}, []frame{{Fn: "ping"}}, 1)
		if err := writeRaw(ctx, *server, a.flush(time.Now(), time.Second)); err != nil {
			logf("ping failed: %v", err)
			os.Exit(1)
		}
		logf("ping ok")
		return
	}
	if !*doFsync && !*doNet && *callNames == "" {
		logf("nothing to do: pass -fsync, -net and/or -calls")
		os.Exit(2)
	}

	// Without map_files access the tracer runs but Java/.NET/Python frames stay unnamed, with no error.
	if st, err := os.ReadFile("/proc/self/status"); err == nil && !hasCap(string(st), capCheckpointRestore) && !hasCap(string(st), capSysAdmin) {
		logf("missing CAP_CHECKPOINT_RESTORE (or CAP_SYS_ADMIN on kernels before 5.9): Java, .NET and Python frames would stay unnamed")
		os.Exit(1)
	}

	r := &traceReporter{fs: newAgg("fireweave_fsync", "fsync_wait", "nanoseconds"), net: newAgg("fireweave_net", "net_wait", "nanoseconds"), j: newJoiner(), fr: newFrameStats()}

	times.StartRealtimeSync(ctx, 3*time.Minute)
	interp := interpreterconfig.AllInterpreters() // Go is symbolized in-process from gopclntab
	interp.CUDA.Disabled = true
	// Our probes fire inside a C method (IO#fsync, PG::Connection#exec): native resume would drop every Ruby frame (NOTES.md, Ruby track).
	interp.Ruby.SkipNativeResume = true
	trc, err := tracer.NewTracer(ctx, &tracer.Config{
		ExecutableReporter:        noExec{},
		TraceReporter:             r,
		InterpretersConfig:        interp,
		Intervals:                 times.New(5*time.Second, 5*time.Second, time.Minute),
		SamplesPerSecond:          19, // unused: perf sampling is never attached
		FilterErrorFrames:         true,
		FilterIdleFrames:          true,
		KernelVersionCheck:        true,
		TraceBufferSizeMultiplier: 1,
	})
	if err != nil {
		logf("load tracer: %v", err)
		os.Exit(1)
	}
	defer trc.Close()
	trc.StartPIDEventProcessor(ctx)
	if err := trc.AttachSchedMonitor(); err != nil {
		logf("sched monitor: %v", err)
		os.Exit(1)
	}

	var probes []*extProbe
	if *doFsync {
		probes = append(probes, fsyncProbe())
	}
	if *doNet {
		probes = append(probes, netProbe(func(id, dur uint64, dport uint16) {
			if h, ok := r.j.addDur(id, dur, dport, time.Now()); ok {
				k := h.key
				k.DPort = dport
				r.net.add(k, h.frames, int64(dur))
			}
		}))
	}
	for _, p := range probes {
		if err := trc.Enable(ctx, p); err != nil {
			logf("probe %s failed: %v", p.meta.SampleTypes[0].Type, err)
			os.Exit(1)
		}
		defer p.Unload()
		logf("probe %s attached", p.meta.SampleTypes[0].Type)
	}

	var cc *callCounter
	if *callNames != "" {
		if cc, err = newCallCounter(strings.Split(*callNames, ",")); err != nil {
			logf("calls: %v", err)
			os.Exit(1)
		}
		defer cc.Close()
		cc.scan()
	}

	traceCh := make(chan *libpf.EbpfTrace)
	if err := trc.StartMapMonitors(ctx, traceCh); err != nil {
		logf("map monitors: %v", err)
		os.Exit(1)
	}

	go func() {
		t := time.NewTicker(*every)
		defer t.Stop()
		last, lastStats := time.Now(), time.Now()
		for {
			select {
			case <-ctx.Done():
				return
			case now := <-t.C:
				r.j.expire(now, 30*time.Second)
				ss := append(r.fs.flush(last, now.Sub(last)), r.net.flush(last, now.Sub(last))...)
				if cc != nil {
					ss = append(ss, cc.flush(last, now.Sub(last))...)
					cc.scan() // executables started since the last flush
				}
				if err := writeRaw(ctx, *server, ss); err != nil {
					logf("write: %v", err)
				}
				logf("flushed %d series; traces=%d unjoined=%d", len(ss), r.traces.Load(), r.j.dropped)
				last = now
				if now.Sub(lastStats) >= time.Minute {
					logf("frames (type=total/unnamed; native names come from the server): %s", r.fr.summary())
					lastStats = now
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
			return
		case <-ctx.Done():
			return
		}
	}
}

const (
	capSysAdmin          = 21
	capCheckpointRestore = 40
)

// hasCap reports whether the CapEff line of a /proc/<pid>/status text has the capability bit set.
func hasCap(status string, bit uint) bool {
	for _, l := range strings.Split(status, "\n") {
		if v, ok := strings.CutPrefix(l, "CapEff:"); ok {
			n, err := strconv.ParseUint(strings.TrimSpace(v), 16, 64)
			return err == nil && n&(1<<bit) != 0
		}
	}
	return false
}
