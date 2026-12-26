package main

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
	"unique"

	"go.opentelemetry.io/ebpf-profiler/libpf"
	"go.opentelemetry.io/ebpf-profiler/reporter/samples"
)

func TestFindSymbol(t *testing.T) {
	const kallsyms = `ffff800080001c60 t finish_task_switch.isra.0.cold
ffff8000800a9c60 t finish_task_switch_prep
ffff8000800a9c68 t finish_task_switch.isra.0
ffff80008014e368 T do_futex
ffff800080001000 t vfs_read_helper [somemod]
`
	for _, c := range []struct{ name, want string }{
		{"finish_task_switch", "finish_task_switch.isra.0"}, // the compiler's copy, not a longer name or its .cold piece
		{"do_futex", "do_futex"},
		{"vfs_read", ""},
	} {
		if got := findSymbol(strings.NewReader(kallsyms), c.name); got != c.want {
			t.Errorf("findSymbol(%q) = %q, want %q", c.name, got, c.want)
		}
	}
	if got := findSymbol(strings.NewReader("1 t f.isra.0\n2 T f\n"), "f"); got != "f" {
		t.Errorf("exact name must win over a copy: got %q", got)
	}
}

func TestFastDelta(t *testing.T) {
	if d := fastDelta(fastVal{10, 1000}, fastVal{15, 1600}); d != (fastVal{5, 600}) {
		t.Errorf("growth: %+v", d)
	}
	if d := fastDelta(fastVal{10, 1000}, fastVal{3, 90}); d != (fastVal{3, 90}) {
		t.Errorf("evicted and counted again: %+v", d)
	}
	if d := fastDelta(fastVal{}, fastVal{2, 20}); d != (fastVal{2, 20}) {
		t.Errorf("new: %+v", d)
	}
}

func TestWaitValueAndOpLabel(t *testing.T) {
	w := &waitProbe{agg: newAgg("prioby_fileio", "fileio_wait", "nanoseconds"), ops: []string{"read", "write"}}
	for _, c := range []struct {
		v   uint64
		dur uint64
		e   uint
		op  string
	}{{24<<57 | 250_000, 250_000, 24, "read"}, {1<<63 | 20<<57 | 3_000_000, 3_000_000, 20, "write"}} {
		d, e, op := w.value(c.v)
		if d != c.dur || e != c.e || op != c.op {
			t.Errorf("value(%x) = %d %d %q", c.v, d, e, op)
		}
		cNs, cN := ppsClaim(d, e)
		w.agg.addW(seriesKey{Comm: "app", PID: 1, Op: op}, []frame{marker("readCatalog")}, int64(d), cNs, cN)
		if op == "read" { // the same claim under dropFrames (a goIdle wait): it takes half the rest, then is left out
			w.agg.addW(seriesKey{Comm: "app", PID: 1, Op: op}, dropFrames, int64(d), cNs, cN)
		}
	}
	w.agg.addRest(seriesKey{PID: 1, Op: "read"}, 900, 30) // the fast sums: shared, as the write (2^20 ns or more) claims none
	got := map[string][2]int64{}
	for _, s := range w.agg.flush(time.Unix(0, 0), 10*time.Second) {
		var v, n int64
		for _, smp := range s.prof.Sample {
			v += smp.Value[0]
			n += smp.Value[1]
		}
		got[s.labels["op"]] = [2]int64{v, n}
	}
	if got["read"] != [2]int64{250_450, 16} || got["write"] != [2]int64{3_000_000, 1} {
		t.Errorf("per op (ns, calls): %v", got)
	}
	l := &waitProbe{}
	if _, _, op := l.value(5); op != "" {
		t.Errorf("a probe without ops must not set the op label: %q", op)
	}
}

func TestStaleEvents(t *testing.T) {
	got := staleEvents("r4096:prioby_085b9fe4/do_futex do_futex\np:kprobes/other vfs_read\nr4096:ebpf_9ba4/vfs_read vfs_read\n\n")
	if len(got) != 1 || got[0] != "prioby_085b9fe4/do_futex" {
		t.Errorf("staleEvents = %q", got)
	}
}

func TestGoIdle(t *testing.T) {
	fr := func(fns ...string) []frame {
		var fs []frame
		for _, f := range fns {
			fs = append(fs, marker(f))
		}
		return fs
	}
	for _, c := range []struct {
		fs   []frame
		want bool
	}{
		{fr("__arm64_sys_futex", "runtime.futex", "runtime.futexsleep", "runtime.notesleep", "runtime.mPark", "runtime.stopm", "runtime.findRunnable"), true},
		{fr("runtime.futex", "runtime.futexsleep", "runtime.notetsleep_internal", "runtime.notetsleep", "runtime.sysmon"), true},
		{fr("runtime.futex", "runtime.futexsleep", "runtime.semasleep", "runtime.lock2", "main.work"), false},                            // the runtime's own lock
		{fr("__arm64_sys_futex", "runtime.futex", "runtime.notesleep", "runtime.stopm", "runtime.findRunnable", "runtime.park_m"), true}, // Go 1.26: futexsleep inlined
		{fr("runtime.futex", "runtime.lock2", "runtime.lock", "runtime.mheap.alloc"), false},
		{fr("__arm64_sys_futex", "0x8f1eb", "lock_stock"), false},
	} {
		if got := goIdle(c.fs); got != c.want {
			t.Errorf("goIdle(%v) = %v, want %v", c.fs, got, c.want)
		}
	}
}

// prioby_gc counts pauses, not calls; prioby_lock's op is the label lock.
func TestAggNames(t *testing.T) {
	a := newAgg("prioby_gc", "gc_pause", "nanoseconds")
	a.count, a.opLabel = "pauses", "lock"
	a.add(seriesKey{PID: 1, Op: "go-mutex"}, []frame{marker("[GC stop-the-world]")}, 5)
	ss := a.flush(time.Now(), time.Second)
	if len(ss) != 1 || ss[0].prof.PeriodType.Type != "pauses" || ss[0].prof.SampleType[1].Type != "pauses" || ss[0].labels["lock"] != "go-mutex" {
		t.Fatalf("got %+v %+v", ss[0].labels, ss[0].prof.SampleType)
	}
}

func TestFutexHooks(t *testing.T) {
	if hs := futexHooks("", nil); len(hs) != 2 || hs[0].sym != "do_futex" || hs[0].prog != "futex_enter" {
		t.Errorf("no futex_wait: %+v", hs)
	}
	find := func(n string) (string, error) {
		if n == "futex_lock_pi" {
			return n + ".isra.0", nil
		}
		return "", errors.New("not found")
	}
	hs := futexHooks("futex_wait", find)
	var got []string
	for _, h := range hs {
		got = append(got, h.kind+" "+h.sym+" "+h.prog)
		if h.sym == "do_futex" {
			t.Errorf("do_futex hooked next to futex_wait: %+v", h)
		}
	}
	want := "kprobe futex_wait wait_enter,kretprobe futex_wait futex_exit,kprobe futex_lock_pi.isra.0 wait_enter,kretprobe futex_lock_pi.isra.0 futex_exit,kprobe futex_wait_requeue_pi wait_enter,kretprobe futex_wait_requeue_pi futex_exit"
	if strings.Join(got, ",") != want || hs[0].why != "" || hs[2].why == "" {
		t.Errorf("got %v", got)
	}
}

// go-idle totals feed the idle counters and are never written; futex totals with no stack to share them go under [not unwound],
// but are idle too in a program written in Go, such as this one, also where a stack holds no frame of the program yet.
func TestAddFastGoIdle(t *testing.T) {
	other := exec.Command("sleep", "60") // not written in Go
	if err := other.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = other.Process.Kill(); _ = other.Wait() }()
	c := uint32(other.Process.Pid)
	w := &waitProbe{agg: newAgg("prioby_lock", "lock_wait", "nanoseconds"), ops: []string{"futex", "go-idle"}, st: lockStream, last: map[fastKey]fastVal{}, recv: map[fastKey]fastVal{}}
	pid := uint32(os.Getpid())
	w.addFast(map[fastKey]fastVal{{c, 0}: {2, 300}, {pid, 0}: {6, 600}, {pid, 1}: {10, 5000}})
	w.addFast(map[fastKey]fastVal{{c, 0}: {3, 400}, {pid, 0}: {7, 700}, {pid, 1}: {15, 9000}})
	r := &traceReporter{fr: newFrameStats(), waits: map[string]*waitProbe{"lock_wait": w}}
	kernelOnly := libpf.Frames{kernelFrame("do_futex"), unique.Make(libpf.Frame{Type: libpf.NativeFrame.Error(), AddressOrLineno: 4012})}
	for _, fs := range []libpf.Frames{nil, kernelOnly} {
		if err := r.ReportTraceEvent(&libpf.Trace{Frames: fs}, &samples.TraceEventMeta{PID: libpf.PID(pid), ContextValues: []uint64{24<<57 | 1000},
			ProfileType: &samples.TypeMetadata{SampleTypes: []samples.SampleType{{Type: "lock_wait"}}}}); err != nil {
			t.Fatal(err)
		}
	}
	if n, ns := w.idleN.Load(), w.idleNs.Load(); n != 17 || ns != 11000 {
		t.Errorf("idle: %d waits, %d ns", n, ns)
	}
	ss := w.agg.flush(time.Unix(0, 0), 10*time.Second)
	if len(ss) != 1 || ss[0].labels["op"] != "futex" {
		t.Fatalf("series: %d %+v", len(ss), ss)
	}
	if fn := ss[0].prof.Sample[0].Location[0].Line[0].Function.Name; fn != fnOf(notUnwound[0]) || ss[0].labels["comm"] == "" {
		t.Errorf("frame %q, comm %q", fn, ss[0].labels["comm"])
	}
	var v, n int64
	for _, s := range ss[0].prof.Sample {
		v, n = v+s.Value[0], n+s.Value[1]
	}
	if v != 400 || n != 3 {
		t.Errorf("futex: %d ns, %d waits", v, n)
	}
}

// A picked wait whose stack never comes is counted lost once its window has had a whole window to settle, with its own
// time: a stack of the next window does not pay for it.
func TestSettleKeepsLostTime(t *testing.T) {
	pid := uint32(os.Getpid())
	w := &waitProbe{agg: newAgg("prioby_fsync", "fsync_wait", "nanoseconds"), recv: map[fastKey]fastVal{}}
	stack := func(win uint32, ns uint64) bool { return w.received(pid, uint64(win)<<55|24<<57|ns) }
	w.win = 1
	stack(0, 20e6) // window 0: 2 picked (5 s and 20 ms), the stack of the first is lost
	walked := map[fastKey]fastVal{walkedKey(pid, 0, 0): {2, 5020e6}, walkedKey(pid, 0, 1): {1, 30e6}}
	stack(1, 30e6)
	w.settle(walked, []uint32{0})
	if got := sums(w.agg.flush(time.Unix(0, 0), time.Second)); w.tracesLost.Load() != 1 || got[fnOf(notUnwound[0])] != [2]int64{5e9, 1} {
		t.Fatalf("window 0: lost %d, given back %v", w.tracesLost.Load(), got)
	}
	if len(w.recv) != 1 {
		t.Fatalf("window 1 is not settled yet: %v", w.recv)
	}
	save := []frame{marker("save")} // known to wait about as long: it gets what is lost
	k := procs.key(pid)
	k.Len = lenOf(4e9)
	w.agg.addW(k, save, 4e9, 0, 1)
	w.agg.flush(time.Unix(0, 0), time.Second)
	w.settle(map[fastKey]fastVal{walkedKey(pid, 0, 0): {1, 5e9}}, []uint32{0})
	if got := sums(w.agg.flush(time.Unix(0, 0), time.Second)); got["save"] != [2]int64{5e9, 1} || len(got) != 1 {
		t.Fatalf("with a known stack: %v", got)
	}
	w.win = 3
	if stack(1, 30e6) { // settled by now: its time is counted
		t.Fatal("a stack two windows late counted again")
	}
	if !stack(2, 1e6) || !stack(3, 1e6) {
		t.Fatal("a stack of this window or the last one refused")
	}
}

func TestMapSizes(t *testing.T) {
	for _, c := range []struct {
		n    uint32
		cpus int
		want uint32
	}{{16384, 16, 16384}, {16384, 192, 49152}, {65536, 192, 65536}, {16384, 4096, 1 << 18}, {4096, 6, 4096}, {4096, 64, 16384}} {
		if got := inflightEntries(c.n, c.cpus); got != c.want {
			t.Errorf("inflightEntries(%d, %d) = %d, want %d", c.n, c.cpus, got, c.want)
		}
	}
	for _, c := range []struct {
		cpus         int
		rounds, ring uint32
	}{{1, 8192, 2 << 20}, {6, 49152, 2 << 20}, {8, 65536, 4 << 20}, {64, 65536, 4 << 20}, {512, 131072, 4 << 20}} {
		if r, b := roundsEntries(65536, c.cpus), ringBytes(4<<20, c.cpus); r != c.rounds || b != c.ring {
			t.Errorf("%d CPUs: %d connections and rings of %d bytes, want %d and %d", c.cpus, r, b, c.rounds, c.ring)
		}
	}
	for cpus, want := range map[int]uint32{1: 16384, 16: 16384, 64: 16384, 128: 32768, 256: 16384, 4096: 4096} {
		if got := sumEntries(16384, cpus); got != want {
			t.Errorf("sumEntries(16384, %d) = %d, want %d", cpus, got, want)
		}
	}
	for _, c := range []struct {
		n, size uint32
		cpus    int
		want    uint32
	}{{16384, 16, 16, 16384}, {16384, 16, 64, 4096}, {16384, 16, 192, 4096}, {16384, 8, 32, 16384}, {16384, 12, 16, 16384}} {
		if got := perCPUEntries(c.n, c.size, c.cpus); got != c.want {
			t.Errorf("perCPUEntries(%d, %d, %d) = %d, want %d", c.n, c.size, c.cpus, got, c.want)
		}
	}
}

func TestInfraExe(t *testing.T) {
	for p, want := range map[string]bool{"/usr/bin/containerd-shim-runc-v2": true, "/usr/bin/containerd": true, "/usr/bin/dockerd (deleted)": true,
		"/usr/local/bin/kubelet": true, "/app/server": false, "/usr/bin/containerd-ish-app": false, "/bin/parca": false} {
		if infraExe(p) != want {
			t.Errorf("infraExe(%q) = %v", p, !want)
		}
	}
}

func TestCgroupMemoryMax(t *testing.T) {
	tree := func(files map[string]string) string {
		root := t.TempDir()
		for f, text := range files {
			_ = os.MkdirAll(filepath.Dir(root+f), 0o755)
			_ = writeFile(root+f, text)
		}
		return root
	}
	pod := map[string]string{"/cgroup.procs": "1\n", "/system.slice/a/cgroup.procs": "70\n", "/kubepods/pod1/memory.max": "1073741824\n",
		"/kubepods/pod1/c1/cgroup.procs": "7\n8\n", "/kubepods/pod1/c1/memory.max": "536870912\n"}
	v1 := map[string]string{"/memory/docker/c1/cgroup.procs": "7\n", "/memory/docker/c1/memory.limit_in_bytes": "268435456\n", "/memory/memory.limit_in_bytes": "9223372036854771712\n",
		"/cpu/docker/c1/cgroup.procs": "7\n"}
	for _, c := range []struct {
		name  string
		files map[string]string
		own   string
		want  int64
	}{
		{"the host's cgroups", pod, "0::/kubepods/pod1/c1\n", 512 << 20},
		{"the host's cgroups seen from a pod", pod, "0::/\n", 512 << 20},
		{"a limit on the pod alone", map[string]string{"/pod1/memory.max": "1073741824", "/pod1/c1/cgroup.procs": "7", "/pod1/c1/memory.max": "max"}, "0::/\n", 1 << 30},
		{"the container's own", map[string]string{"/cgroup.procs": "7", "/memory.max": "1073741824"}, "0::/\n", 1 << 30},
		{"no limit", map[string]string{"/cgroup.procs": "7", "/memory.max": "max\n"}, "0::/\n", 0},
		{"cgroup v1", v1, "9:cpu:/docker/c1\n5:memory:/docker/c1\n0::/system.slice/docker.service\n", 256 << 20},
		{"cgroup v1 without a limit", map[string]string{"/memory/cgroup.procs": "7", "/memory/memory.limit_in_bytes": "9223372036854771712\n"}, "5:memory:/\n", 0},
		{"nothing to read", nil, "", 0},
	} {
		if n := cgroupMemoryMax(tree(c.files), c.own, 7); n != c.want {
			t.Errorf("%s: %d, want %d", c.name, n, c.want)
		}
	}
}
