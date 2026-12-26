package main

import (
	"bufio"
	"errors"
	"fmt"
	"io"
	"maps"
	"os"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/cilium/ebpf"
	"github.com/cilium/ebpf/link"

	"go.opentelemetry.io/ebpf-profiler/libpf"
	"go.opentelemetry.io/ebpf-profiler/libpf/pfelf"
	"go.opentelemetry.io/ebpf-profiler/times"
	"go.opentelemetry.io/ebpf-profiler/tracer"
)

//go:generate go tool bpf2go -target amd64,arm64 -cc clang lock bpf/lock.bpf.c -- -Ibpf -O2 -g
//go:generate go tool bpf2go -target amd64,arm64 -cc clang fileio bpf/fileio.bpf.c -- -Ibpf -O2 -g
//go:generate go tool bpf2go -target amd64,arm64 -cc clang runq bpf/runq.bpf.c -- -Ibpf -O2 -g
//go:generate go tool bpf2go -target amd64,arm64 -cc clang offcpu bpf/offcpu.bpf.c -- -Ibpf -O2 -g

// Budgets of the wait probes (bpf/waits.h): pps shift e from 24 (17 ms). Its floor is today's cut-off
// below which unwinding costs more than the wait (docs/numbers.md#overhead): 2^17 ns (131 µs) for
// fsync, lock, fileio and offcpu, 2^20 ns (1 ms) for runq.
var (
	fsyncStream  = newStream("fsync", 0, 24, 17, 40)
	lockStream   = newStream("lock", 0, 24, 17, 40)
	fileioStream = newStream("fileio", 0, 24, 17, 40)
	runqStream   = newStream("runq", 0, 24, 20, 40)
	offcpuStream = newStream("offcpu", 0, 30, 17, 40) // from 1 s: a host has many idle threads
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

	walked     *ebpf.Map // the waits picked to be unwound, summed per process, op and window (walkedKey)
	cfg        *ebpf.Map // cfg[1] is win, for bpf/waits.h
	mu         sync.Mutex
	win        uint32              // the flush window now, modulo 4: each picked wait carries it, so its stack is matched with it
	recv       map[fastKey]fastVal // stacks received (received), keyed like walked
	tracesLost atomic.Uint64       // picked waits whose stack never arrived (settle)
}

// fastKey and fastVal mirror struct fast_key and fast_val in bpf/waits.h. In fast, Op is the op and the length's class (lenOf) << 1.
type fastKey struct{ PID, Op uint32 }
type fastVal struct{ Count, Ns uint64 }

// walkedKey: op and flush window share fastKey.Op.
func walkedKey(pid, op, win uint32) fastKey { return fastKey{PID: pid, Op: op | win<<1} }

type closeFn func() error

func (f closeFn) Close() error { return f() }

// newWaitProbe: exact says every return hook sits on a function an entry hook has too (bpf/waits.h exact_exits).
func newWaitProbe(name, sampleType string, ops []string, st *stream, load func() (*ebpf.CollectionSpec, error), hooks []hook, exact bool, setup func(*ebpf.Collection) error) *waitProbe {
	w := &waitProbe{extProbe: &extProbe{meta: typeMeta(sampleType)}, agg: newAgg(name, sampleType, "nanoseconds"), ops: ops, st: st, last: map[fastKey]fastVal{}, recv: map[fastKey]fastVal{}}
	w.attach = func(ref *tracer.CollectTrampolineRef) ([]io.Closer, error) {
		spec, err := load()
		if err != nil {
			return nil, err
		}
		if err := fit(spec); err != nil {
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
			case "tp_btf":
				l, err = link.AttachTracing(link.TracingOptions{Program: p})
			case "kretprobe-any":
				l, err = kretprobe(h.sym, p)
			default:
				l, err = link.Kretprobe(h.sym, p, retOpts)
			}
			if err != nil {
				if h.why == "" {
					return cl, fmt.Errorf("attach %s to %s: %w", h.prog, h.sym, err)
				}
				warn(h.why, fmt.Sprintf("%s: %v", h.sym, err))
				failed[h.sym] = true
				continue
			}
			cl = append(cl, l)
		}
		if err := coll.Variables["attached_at"].Set(uint64(times.GetKTime())); err != nil { // a wait begun before now may have no return probe
			return cl, err
		}
		w.fast, w.cfg = coll.Maps["fast"], coll.Maps["cfg"]
		waitsLost.add(coll.Maps["lost"])
		skipped.add(slices.Collect(maps.Values(coll.Programs))...)
		w.goPids, w.walked = coll.Maps["go_pids"], coll.Maps["walked"]
		return cl, nil
	}
	return w
}

// skipped: how often the kernel did not run one of our kernel probes because its CPU was marked as running an eBPF program
// (prioby_probe_skipped_total). On a preemptible kernel a thread that is preempted inside a bpf system call, the stock
// agent's too, leaves its CPU marked until it runs again. Measured with 256 busy threads on 4 CPUs: 0.9% of the runs.
var skipped skippedRuns

type skippedRuns struct {
	mu    sync.Mutex
	progs []*ebpf.Program
}

func (s *skippedRuns) add(ps ...*ebpf.Program) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.progs = append(s.progs, ps...)
}

func (s *skippedRuns) sum() (n uint64) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, p := range s.progs {
		if st, err := p.Stats(); err == nil { // an error: its probe was unloaded
			n += st.RecursionMisses
		}
	}
	return n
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
			if kprobeEventsWritable() == nil { // else hostChecks has said it
				warn("many threads inside "+sym+" at once", fmt.Sprintf("only about 2 per CPU are timed: %v", err))
			}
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

// value splits a trampoline value (bpf/waits.h): duration bits 0-54, the flush window bits 55-56 (received), the
// pps shift e bits 57-62, the op label bit 63.
func (w *waitProbe) value(v uint64) (dur uint64, e uint, op string) {
	return v & (1<<55 - 1), uint(v>>57) & 63, w.op(uint32(v >> 63))
}

func (w *waitProbe) op(n uint32) string {
	if int(n) < len(w.ops) {
		return w.ops[n]
	}
	return ""
}

// flush adds the waits not unwound since the last flush, and the picked ones whose stack never came,
// then returns the probe's profiles. final: no more stacks come, the window that ends now is settled too.
func (w *waitProbe) flush(start time.Time, dur time.Duration, final bool) []series {
	if w.fast != nil {
		gone := exited(w.last, func(k fastKey) uint32 { return k.PID })
		now := map[fastKey]fastVal{}
		err := readMap(w.fast, func(k fastKey, per []fastVal) {
			var s fastVal
			for _, v := range per {
				s.Count += v.Count
				s.Ns += v.Ns
			}
			now[k] = s
		})
		if err != nil { // the totals only grow: the next flush adds this window's too
			logf("%s: read map: %v", w.agg.name, err)
		} else {
			w.addFast(now)
			dropKeys(w.fast, w.last, gone)
		}
	}
	if w.walked != nil {
		w.mu.Lock()
		wins := []uint32{(w.win + 3) & 3}
		if final {
			wins = append(wins, w.win)
		}
		w.win = (w.win + 1) & 3
		_ = w.cfg.Put(uint32(1), w.win) // the waits picked from now on belong to the next window
		w.mu.Unlock()
		now := map[fastKey]fastVal{}
		if err := readMap(w.walked, func(k fastKey, v []fastVal) { now[k] = v[0] }); err != nil {
			logf("%s: read map: %v", w.agg.name, err)
		}
		w.settle(now, wins)
		for k := range now {
			if slices.Contains(wins, k.Op>>1) {
				_ = w.walked.Delete(k)
			}
		}
	}
	return w.agg.flush(start, dur)
}

// received counts a stack that arrived for a picked wait (ReportTraceEvent). false: it came more than a whole
// window late and settle has already counted its time as not unwound.
func (w *waitProbe) received(pid uint32, v uint64) bool {
	win := uint32(v>>55) & 3
	dur, _, _ := w.value(v)
	w.mu.Lock()
	defer w.mu.Unlock()
	if win != w.win && win != (w.win+3)&3 {
		return false
	}
	k := walkedKey(pid, uint32(v>>63), win)
	r := w.recv[k]
	w.recv[k] = fastVal{r.Count + 1, r.Ns + dur}
	return true
}

// settle compares the waits picked in the windows wins with the stacks received for them. Each had a whole
// window to arrive: one still missing is lost (the tracer's ring was full, or the tail call failed). It is
// counted in tracesLost and its time is added like a wait not unwound, so the totals stay exact.
func (w *waitProbe) settle(walked map[fastKey]fastVal, wins []uint32) {
	w.mu.Lock()
	defer w.mu.Unlock()
	for k, v := range walked {
		if r := w.recv[k]; slices.Contains(wins, k.Op>>1) && v.Count > r.Count {
			lost := fastVal{v.Count - r.Count, v.Ns - r.Ns}
			w.tracesLost.Add(lost.Count)
			w.agg.addRest(seriesKey{PID: int64(k.PID), Op: w.op(k.Op & 1), Len: lenOf(lost.Ns / lost.Count)}, int64(lost.Ns), int64(lost.Count))
		}
	}
	maps.DeleteFunc(w.recv, func(k fastKey, _ fastVal) bool { return slices.Contains(wins, k.Op>>1) })
}

// addFast adds the growth of the fast totals since the last flush; go-idle only to the idle counters.
func (w *waitProbe) addFast(now map[fastKey]fastVal) {
	for k, v := range now {
		d := fastDelta(w.last[k], v)
		if d == (fastVal{}) {
			continue
		}
		if op := w.op(k.Op & 1); op == "go-idle" {
			w.idleN.Add(d.Count)
			w.idleNs.Add(d.Ns)
		} else {
			w.agg.addRest(seriesKey{PID: int64(k.PID), Op: op, Len: uint8(k.Op >> 1)}, int64(d.Ns), int64(d.Count))
		}
	}
	w.last = now // keys gone from the map (evicted, or the process exited) are dropped here
}

// learnGo marks pid as a Go process: the kernel then sums its runtime's futex waits as go-idle. Not when it runs another program
// than exe by now: an exec ends the waits of its other threads, and their stacks come after it.
func (w *waitProbe) learnGo(pid uint32, exe string) {
	if now, _ := os.Readlink(fmt.Sprintf("/proc/%d/exe", pid)); w.goPids != nil && now == exe {
		_ = w.goPids.Put(pid, uint8(1))
	}
}

// goProgram: the program that process pid runs is written in Go. Asked of a process whose waits have no stack: a few times a
// minute, and some reads of the file each.
func goProgram(pid uint32) (is bool) {
	_ = pfelf.Guard(func() error {
		f, err := pfelf.Open(fmt.Sprintf("/proc/%d/exe", pid))
		if err != nil {
			return err
		}
		defer f.Close()
		is = f.IsGolang()
		return nil
	})
	return is
}

// unread: a stack without a frame of the program itself. The profiler has not read it yet.
func unread(fs []frame) bool {
	return fs[0] == notUnwound[0] || !slices.ContainsFunc(fs, func(f frame) bool { return f.Value().Type != libpf.KernelFrame })
}

// noStack is what a wait without a stack is shown as. The futex waits of a Go program are nearly all its idle threads' (goIdle),
// also those before the first of its stacks: left out.
func noStack(op string, pid uint32) []frame {
	if op == "futex" && goProgram(pid) {
		return dropFrames
	}
	return notUnwound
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
		switch fnOf(f) {
		case "runtime.lock2":
			return false
		case "runtime.notesleep", "runtime.notetsleep", "runtime.notetsleepg":
			idle = true
		}
	}
	return idle
}

// readMap gives f every entry of a hash map, with one value per CPU if it holds them (f must not keep the slice).
// It reads in batches, which go through the map bucket by bucket: an entry evicted meanwhile neither ends the read
// early nor starts it again, as with Iterate (the entries not reached would then count anew from 0 at the next flush),
// and it takes a few system calls, not two per entry.
func readMap[K, V any](m *ebpf.Map, f func(K, []V)) error {
	per := 1
	if m.Type() == ebpf.LRUCPUHash {
		n, err := ebpf.PossibleCPU()
		if err != nil {
			return err
		}
		per = n
	}
	ks, vs := make([]K, 128), make([]V, 128*per)
	var cur ebpf.MapBatchCursor
	for {
		n, err := m.BatchLookup(&cur, ks, vs, nil)
		for i := range n {
			f(ks[i], vs[i*per:(i+1)*per])
		}
		switch {
		case errors.Is(err, ebpf.ErrKeyNotExist): // the end
			return nil
		case errors.Is(err, syscall.ENOSPC): // the next bucket holds more than a batch
			ks, vs = make([]K, 2*len(ks)), make([]V, 2*len(vs))
		case err != nil:
			return err
		}
	}
}

// exited lists the keys of last whose process is gone; dropKeys then deletes them from the map m and from last. Asked
// before m is read, so that the read has all they did.
func exited[K comparable, V any](last map[K]V, pid func(K) uint32) (gone []K) {
	for k := range last {
		if procGone(pid(k)) {
			gone = append(gone, k)
		}
	}
	return gone
}

func dropKeys[K comparable, V any](m *ebpf.Map, last map[K]V, gone []K) {
	for _, k := range gone {
		_ = m.Delete(k)
		delete(last, k)
	}
}

func lockProbe() *waitProbe {
	fw, _ := kernelSymbol("futex_wait")
	hooks := append(futexHooks(fw, kernelSymbol),
		hook{"tp_btf", "sched_process_exec", "new_program", "a statically linked program that a Go program starts with exec misses its lock waits"},
		hook{"kprobe", "futex_wake_mark", "wake_enter", "waits ended by a client library's writer thread show in prioby_lock too, not only in prioby_net (kernel 5.16+)"})
	if _, err := kernelSymbol("futex_wait_multiple"); err == nil { // the system call is there (kernel 5.16+)
		hooks = append(hooks, hook{"kprobe", "sys_futex_waitv", "wait_enter", "futex_waitv is not timed"},
			hook{"kretprobe", "sys_futex_waitv", "futex_exit", "futex_waitv is not timed"})
	}
	// label lock: futex (idle Go runtime threads dropped: goIdle, main.go; go-idle, never written); go-mutex (grpc.go)
	w := newWaitProbe("prioby_lock", "lock_wait", []string{"futex", "go-idle"}, lockStream, loadLock, hooks, fw != "", func(c *ebpf.Collection) error { // do_futex: its return fires for wakes too, which have no start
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

// fsyncProbe: fsync, fdatasync, msync and writes to O_SYNC files, budgeted like the other waits. The hooks: bpf/fsync.bpf.c.
func fsyncProbe() *waitProbe {
	return newWaitProbe("prioby_fsync", "fsync_wait", nil, fsyncStream, loadFsync, []hook{
		{"kprobe", "sys_fsync", "sync_enter", ""},
		{"kretprobe-any", "sys_fsync", "fsync_exit", ""},
		{"kprobe", "sys_fdatasync", "sync_enter", ""},
		{"kretprobe-any", "sys_fdatasync", "fsync_exit", ""},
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

// offcpuProbe: every wait that took a thread off its CPU (bpf/offcpu.bpf.c).
func offcpuProbe() (*waitProbe, error) {
	sym, err := kernelSymbol("finish_task_switch")
	if err != nil {
		return nil, err
	}
	return newWaitProbe("prioby_offcpu", "offcpu_wait", nil, offcpuStream, loadOffcpu, []hook{{"tp_btf", "sched_switch", "switch_out", ""}, {"kprobe", sym, "switch_in", ""}}, false, nil), nil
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
