package main

import (
	"bufio"
	"errors"
	"fmt"
	"io"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/cilium/ebpf"
	"github.com/cilium/ebpf/link"

	"go.opentelemetry.io/ebpf-profiler/tracer"
)

//go:generate go tool bpf2go -target amd64,arm64 -cc clang lock bpf/lock.bpf.c -- -Ibpf -O2 -g
//go:generate go tool bpf2go -target amd64,arm64 -cc clang fileio bpf/fileio.bpf.c -- -Ibpf -O2 -g
//go:generate go tool bpf2go -target amd64,arm64 -cc clang runq bpf/runq.bpf.c -- -Ibpf -O2 -g

// Budgets of the wait probes (bpf/waits.h): pps shift e from 24 (17 ms). Its floor is today's cut-off
// below which unwinding costs more than the wait (docs/numbers.md#overhead): 2^17 ns (131 µs) for
// fsync, lock and fileio, 2^20 ns (1 ms) for runq.
var (
	fsyncStream  = newStream("fsync", 0, 24, 17, 40)
	lockStream   = newStream("lock", 0, 24, 17, 40)
	fileioStream = newStream("fileio", 0, 24, 17, 40)
	runqStream   = newStream("runq", 0, 24, 20, 40)
)

// hook: one program of a wait probe on a kernel function. kind: kprobe, kretprobe (room for 4,096
// threads at once: needs tracefs, else the probe is skipped) or kretprobe-any (falls back to the
// kernel's default room). why: "" = required; otherwise what is lost when it cannot attach (logged;
// the probe runs without it, and without the hooks on the same function after it).
type hook struct{ kind, sym, prog, why string }

// waitProbe: prioby_lock, prioby_fileio and prioby_runq (bpf/waits.h). The stacks of the waits
// drawn by the stream's budget reach the reporter through the tracer; the other waits are summed
// per process in the probe's fast map, and flush shares them among those stacks (agg.addRest).
type waitProbe struct {
	*extProbe
	agg  *agg
	ops  []string // the op label by op number; nil: no op label
	st   *stream
	fast *ebpf.Map
	last map[fastKey]fastVal

	goPids        *ebpf.Map     // prioby_lock: Go processes whose runtime futex waits the kernel sums as go-idle; nil: none learned
	idleN, idleNs atomic.Uint64 // futex waits of idle Go runtime threads, dropped (goIdle, go-idle)

	walked     *ebpf.Map // the waits picked to be unwound, summed per process and op; nil: not checked (nested PID namespace)
	mu         sync.Mutex
	recv       map[fastKey]fastVal // stacks received since the last flush (received), by the kernel's pid and op
	wlast      map[fastKey]fastVal // walked at the last flush
	pend       map[fastKey]fastVal // walked in the last window whose stacks had not arrived by its end
	tracesLost atomic.Uint64       // picked waits whose stack never arrived (settle)
}

// fastKey and fastVal mirror struct fast_key and fast_val in bpf/waits.h.
type fastKey struct{ PID, Op uint32 }
type fastVal struct{ Count, Ns uint64 }

type closeFn func() error

func (f closeFn) Close() error { return f() }

// newWaitProbe: exact says every return hook sits on a function an entry hook has too (bpf/waits.h exact_exits).
func newWaitProbe(name, sampleType string, ops []string, st *stream, load func() (*ebpf.CollectionSpec, error), hooks []hook, exact bool, setup func(*ebpf.Collection) error) *waitProbe {
	w := &waitProbe{extProbe: &extProbe{meta: typeMeta(sampleType)}, agg: newAgg(name, sampleType, "nanoseconds"), ops: ops, st: st, last: map[fastKey]fastVal{},
		recv: map[fastKey]fastVal{}, wlast: map[fastKey]fastVal{}, pend: map[fastKey]fastVal{}}
	w.attach = func(ref *tracer.CollectTrampolineRef) ([]io.Closer, error) {
		spec, err := load()
		if err != nil {
			return nil, err
		}
		if err := spec.Variables["self_pid"].Set(uint32(os.Getpid())); err != nil {
			return nil, err
		}
		if err := spec.Variables["min_e"].Set(st.lo); err != nil {
			return nil, err
		}
		var ex uint32
		if exact {
			ex = 1
		}
		if err := spec.Variables["exact_exits"].Set(ex); err != nil {
			return nil, err
		}
		sizeMaps(spec)
		coll, err := ebpf.NewCollectionWithOptions(spec, *loadOpts(ref))
		if err != nil {
			return nil, fmt.Errorf("load %s: %w", name, err)
		}
		cl := []io.Closer{closeFn(func() error { coll.Close(); return nil })}
		if err := st.bind(coll.Maps["cfg"]); err != nil {
			return cl, fmt.Errorf("%s sampling: %w", name, err)
		}
		if err := ref.InsertInto(coll.Maps["progs"], 0); err != nil {
			return cl, err
		}
		if setup != nil {
			if err := setup(coll); err != nil {
				return cl, err
			}
		}
		failed := map[string]bool{} // an optional function whose entry did not attach gets no return probe: it would find no start
		for _, h := range hooks {
			if failed[h.sym] {
				continue
			}
			var l link.Link
			p := coll.Programs[h.prog]
			switch h.kind {
			case "kprobe":
				l, err = link.Kprobe(h.sym, p, nil)
			case "kretprobe-any":
				l, err = kretprobe(h.sym, p)
			default:
				l, err = link.Kretprobe(h.sym, p, retOpts)
			}
			if err != nil {
				if h.why == "" {
					return cl, fmt.Errorf("attach %s to %s: %w", h.prog, h.sym, err)
				}
				logf("%s: %s: %v (%s)", name, h.sym, err, h.why)
				failed[h.sym] = true
				continue
			}
			cl = append(cl, l)
		}
		w.fast = coll.Maps["fast"]
		waitsLost.add(coll.Maps["lost"])
		if !nestedPIDNS() { // there the tracer's PIDs are translated, not the kernel's
			w.goPids = coll.Maps["go_pids"]
			w.walked = coll.Maps["walked"]
		}
		return cl, nil
	}
	return w
}

// tracefsGroup prefixes the kprobe events prioby makes in tracefs, so removeStaleKprobes finds them.
const tracefsGroup = "prioby"

// retOpts: every kretprobe's options. Threads sleep inside these calls (waits, recv, fsync): the
// default limit (2 per CPU) of returns in flight would lose most of them. 4096 is the kernel's
// largest; it needs tracefs (checked at start).
var retOpts = &link.KprobeOptions{RetprobeMaxActive: 4096, TraceFSPrefix: tracefsGroup}

// kretprobe attaches with retOpts; where tracefs cannot be written (Docker's AppArmor profile on Ubuntu, a read-only
// mount) it falls back to the kernel's perf path without the 4,096 room, as before: -fsync and -net need no tracefs.
func kretprobe(sym string, prg *ebpf.Program) (link.Link, error) {
	l, err := link.Kretprobe(sym, prg, retOpts)
	if err != nil {
		if l2, err2 := link.Kretprobe(sym, prg, nil); err2 == nil {
			logf("%s: return probe without room for 4,096 threads at once (tracefs: %v)", sym, err)
			return l2, nil
		}
	}
	return l, err
}

// removeStaleKprobes removes the tracefs kprobe events of earlier prioby runs that did not exit
// cleanly (killed, crashed): a kretprobe with a limit is a tracefs event, which outlives its
// process. An event still in use (another prioby on this host) is busy and stays.
func removeStaleKprobes() {
	for _, dir := range []string{"/sys/kernel/tracing", "/sys/kernel/debug/tracing"} {
		b, err := os.ReadFile(dir + "/kprobe_events")
		if err != nil {
			continue
		}
		for _, ev := range staleEvents(string(b)) {
			if f, err := os.OpenFile(dir+"/kprobe_events", os.O_WRONLY|os.O_APPEND, 0); err == nil {
				_, _ = f.WriteString("-:" + ev + "\n")
				f.Close()
			}
		}
		return
	}
}

// staleEvents: group/event of each prioby kprobe event in a kprobe_events file ("r4096:prioby_ab12/do_futex do_futex").
func staleEvents(text string) []string {
	var out []string
	for _, l := range strings.Split(text, "\n") {
		_, ev, ok := strings.Cut(strings.Fields(l + " x")[0], ":")
		if ok && strings.HasPrefix(ev, tracefsGroup+"_") {
			out = append(out, ev)
		}
	}
	return out
}

// value splits a trampoline value (bpf/waits.h): duration bits 0-56, the pps shift e bits 57-62,
// the op label bit 63.
func (w *waitProbe) value(v uint64) (dur uint64, e uint, op string) {
	return v & (1<<57 - 1), uint(v>>57) & 63, w.op(uint32(v >> 63))
}

func (w *waitProbe) op(n uint32) string {
	if int(n) < len(w.ops) {
		return w.ops[n]
	}
	return ""
}

// flush adds the waits not unwound since the last flush, and the picked ones whose stack never came,
// then returns the probe's profiles.
func (w *waitProbe) flush(start time.Time, dur time.Duration) []series {
	if w.fast != nil {
		now := map[fastKey]fastVal{}
		var k fastKey
		var per []fastVal
		it := w.fast.Iterate()
		for it.Next(&k, &per) {
			var s fastVal
			for _, v := range per {
				s.Count += v.Count
				s.Ns += v.Ns
			}
			now[k] = s
		}
		if err := it.Err(); err != nil && !errors.Is(err, ebpf.ErrIterationAborted) {
			logf("%s: read map: %v", w.agg.name, err)
		}
		w.addFast(now)
	}
	if w.walked != nil {
		now := map[fastKey]fastVal{}
		var k fastKey
		var v fastVal
		it := w.walked.Iterate()
		for it.Next(&k, &v) {
			now[k] = v
		}
		if err := it.Err(); err != nil && !errors.Is(err, ebpf.ErrIterationAborted) {
			logf("%s: read map: %v", w.agg.name, err)
		}
		w.settle(now)
	}
	return w.agg.flush(start, dur)
}

// received counts a stack that arrived for a picked wait (ReportTraceEvent), by pid and op number.
func (w *waitProbe) received(pid uint32, v uint64) {
	if w.walked == nil {
		return
	}
	dur, _, _ := w.value(v)
	k := fastKey{PID: pid, Op: uint32(v >> 63)}
	w.mu.Lock()
	r := w.recv[k]
	w.recv[k] = fastVal{r.Count + 1, r.Ns + dur}
	w.mu.Unlock()
}

// settle compares the walked totals (now) with the stacks received. A stack that has not arrived a
// whole window after its window ended is lost (the tracer's ring was full, or the tail call failed):
// it is counted in tracesLost and its time is added like a wait not unwound, so the totals stay exact.
func (w *waitProbe) settle(now map[fastKey]fastVal) {
	w.mu.Lock()
	recv := w.recv
	w.recv = map[fastKey]fastVal{}
	w.mu.Unlock()
	keys := map[fastKey]bool{}
	for _, m := range []map[fastKey]fastVal{now, w.pend, recv} {
		for k := range m {
			keys[k] = true
		}
	}
	pend := map[fastKey]fastVal{}
	for k := range keys {
		lost, p := settleKey(w.pend[k], fastDelta(w.wlast[k], now[k]), recv[k])
		if lost.Count > 0 {
			w.tracesLost.Add(lost.Count)
			w.agg.addRest(seriesKey{PID: int64(k.PID), Op: w.op(k.Op)}, int64(lost.Ns), int64(lost.Count))
		}
		if p.Count > 0 {
			pend[k] = p
		}
	}
	w.wlast, w.pend = now, pend
}

// settleKey: arrivals pay the oldest walks first (prev: still pending from the window before); what
// prev has left is lost; walked in this window and not paid for stays pending.
func settleKey(prev, walked, recv fastVal) (lost, pending fastVal) {
	a := fastVal{min(recv.Count, prev.Count), min(recv.Ns, prev.Ns)}
	lost = fastVal{prev.Count - a.Count, prev.Ns - a.Ns}
	recv = fastVal{recv.Count - a.Count, recv.Ns - a.Ns}
	return lost, fastVal{walked.Count - min(recv.Count, walked.Count), walked.Ns - min(recv.Ns, walked.Ns)}
}

// addFast adds the growth of the fast totals since the last flush; go-idle only to the idle counters.
func (w *waitProbe) addFast(now map[fastKey]fastVal) {
	for k, v := range now {
		d := fastDelta(w.last[k], v)
		if d.Count == 0 {
			continue
		}
		if op := w.op(k.Op); op == "go-idle" {
			w.idleN.Add(d.Count)
			w.idleNs.Add(d.Ns)
		} else {
			w.agg.addRest(seriesKey{PID: int64(k.PID), Op: op}, int64(d.Ns), int64(d.Count))
		}
	}
	w.last = now // keys gone from the map (evicted, or the process exited) are dropped here
}

// learnGo marks pid as a Go process: the kernel then sums its runtime's futex waits as go-idle.
func (w *waitProbe) learnGo(pid uint32) {
	if w.goPids != nil {
		_ = w.goPids.Put(pid, uint8(1))
	}
}

// fastDelta: the waits since last; a total below last was evicted and started again from 0.
func fastDelta(last, now fastVal) fastVal {
	if now.Count < last.Count {
		return now
	}
	return fastVal{now.Count - last.Count, now.Ns - last.Ns}
}

// goIdle: a futex wait of the Go runtime on a note, not a lock: a thread parked with no work (stopm), sysmon's
// sleep, waits for every P to stop (notesleep, notetsleep, notetsleepg; futexsleep is inlined in Go 1.26).
// Contention on the runtime's own locks (lock2) stays a lock.
func goIdle(fs []frame) bool {
	idle := false
	for _, f := range fs {
		switch f.Fn {
		case "runtime.lock2":
			return false
		case "runtime.notesleep", "runtime.notetsleep", "runtime.notetsleepg":
			idle = true
		}
	}
	return idle
}

func lockProbe() *waitProbe {
	fw, _ := kernelSymbol("futex_wait")
	// label lock: futex (idle Go runtime threads dropped: goIdle, main.go; go-idle, never written); go-mutex (grpc.go)
	w := newWaitProbe("prioby_lock", "lock_wait", []string{"futex", "go-idle"}, lockStream, loadLock, append(futexHooks(fw, kernelSymbol),
		hook{"kprobe", "sys_futex_waitv", "wait_enter", "futex_waitv is not timed (kernel 5.16+)"},
		hook{"kretprobe", "sys_futex_waitv", "futex_exit", "futex_waitv is not timed (kernel 5.16+)"},
		hook{"kprobe", "futex_wake_mark", "wake_enter", "waits ended by a client library's writer thread show in prioby_lock too, not only in prioby_net (kernel 5.16+)"},
	), fw != "", func(c *ebpf.Collection) error { // do_futex: its return fires for wakes too, which have no start
		for _, n := range handoffThreads {
			var b [16]byte
			copy(b[:15], n)
			if err := c.Maps["handoff"].Put(b, uint8(1)); err != nil {
				return fmt.Errorf("hand-off threads: %w", err)
			}
		}
		return nil
	})
	w.agg.opLabel = "lock"
	return w
}

// futexHooks: the wait functions themselves where futex_wait (sym: its name in kallsyms) is one,
// so a FUTEX_WAKE takes no probe; else do_futex, every futex call, filtered by op in the kernel.
func futexHooks(sym string, find func(string) (string, error)) []hook {
	if sym == "" {
		return []hook{{"kprobe", "do_futex", "futex_enter", ""}, {"kretprobe", "do_futex", "futex_exit", ""}}
	}
	hs := []hook{{"kprobe", sym, "wait_enter", ""}, {"kretprobe", sym, "futex_exit", ""}}
	for _, n := range []string{"futex_lock_pi", "futex_wait_requeue_pi"} {
		why := n + " waits (priority-inheritance locks) are not timed"
		if s, err := find(n); err == nil {
			n = s
		}
		hs = append(hs, hook{"kprobe", n, "wait_enter", why}, hook{"kretprobe", n, "futex_exit", why})
	}
	return hs
}

func fileioProbe() *waitProbe {
	const v = "readv, preadv, writev and pwritev are not timed"
	// not exact: the return probes fire for sockets and pipes too, which have no start
	return newWaitProbe("prioby_fileio", "fileio_wait", []string{"read", "write"}, fileioStream, loadFileio, []hook{
		{"kprobe", "vfs_read", "read_enter", ""},
		{"kretprobe", "vfs_read", "io_exit", ""},
		{"kprobe", "vfs_write", "write_enter", ""},
		{"kretprobe", "vfs_write", "io_exit", ""},
		{"kprobe", "vfs_readv", "read_enter", v},
		{"kretprobe", "vfs_readv", "io_exit", v},
		{"kprobe", "vfs_writev", "write_enter", v},
		{"kretprobe", "vfs_writev", "io_exit", v},
	}, false, nil)
}

// fsyncProbe: fsync, fdatasync and msync (vfs_fsync_range serves all three), budgeted like the other waits.
func fsyncProbe() *waitProbe {
	return newWaitProbe("prioby_fsync", "fsync_wait", nil, fsyncStream, loadFsync, []hook{
		{"kprobe", "vfs_fsync_range", "fsync_enter", ""},
		{"kretprobe-any", "vfs_fsync_range", "fsync_exit", ""},
	}, true, nil)
}

func runqProbe() (*waitProbe, error) {
	sym, err := kernelSymbol("finish_task_switch")
	if err != nil {
		return nil, err
	}
	return newWaitProbe("prioby_runq", "runq_wait", nil, runqStream, loadRunq, []hook{{"kprobe", sym, "switch_in", ""}}, false, nil), nil
}

// kernelSymbol finds name in /proc/kallsyms, or a copy the compiler made of it (name.isra.0,
// name.constprop.0, never a name.cold piece): finish_task_switch is one on some kernels (Docker Desktop's 7.0, Ubuntu's
// 7.0 azure x86_64, which lists finish_task_switch.isra.0.cold first).
func kernelSymbol(name string) (string, error) {
	f, err := os.Open("/proc/kallsyms")
	if err != nil {
		return "", err
	}
	defer f.Close()
	if s := findSymbol(f, name); s != "" {
		return s, nil
	}
	return "", fmt.Errorf("kernel function %s not found in /proc/kallsyms", name)
}

func findSymbol(r io.Reader, name string) string {
	var copyOf string
	sc := bufio.NewScanner(r)
	for sc.Scan() {
		f := strings.Fields(sc.Text()) // address type name [module]
		if len(f) < 3 {
			continue
		}
		if f[2] == name {
			return name
		}
		// name.cold is the compiler's split-off unlikely tail, not an entry point: a kprobe cannot attach there
		if copyOf == "" && strings.HasPrefix(f[2], name+".") && !strings.Contains(f[2], ".cold") {
			copyOf = f[2]
		}
	}
	return copyOf
}
