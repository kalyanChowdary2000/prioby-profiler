package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"maps"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
	"unsafe"

	"github.com/cilium/ebpf"
	"github.com/cilium/ebpf/asm"
	"github.com/cilium/ebpf/features"
	"github.com/cilium/ebpf/ringbuf"
	"github.com/cilium/ebpf/rlimit"

	"go.opentelemetry.io/ebpf-profiler/libpf"
	"go.opentelemetry.io/ebpf-profiler/tracer"
)

// Tests on the running kernel: the probes with the real tracer, and an app (this test binary, started again) that
// counts and times what it does itself. They need root and are skipped without it, as in the image build; CI runs them
// with scripts/bpf-smoke.sh kernel. Not next to a running collector: both would unwind every process.

// apps: what the test binary does when it is started as the app under test (startApp). Each prints "ready" once it is
// set up, works after the first line on stdin, prints one line and ends with stdin.
var apps = map[string]func(args []string, begin func()) string{}

func TestMain(m *testing.M) {
	name := os.Getenv("PRIOBY_TEST_APP")
	if name == "" {
		os.Exit(m.Run())
	}
	_ = os.WriteFile("/proc/self/comm", []byte(appName(os.Getpid())), 0) // its series' name: they have no PID
	in := bufio.NewReader(os.Stdin)
	fmt.Println(apps[name](os.Args[1:], func() {
		fmt.Println("ready")
		_, _ = in.ReadString('\n')
	}))
	_, _ = io.Copy(io.Discard, in)
}

func appName(pid int) string { return fmt.Sprint("app-", pid) }

type testApp struct {
	pid int
	in  io.WriteCloser
	out *bufio.Reader
}

// startApp starts an app of apps and returns once it is ready.
func startApp(t *testing.T, name string, args ...string) *testApp {
	t.Helper()
	return startFile(t, "/proc/self/exe", name, args...)
}

// startFile: from a copy of the test binary.
func startFile(t *testing.T, file, name string, args ...string) *testApp {
	t.Helper()
	cmd := exec.Command(file, args...)
	cmd.Env = append(os.Environ(), "PRIOBY_TEST_APP="+name)
	cmd.Stderr = os.Stderr
	in, _ := cmd.StdinPipe()
	out, _ := cmd.StdoutPipe()
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	a := &testApp{pid: cmd.Process.Pid, in: in, out: bufio.NewReader(out)}
	t.Cleanup(func() { _ = cmd.Process.Kill(); _ = cmd.Wait() }) // after a failed test the app may still wait for work
	if l, err := a.out.ReadString('\n'); err != nil || l != "ready\n" {
		t.Fatalf("app %s: %q %v", name, l, err)
	}
	return a
}

// run lets the app work and returns its line; the stacks it left had time to arrive.
func (a *testApp) run(t *testing.T) string {
	t.Helper()
	fmt.Fprintln(a.in)
	l, err := a.out.ReadString('\n')
	if err != nil {
		t.Fatal(err)
	}
	time.Sleep(time.Second)
	return strings.TrimSpace(l)
}

// needBPF skips the test where eBPF maps cannot be made (no root, the image build).
func needBPF(t *testing.T) {
	t.Helper()
	_ = rlimit.RemoveMemlock()
	m, err := ebpf.NewMap(&ebpf.MapSpec{Type: ebpf.Hash, KeySize: 4, ValueSize: 4, MaxEntries: 1})
	if err != nil {
		t.Skipf("needs root on Linux: %v", err)
	}
	m.Close()
}

// startTracer runs the profiler's tracer as run() does, with r as the reporter.
func startTracer(t *testing.T, r *traceReporter) *tracer.Tracer {
	t.Helper()
	return startTracerAt(t, r, cpuHz)
}

func startTracerAt(t *testing.T, r *traceReporter, hz int) *tracer.Tracer {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	trc, err := newTracer(ctx, r, hz)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(trc.Close)
	if err := trc.AttachSchedMonitor(); err != nil {
		t.Fatal(err)
	}
	ch := make(chan *libpf.EbpfTrace, 1024)
	if err := trc.StartMapMonitors(ctx, ch); err != nil {
		t.Fatal(err)
	}
	go func() {
		for {
			select {
			case tr := <-ch:
				if tr != nil {
					trc.HandleTrace(tr)
				}
			case <-ctx.Done():
				return
			}
		}
	}()
	return trc
}

// known waits until the profiler has read the app: it sends no stack of a process before.
func known(t *testing.T, trc *tracer.Tracer, a *testApp) {
	t.Helper()
	trc.ForceProcessPID(libpf.PID(a.pid))
	for end := time.Now().Add(20 * time.Second); len(trc.GetInterpretersForPID(libpf.PID(a.pid))) == 0; time.Sleep(10 * ms) {
		if time.Now().After(end) {
			t.Fatal("the profiler does not read the app")
		}
	}
}

func enable(t *testing.T, trc *tracer.Tracer, p *extProbe) {
	t.Helper()
	if err := trc.Enable(context.Background(), p); err != nil {
		_ = p.Unload()
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = p.Unload() })
}

// ofPID sums what the profiles of one process hold: time and count per label value (label op, lock or route, "" without one),
// and the time under stacks that contain fn.
func ofPID(ss []series, pid int, fn string) (per map[string][2]int64, inFn int64) {
	per = map[string][2]int64{}
	for _, s := range ss {
		if s.labels["comm"] != appName(pid) {
			continue
		}
		op := s.labels["op"] + s.labels["lock"] + s.labels["route"]
		for _, x := range s.prof.Sample {
			per[op] = [2]int64{per[op][0] + x.Value[0], per[op][1] + x.Value[len(x.Value)-1]} // prioby_calls has one value
			for _, l := range x.Location {
				if len(l.Line) > 0 && strings.HasSuffix(l.Line[0].Function.Name, "."+fn) {
					inFn += x.Value[0]
					break
				}
			}
		}
	}
	return per, inFn
}

// A ring with a record that cannot be is not read on, and the collector hears of it: it would measure nothing more.
func TestKernelBrokenRing(t *testing.T) {
	needBPF(t)
	m, err := ebpf.NewMap(&ebpf.MapSpec{Type: ebpf.RingBuf, MaxEntries: 1 << 16})
	if err != nil {
		t.Fatal(err)
	}
	defer m.Close()
	rd, err := ringbuf.NewReader(m)
	if err != nil {
		t.Fatal(err)
	}
	defer rd.Close()
	place, err := syscall.Mmap(m.FD(), 0, os.Getpagesize(), syscall.PROT_READ|syscall.PROT_WRITE, syscall.MAP_SHARED)
	if err != nil {
		t.Fatal(err)
	}
	defer syscall.Munmap(place)
	binary.NativeEndian.PutUint64(place, ^uint64(3)) // the reader stands 4 bytes before the writer: no record is that short
	go readRing(rd, "test", func([]byte) {})
	select {
	case err := <-ringBroken:
		if !errors.Is(err, io.ErrUnexpectedEOF) {
			t.Error(err)
		}
	case <-time.After(5 * time.Second):
		t.Error("not told")
	}
}

// A map read while the kernel evicts and adds entries still gives every entry that stays, once. (cilium's Iterate goes
// from key to key: when the one it stands on is gone it starts again, and gives up after as many steps as the map holds.)
func TestKernelReadMap(t *testing.T) {
	needBPF(t)
	cpus := ebpf.MustPossibleCPU()
	for _, typ := range []ebpf.MapType{ebpf.LRUHash, ebpf.LRUCPUHash} {
		m, err := ebpf.NewMap(&ebpf.MapSpec{Type: typ, KeySize: 8, ValueSize: 8, MaxEntries: 4096})
		if err != nil {
			t.Fatal(err)
		}
		defer m.Close()
		put := func(k uint64) {
			var v any = k
			if typ == ebpf.LRUCPUHash {
				per := make([]uint64, cpus)
				per[0], per[cpus-1] = k-k/2, k/2
				if cpus == 1 {
					per[0] = k
				}
				v = per
			}
			if err := m.Put(k, v); err != nil {
				t.Fatal(err)
			}
		}
		const n = 2000
		for k := uint64(1); k <= n; k++ {
			put(k)
		}
		next, seen := uint64(n+1), map[uint64]int{}
		err = readMap(m, func(k uint64, per []uint64) {
			seen[k]++
			var sum uint64
			for _, v := range per {
				sum += v
			}
			if sum != k {
				t.Fatalf("%v: entry %d reads %v", typ, k, per)
			}
			if k%2 == 0 { // the kernel evicts it and another process gets an entry
				_ = m.Delete(k)
				put(next)
				next++
			}
		})
		if err != nil {
			t.Fatal(err)
		}
		for k := uint64(1); k <= n; k += 2 {
			if seen[k] != 1 {
				t.Fatalf("%v: entry %d, there all the time, read %d times (%d entries read)", typ, k, seen[k], len(seen))
			}
		}
	}
}

func init() {
	apps["fsync"] = func(args []string, begin func()) string {
		f, err := os.Create(args[0])
		if err != nil {
			return err.Error()
		}
		g, err := os.Create(args[0] + ".runc")
		if err != nil {
			return err.Error()
		}
		begin()
		asRunc(func() { appSync(g) }) // the test counts too many if these are in
		n, took := appSync(f)
		return fmt.Sprint(n, " ", took.Nanoseconds())
	}
	apps["fileio"] = func(args []string, begin func()) string {
		f, err := os.Create(args[0])
		if err != nil {
			return err.Error()
		}
		begin()
		return fmt.Sprint(appFiles(f))
	}
	apps["sleeps"] = func(_ []string, begin func()) string {
		runtime.LockOSThread()
		begin()
		return fmt.Sprint(appSleeps().Nanoseconds())
	}
	apps["locks"] = func(_ []string, begin func()) string { return appLocks(begin) }
}

// asRunc runs fn on a thread with the name that runc has before it becomes a container's program, under the same pid.
func asRunc(fn func()) {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	const comm = "/proc/thread-self/comm"
	own, err := os.ReadFile(comm)
	if err != nil || os.WriteFile(comm, []byte("runc:[2:INIT]"), 0) != nil {
		panic("cannot name a thread")
	}
	fn()
	_ = os.WriteFile(comm, bytes.TrimSpace(own), 0) // it may be the first thread, whose name is the process's
}

// appSync makes a file reach the disk in each way there is: fsync, fdatasync, msync and a write to an O_SYNC file.
//
//go:noinline
func appSync(f *os.File) (n int, took time.Duration) {
	fd := int(f.Fd())
	_ = f.Truncate(4096)
	mem, err := syscall.Mmap(fd, 0, 4096, syscall.PROT_READ|syscall.PROT_WRITE, syscall.MAP_SHARED)
	if err != nil {
		return 0, 0
	}
	osync, err := syscall.Open(f.Name()+".sync", syscall.O_CREAT|syscall.O_WRONLY|syscall.O_SYNC, 0o600)
	if err != nil {
		return 0, 0
	}
	const msSync = 4
	for range 20 {
		for _, sync := range []func() error{
			func() error { return syscall.Fsync(fd) },
			func() error { return syscall.Fdatasync(fd) },
			func() error {
				_, _, e := syscall.Syscall(syscall.SYS_MSYNC, uintptr(unsafe.Pointer(&mem[0])), 4096, msSync)
				if e != 0 {
					return e
				}
				return nil
			},
			func() error { _, err := syscall.Write(osync, []byte("x")); return err },
		} {
			mem[n%4096]++
			t := time.Now()
			if sync() != nil {
				return 0, 0
			}
			took += time.Since(t)
			n++
		}
	}
	return n, took
}

// appSleeps is blocked 15 times, for so long that also a busy host unwinds nearly every one, and works in between.
//
//go:noinline
func appSleeps() (slept time.Duration) {
	for range 15 {
		t := time.Now()
		_ = syscall.Nanosleep(&syscall.Timespec{Nsec: 100e6}, nil)
		slept += time.Since(t)
		for t := time.Now(); time.Since(t) < 10*ms; {
		}
	}
	return slept
}

// appFiles reads and writes a file with every call that does.
//
//go:noinline
func appFiles(f *os.File) (reads, writes int) {
	b := make([]byte, 4096)
	v := &syscall.Iovec{Base: &b[0], Len: uint64(len(b))}
	call := func(nr uintptr, buf unsafe.Pointer, n int) {
		if _, _, e := syscall.Syscall6(nr, f.Fd(), uintptr(buf), uintptr(n), 0, 0, 0); e != 0 {
			panic(e)
		}
	}
	for range 25 {
		call(syscall.SYS_WRITE, unsafe.Pointer(&b[0]), len(b))
		call(syscall.SYS_PWRITE64, unsafe.Pointer(&b[0]), len(b))
		call(syscall.SYS_WRITEV, unsafe.Pointer(v), 1)
		call(syscall.SYS_PWRITEV, unsafe.Pointer(v), 1)
		writes += 4
	}
	_, _ = f.Seek(0, 0)
	for range 25 {
		call(syscall.SYS_READ, unsafe.Pointer(&b[0]), len(b))
		call(syscall.SYS_PREAD64, unsafe.Pointer(&b[0]), len(b))
		call(syscall.SYS_READV, unsafe.Pointer(v), 1)
		call(syscall.SYS_PREADV, unsafe.Pointer(v), 1)
		reads += 4
	}
	return reads, writes
}

func futex(p *uint32, op, val int) {
	_, _, _ = syscall.Syscall6(syscall.SYS_FUTEX, uintptr(unsafe.Pointer(p)), uintptr(op), uintptr(val), 0, 0, 0)
}

const lockThreads, lockWaits = 200, 10

// appLocks: 200 threads that each wait on a futex 10 times, all woken together. It returns how long they waited in all.
func appLocks(begin func()) string {
	const wait, wake = 0, 1 // FUTEX_WAIT, FUTEX_WAKE
	var word uint32
	var waited atomic.Int64
	var waiting, done sync.WaitGroup
	gate := make([]chan bool, lockThreads)
	for i := range gate {
		gate[i] = make(chan bool)
		waiting.Add(1)
		go func() {
			runtime.LockOSThread()
			for range gate[i] {
				waiting.Done()
				t := time.Now()
				futex(&word, wait, 0)
				waited.Add(int64(time.Since(t)))
				done.Done()
			}
		}()
	}
	waiting.Add(-lockThreads)
	begin()
	for range lockWaits {
		waiting.Add(lockThreads)
		done.Add(lockThreads)
		for _, g := range gate {
			g <- true
		}
		waiting.Wait()
		time.Sleep(50 * time.Millisecond) // all inside the futex call
		futex(&word, wake, lockThreads)
		done.Wait()
	}
	return fmt.Sprint(waited.Load())
}

// overlayDir is a directory on overlayfs, like a container's own file system.
func overlayDir(t *testing.T) string {
	t.Helper()
	d := t.TempDir()
	own, err := os.MkdirTemp("/var/tmp", "prioby") // in a container: on its own file system, when /tmp is not
	if err == nil {
		t.Cleanup(func() { _ = os.RemoveAll(own) })
	}
	for _, d := range []string{d, own} {
		var st syscall.Statfs_t
		if syscall.Statfs(d, &st) == nil && st.Type == 0x794c7630 {
			return d
		}
	}
	for _, n := range []string{"low", "up", "work", "all"} {
		if err := os.Mkdir(filepath.Join(d, n), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	all := filepath.Join(d, "all")
	if err := syscall.Mount("overlay", all, "overlay", 0, fmt.Sprintf("lowerdir=%s/low,upperdir=%[1]s/up,workdir=%[1]s/work", d)); err != nil {
		t.Skipf("no overlayfs here: %v", err)
	}
	t.Cleanup(func() { _ = syscall.Unmount(all, 0) })
	return all
}

func TestKernelWaits(t *testing.T) {
	needBPF(t)
	r := &traceReporter{fr: newFrameStats(), waits: map[string]*waitProbe{}}
	trc := startTracer(t, r)
	// lost: what the probe says it did not count; more waits than that are only missing if the kernel skipped the probe
	on := func(t *testing.T, w *waitProbe) (lost func() int64) {
		t.Helper()
		r.waits[w.meta.SampleTypes[0].Type] = w
		before := waitsLost.sum()
		skipped = skippedRuns{}
		enable(t, trc, w.extProbe)
		return func() int64 { return int64(waitsLost.sum() - before) }
	}
	// two windows, so what is still missing after the first is settled
	flush := func(w *waitProbe) []series {
		ss := w.flush(time.Now(), time.Second, false)
		return append(ss, w.flush(time.Now(), time.Second, true)...)
	}

	// On a disk's own file system, and on a container's (overlayfs calls the file system below for the same fsync).
	for where, dir := range map[string]func(*testing.T) string{"disk": func(t *testing.T) string { return t.TempDir() }, "overlayfs": overlayDir} {
		t.Run("fsync on "+where, func(t *testing.T) {
			app := startApp(t, "fsync", filepath.Join(dir(t), "f"))
			known(t, trc, app)
			w := fsyncProbe()
			lost := on(t, w)
			if err := w.cfg.Put(uint32(0), uint32(0)); err != nil { // a stack for every flush: on a fast disk 80 of them can go without one
				t.Fatal(err)
			}
			var n, ns int64
			if _, err := fmt.Sscan(app.run(t), &n, &ns); err != nil || n == 0 {
				t.Fatal(n, err)
			}
			per, inFn := ofPID(flush(w), app.pid, "appSync")
			got, skip := per[""], int64(skipped.sum())
			t.Logf("app: %d calls, %d ns; measured %v, %d ns under appSync, %d lost, %d skipped", n, ns, got, inFn, lost(), skip)
			if got[1] > n || got[1] < n-skip || got[0] > ns || got[0] < ns/2 || lost() > skip {
				t.Errorf("the app made %d calls that took %d ns; measured %d calls, %d ns, %d counted lost", n, ns, got[1], got[0], lost())
			}
			if inFn == 0 {
				t.Error("no stack has appSync")
			}
			_ = w.Unload()
		})
	}

	t.Run("fileio", func(t *testing.T) {
		app := startApp(t, "fileio", filepath.Join(t.TempDir(), "f"))
		w := fileioProbe()
		lost := on(t, w)
		var reads, writes int64
		if _, err := fmt.Sscan(app.run(t), &reads, &writes); err != nil {
			t.Fatal(err)
		}
		per, _ := ofPID(flush(w), app.pid, "appFiles")
		r, wr, skip := per["read"][1], per["write"][1], int64(skipped.sum())
		if r > reads || wr > writes || r+wr < reads+writes-skip || lost() > skip {
			t.Errorf("the app made %d reads and %d writes; measured %v, %d lost, %d skipped", reads, writes, per, lost(), skip)
		}
		_ = w.Unload()
	})

	// The first waits of a process, on every CPU at once, are all counted.
	t.Run("fileio at once", func(t *testing.T) {
		for range 10 {
			app := startApp(t, "reads", filepath.Join(t.TempDir(), "f"))
			w := fileioProbe()
			on(t, w)
			n, _ := strconv.ParseInt(app.run(t), 10, 64)
			per, _ := ofPID(flush(w), app.pid, "")
			if got := per["read"][1]; got > n || got < n-int64(skipped.sum()) {
				t.Errorf("the app made %d reads, counted %d (%d skipped)", n, got, skipped.sum())
			}
			_ = w.Unload()
		}
	})

	t.Run("off-CPU", func(t *testing.T) {
		offcpuStream.v = 24 // all of the app's waits are unwound
		for try := 1; ; try++ {
			app := startApp(t, "sleeps")
			known(t, trc, app)
			w, err := offcpuProbe()
			if err != nil {
				t.Fatal(err)
			}
			on(t, w)
			slept, _ := strconv.ParseInt(app.run(t), 10, 64)
			per, inFn := ofPID(flush(w), app.pid, "appSleeps")
			t.Logf("app: slept %d ns; measured %d ns under appSleeps, %v in all, %d stacks lost, %d skipped", slept, inFn, per[""], w.tracesLost.Load(), skipped.sum())
			_ = w.Unload()
			if inFn >= slept*3/4 && inFn <= slept*5/4 {
				break
			}
			if try == 3 { // a busy host loses stacks in the first seconds, before the budget holds; what is lost is shared out
				t.Errorf("the app slept %d ns; measured %d ns under appSleeps", slept, inFn)
				break
			}
		}
	})

	// Every wait is counted, or counted as lost: also with a return probe that has no room for all threads.
	t.Run("lock", func(t *testing.T) {
		if err := features.HaveProgramHelper(ebpf.Kprobe, asm.FnTaskPtRegs); err != nil {
			t.Skip("needs kernel 5.15: ", err)
		}
		for _, room := range []int{retOpts.RetprobeMaxActive, 16} {
			opts := *retOpts
			opts.RetprobeMaxActive = room
			old := retOpts
			retOpts = &opts
			app := startApp(t, "locks")
			known(t, trc, app)
			w, came := lockProbe(), r.traces.Load()
			lost := on(t, w)
			forgetsExec(t, w.goPids)
			// The app is a Go program, whose runtime's idle waits would be left out, with a share of those not unwound: under
			// this name they all count.
			retOpts, w.goPids, w.ops = old, nil, []string{"any"}
			waited, _ := strconv.ParseFloat(app.run(t), 64)
			per, inFn := ofPID(flush(w), app.pid, "appLocks.func1")
			// the last wait of a thread whose return found no room is not known to be lost
			n, l, all, skip := per["any"][1], lost(), int64(lockThreads*lockWaits), int64(skipped.sum())
			walks := int64(r.traces.Load() - came + w.tracesLost.Load())
			t.Logf("room for %d threads: %d of %d waits counted, %d lost, %d skipped; the app waited %.1f s, %.1f s are under appLocks; %d walks, %d stacks lost", room, n, all, l, skip, waited/1e9, float64(inFn)/1e9, walks, w.tracesLost.Load())
			if room > lockThreads && (n < all-skip || l > skip) {
				t.Errorf("room for %d threads: %d of %d waits counted, %d lost, %d skipped", room, n, all, l, skip)
			}
			// the flood is not unwound whole, and what was stands for the rest
			if room > lockThreads && (walks > n/2 || float64(inFn) < 0.7*waited || float64(inFn) > 1.3*waited) {
				t.Errorf("%d of %d waits unwound; the app waited %.1f s, %.1f s are under appLocks", walks, n, waited/1e9, float64(inFn)/1e9)
			}
			if room < lockThreads && (l == 0 || n+l < all-lockThreads) {
				t.Errorf("room for %d threads: %d of %d waits counted, only %d said to be lost", room, n, all, l)
			}
			_ = w.Unload()
		}
	})
}

// forgetsExec: a launcher written in Go turns into the app with an exec. That one is no Go program then, or its lock waits are left out.
func forgetsExec(t *testing.T, goPids *ebpf.Map) {
	t.Helper()
	cmd := exec.Command("sh", "-c", "read x; exec sleep 9")
	in, err := cmd.StdinPipe()
	if err := errors.Join(err, cmd.Start()); err != nil {
		t.Fatal(err)
	}
	defer func() { _, _ = cmd.Process.Kill(), cmd.Wait() }()
	pid := uint32(cmd.Process.Pid)
	if err := goPids.Put(pid, uint8(1)); err != nil {
		t.Fatal(err)
	}
	_, _ = in.Write([]byte("\n"))
	for range 100 {
		if errors.Is(goPids.Lookup(pid, new(uint8)), ebpf.ErrKeyNotExist) {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Error("a program that a Go program started with exec still counts as Go")
}

// Go calls: functions of the test binary stand for the gRPC client's (fakeInvoke, fakeRecv), the rest is the real thing.

const here = "github.com/kalyanChowdary2000/prioby-profiler/collector."

//go:noinline
func fakeInvoke(took time.Duration, inside func()) {
	growStack(64)
	time.Sleep(took)
	if inside != nil {
		inside()
	}
}

//go:noinline
func fakeRecv(took time.Duration, _ any) { time.Sleep(took) }

// growStack uses about n KiB of stack: the runtime moves the goroutine to a larger one.
//
//go:noinline
func growStack(n int) byte {
	var b [1024]byte
	b[n] = 1
	if n > 0 {
		return growStack(n-1) + b[0]
	}
	return b[0]
}

var counted atomic.Int64

//go:noinline
func count0() { counted.Add(1) }

//go:noinline
func count1() { counted.Add(1) }

//go:noinline
func count2() { counted.Add(1) }

//go:noinline
func count3() { counted.Add(1) }

// countBig has more local data than a new goroutine has stack: Go starts it a second time.
//
//go:noinline
func countBig() {
	var b [6000]byte
	for i := range b {
		b[i] = byte(i + int(counted.Load()))
	}
	counted.Add(1 + int64(b[7]-b[7]))
}

var countMe = map[string]func(){here + "count0": count0, here + "count1": count1, here + "count2": count2, here + "count3": count3, here + "countBig": countBig}

const ms = time.Millisecond

func init() {
	apps["gocalls"] = func(_ []string, begin func()) string {
		addr := make(chan string)
		go func() {
			l, _ := net.Listen("tcp", "127.0.0.1:0")
			addr <- l.Addr().String()
			_ = http.Serve(l, http.HandlerFunc(func(http.ResponseWriter, *http.Request) { time.Sleep(20 * ms) }))
		}()
		url := "http://" + <-addr
		var own []any // what each call took, in the order they end
		timed := func(call func(), inside ...*time.Duration) *time.Duration {
			t := time.Now()
			call()
			d := time.Since(t)
			own = append(own, d.Nanoseconds())
			for _, in := range inside {
				own[len(own)-1] = own[len(own)-1].(int64) - in.Nanoseconds()
			}
			return &d
		}
		begin()
		// a call whose interceptor makes two calls, and whose own receive is part of it
		var token, page time.Duration
		timed(func() {
			fakeInvoke(30*ms, func() {
				token = *timed(func() { fakeInvoke(20*ms, nil) })
				page = *timed(func() {
					if r, err := http.Get(url); err == nil {
						r.Body.Close()
					}
				})
				fakeRecv(20*ms, nil)
			})
		}, &token, &page)
		timed(func() { fakeRecv(20*ms, nil) })
		// a call that ends in a panic hides nothing after it
		func() {
			defer func() { _ = recover() }()
			fakeInvoke(20*ms, func() { panic("no answer") })
		}()
		t := time.Now()
		fakeRecv(20*ms, nil)
		own = append(own, time.Since(t).Nanoseconds())
		timed(func() { fakeInvoke(20*ms, nil) })
		return url[strings.LastIndex(url, ":")+1:] + " " + fmt.Sprintln(own...)
	}
	apps["lastcall"] = func(args []string, _ func()) string {
		if len(args) > 0 { // first a launcher, which starts the app in its own place
			_ = os.WriteFile("/proc/self/comm", []byte(args[0]), 0)
			time.Sleep(8 * readAfter)
			execAgain(len(args) > 1, "/proc/self/exe")
		}
		time.Sleep(8 * readAfter)
		fakeInvoke(5*ms, nil)
		os.Exit(0)
		return ""
	}
	apps["version"] = func(_ []string, begin func()) string {
		begin()
		return strconv.Itoa(theVersion())
	}
	// its new version, args[1], writes itself over its file, args[0], and starts that: all in one process
	apps["updates"] = func(args []string, begin func()) string {
		begin()
		theVersion()
		_ = os.Setenv("PRIOBY_TEST_APP", "overwrites")
		execAgain(false, args[1], args[0])
		return ""
	}
	apps["overwrites"] = func(args []string, _ func()) string {
		code, err := os.ReadFile("/proc/self/exe")
		if err == nil {
			err = os.WriteFile(args[0], code, 0o755)
		}
		if err != nil {
			return err.Error()
		}
		_ = os.Setenv("PRIOBY_TEST_APP", "version")
		execAgain(false, args[0])
		return ""
	}
	// also more threads than CPUs
	apps["count"] = func(_ []string, begin func()) string {
		begin()
		for _, f := range countMe {
			atOnce(runtime.NumCPU(), 500, f)
			atOnce(8, 500, f)
		}
		return fmt.Sprint(counted.Load())
	}
	apps["reads"] = func(args []string, begin func()) string {
		_ = os.WriteFile(args[0], []byte("x"), 0o600)
		f, err := os.Open(args[0])
		if err != nil {
			return err.Error()
		}
		begin()
		atOnce(runtime.NumCPU(), 100, func() {
			var b [1]byte
			if n, _ := syscall.Pread(int(f.Fd()), b[:], 0); n == 1 {
				counted.Add(1)
			}
		})
		return fmt.Sprint(counted.Load())
	}
}

// atOnce calls f n times on each of several threads that begin together, so that their first calls meet in a probe.
func atOnce(threads, n int, f func()) {
	var waiting atomic.Int64
	var done sync.WaitGroup
	for range threads {
		done.Add(1)
		go func() {
			defer done.Done()
			runtime.LockOSThread()
			for waiting.Add(1); waiting.Load() < int64(threads); {
				if threads > runtime.NumCPU() {
					runtime.Gosched()
				}
			}
			for range n {
				f()
			}
		}()
	}
	done.Wait()
}

func needUprobeMulti(t *testing.T) {
	t.Helper()
	needBPF(t)
	if err := features.HaveBPFLinkUprobeMulti(); err != nil {
		t.Skipf("needs kernel 6.6: %v", err)
	}
}

// Each call is reported once, under its own stack; the time of a call made inside another is only its own.
func TestKernelGoCalls(t *testing.T) {
	needUprobeMulti(t)
	type call struct {
		k      seriesKey
		inside int // the fakeInvoke calls it was made in
		ns     int64
	}
	var mu sync.Mutex
	var got []call
	g, err := newGrpcProbe([]goProbeFn{{here + "fakeInvoke", kindInvoke, atCall}, {here + "fakeRecv", kindRecv, atCall}, {"net/http.(*Transport).roundTrip", kindHTTP, atCall}},
		func(k seriesKey, fs []frame, dur uint64, _ uint) {
			c := call{k: k, ns: int64(dur)}
			for _, f := range fs[min(1, len(fs)):] {
				if fnOf(f) == here+"fakeInvoke" {
					c.inside++
				}
			}
			mu.Lock()
			got = append(got, c)
			mu.Unlock()
		})
	if err != nil {
		t.Fatal(err)
	}
	defer g.Close()
	app := startApp(t, "gocalls")
	g.scan()
	line := app.run(t)
	want := []struct {
		proto       string
		inside      int
		sleeps, own int64
	}{{"grpc", 1, 20, 0}, {"http", 1, 20, 0}, {"grpc", 0, 50, 0}, {"grpc-stream", 0, 20, 0}, {"grpc-stream", 0, 20, 0}, {"grpc", 0, 20, 0}}
	var port uint16
	if _, err := fmt.Sscan(line, &port, &want[0].own, &want[1].own, &want[2].own, &want[3].own, &want[4].own, &want[5].own); err != nil {
		t.Fatal(line, err)
	}
	mu.Lock()
	defer mu.Unlock()
	got = slices.DeleteFunc(got, func(c call) bool { return c.k.PID != int64(app.pid) })
	if len(got) != len(want) {
		t.Fatalf("the app made %d calls, %d were measured", len(want), len(got))
	}
	for i, w := range want {
		// 15 ms: the app takes a little more off the outer call than the probe does (http.Get around the request); a call counted twice adds 20
		if c := got[i]; c.k.Proto != w.proto || c.inside != w.inside || c.ns < w.sleeps*int64(ms) || c.ns > w.own+int64(15*ms) || (w.proto == "http") != (c.k.DPort == port) {
			t.Errorf("call %d: got %+v, want %+v", i, c, w)
		}
	}
}

// rootsCopy is a copy of the test binary that belongs to root: a file that can have a lease, or here cannot have one (hold.go).
func rootsCopy(t *testing.T, lease bool) string {
	t.Helper()
	code, err := os.ReadFile("/proc/self/exe")
	if err != nil {
		t.Fatal(err)
	}
	file := filepath.Join(t.TempDir(), "app")
	if err := os.WriteFile(file, code, 0o755); err != nil {
		t.Fatal(err)
	}
	var st syscall.Stat_t
	if err := syscall.Stat(file, &st); err != nil {
		t.Fatal(err)
	}
	if !lease {
		leaseless.Store(st.Dev, true)
	}
	t.Cleanup(func() {
		if _, no := leaseless.Load(st.Dev); no == lease {
			t.Errorf("a file on this disk can have a lease: %v, want %v", !no, lease)
		}
		leaseless.Delete(st.Dev)
	})
	return file
}

// A program that ends right after its call is gone when the ring is read. The call counts all the same, and not for the launcher
// that the process was before.
func TestKernelLastCall(t *testing.T) {
	t.Run("lease", func(t *testing.T) { lastCall(t, true) })
	t.Run("one process each", func(t *testing.T) { lastCall(t, false) })
}

// execAgain starts a program in this one's place, from its first thread or from another one.
func execAgain(other bool, file string, args ...string) {
	for ; ; time.Sleep(ms) {
		go func() {
			runtime.LockOSThread()
			if other == (syscall.Gettid() != os.Getpid()) {
				_ = syscall.Exec(file, append([]string{"app"}, args...), os.Environ())
			}
			select {} // keeps the thread: the next one is on another
		}()
	}
}

func lastCall(t *testing.T, lease bool) {
	needUprobeMulti(t)
	file := rootsCopy(t, lease)
	var calls atomic.Int64
	g, err := newGrpcProbe([]goProbeFn{{here + "fakeInvoke", kindInvoke, atCall}}, func(k seriesKey, _ []frame, _ uint64, _ uint) {
		if k.Comm != "launcher" {
			calls.Add(1)
		}
	})
	if err != nil {
		t.Fatal(err)
	}
	defer g.Close()
	stays := strconv.Itoa(startFile(t, file, "gocalls").pid) // and has the file probed
	g.scan()
	// one that ends before it has its probes takes nothing from the next ones
	ends := startFile(t, file, "gocalls")
	pid := strconv.Itoa(ends.pid)
	id := fileID(pid)
	f, err := openExe(pid, id)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	_ = syscall.Kill(ends.pid, syscall.SIGKILL)
	_, _ = syscall.Wait4(ends.pid, nil, 0, nil)
	if err := g.attach(f, id, pid); (err == nil) != lease {
		t.Errorf("probes for a process that has ended: %v", err)
	}
	if err := readStarts(t.Context(), func(pid libpf.PID, first bool) {
		if first {
			g.started(uint32(pid))
		}
	}, func([]string) {}); err != nil {
		t.Fatal(err)
	}
	const n = 10
	for i := range n {
		cmd := exec.Command(file, []string{"launcher", "other"}[:1+i%2]...)
		cmd.Env = append(os.Environ(), "PRIOBY_TEST_APP=lastcall")
		if err := cmd.Run(); err != nil {
			t.Fatal(err)
		}
		time.Sleep(2 * ringPause)
	}
	if calls.Load() != n {
		t.Errorf("%d programs made a call each, %d were measured under their name", n, calls.Load())
	}
	g.scan()
	for id := range g.links {
		if file := fileID(stays); fileOf(id) == fileOf(file) && id != file {
			t.Errorf("a process has ended and still has its probes: %s", id)
		}
	}
}

//go:noinline
func theVersion() int { return one() }

//go:noinline
func one() int { return 1 }

// newVersion: machine code of a theVersion that returns 2.
var newVersion = map[string][]byte{"arm64": {0x40, 0, 0x80, 0xd2, 0xc0, 3, 0x5f, 0xd6}, "amd64": {0xb8, 2, 0, 0, 0, 0xc3}}[runtime.GOARCH]

// version2 is the program in file, with the new version of theVersion.
func version2(t *testing.T, file string) []byte {
	t.Helper()
	e, err := readGoExe(file, []goProbeFn{{here + "theVersion", kindInvoke, atCall}})
	if err != nil {
		t.Fatal(err)
	}
	code, err := os.ReadFile(file)
	if err != nil {
		t.Fatal(err)
	}
	copy(code[e.funcs[0].entry:], newVersion)
	return code
}

// A program is stopped, a new version is written over its file, and it is started again. With a probe of the old version left in
// the file, the kernel runs the old instruction there. A file has a lease against that, or probes for one process each.
func TestKernelNewVersion(t *testing.T) {
	t.Run("lease", func(t *testing.T) { newVersionOf(t, true) })
	t.Run("one process each", func(t *testing.T) { newVersionOf(t, false) })
}

func newVersionOf(t *testing.T, lease bool) {
	needUprobeMulti(t)
	file := rootsCopy(t, lease)
	var calls atomic.Int64
	fns := []goProbeFn{{here + "theVersion", kindInvoke, atCall}}
	g, err := newGrpcProbe(fns, func(seriesKey, []frame, uint64, uint) { calls.Add(1) })
	if err != nil {
		t.Fatal(err)
	}
	defer g.Close()
	c, err := newCallCounter([]string{here + "theVersion"})
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	run := func() string {
		app := startFile(t, file, "version")
		done := make(chan bool)
		go func() {
			runtime.LockOSThread() // never unlocked: the thread that got the lease ends
			g.scan()
			c.scan()
			close(done)
		}()
		<-done
		defer app.in.Close() // it ends
		return app.run(t)
	}
	old, code := run(), version2(t, file)
	st, err := os.Stat(file)
	if err != nil {
		t.Fatal(err)
	}
	for err = syscall.ETXTBSY; errors.Is(err, syscall.ETXTBSY); { // the old one is about to end
		err = os.WriteFile(file, code, 0o755)
	}
	if err := errors.Join(err, os.Chtimes(file, time.Time{}, st.ModTime())); err != nil { // cp -p from a build that gives every file one time
		t.Fatal(err)
	}
	now, counted := run(), int64(0)
	for _, s := range c.flush(time.Now(), time.Second) {
		for _, v := range s.prof.Sample {
			counted += v.Value[0]
		}
	}
	if old != "1" || now != "2" || calls.Load() != 1 || counted != 2 { // Go code has a stack check: the new version is not timed
		t.Errorf("version %s, then %s; %d calls timed, %d counted", old, now, calls.Load(), counted)
	}
}

// A program without a lease has its new version written over its file and started, all in its own process: the probes that this process
// has do not come along.
func TestKernelUpdatesItself(t *testing.T) {
	needUprobeMulti(t)
	file := rootsCopy(t, false)
	if err := os.WriteFile(file+".new", version2(t, file), 0o755); err != nil {
		t.Fatal(err)
	}
	g, err := newGrpcProbe([]goProbeFn{{here + "theVersion", kindInvoke, atCall}}, func(seriesKey, []frame, uint64, uint) {})
	if err != nil {
		t.Fatal(err)
	}
	defer g.Close()
	app := startFile(t, file, "updates", file, file+".new")
	g.scan()
	if g.links[fileID(strconv.Itoa(app.pid))] == nil {
		t.Fatal("not probed")
	}
	if err := readStarts(t.Context(), func(pid libpf.PID, first bool) {
		if first {
			g.started(uint32(pid))
		}
	}, func([]string) {}); err != nil {
		t.Fatal(err)
	}
	if l := app.run(t); l != "ready" {
		t.Fatalf("the new version says %q, want ready", l)
	}
	if v := app.run(t); v != "2" {
		t.Errorf("version %s runs, want 2", v)
	}
}

// Every call is counted: the first ones of a process, which meet in the probe, and those of many threads.
// touch, or rsync, gives a program's file another time while it runs: its calls still count once.
func TestKernelTouched(t *testing.T) {
	t.Run("lease", func(t *testing.T) { touched(t, true) })
	t.Run("one process each", func(t *testing.T) { touched(t, false) })
}

func touched(t *testing.T, lease bool) {
	needUprobeMulti(t)
	file := rootsCopy(t, lease)
	c, err := newCallCounter(slices.Collect(maps.Keys(countMe)))
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	app := startFile(t, file, "count")
	c.scan()
	if err := os.Chtimes(file, time.Time{}, time.Now().Add(-time.Hour)); err != nil {
		t.Fatal(err)
	}
	c.scan()
	n := app.run(t)
	per, _ := ofPID(c.flush(time.Now(), time.Second), app.pid, "")
	if got := fmt.Sprint(per[""][0]); got != n {
		t.Errorf("the app made %s calls, counted %s", n, got)
	}
}

func TestKernelCallCounter(t *testing.T) {
	needUprobeMulti(t)
	c, err := newCallCounter(slices.Collect(maps.Keys(countMe)))
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	for range 10 {
		app := startApp(t, "count")
		c.scan(strconv.Itoa(app.pid)) // as for a program that started a moment ago
		n := app.run(t)
		per, _ := ofPID(c.flush(time.Now(), time.Second), app.pid, "")
		if got := fmt.Sprint(per[""][0]); got != n {
			t.Errorf("the app made %s calls, counted %s", n, got)
		}
	}
}

func init() {
	// A web server that times its answers itself, from its handler's start to its last write. It also takes connections
	// of another protocol, whose bytes it reads one by one.
	apps["server"] = func(args []string, begin func()) string {
		file := filepath.Join(args[2], "body")
		if err := os.WriteFile(file, nil, 0o600); err != nil {
			return err.Error()
		}
		_ = os.Truncate(file, 32<<20)
		var took sync.Map
		var left sync.WaitGroup
		web, err := net.Listen("tcp", args[0])
		if err != nil {
			return err.Error()
		}
		raw, err := net.Listen("tcp", args[1])
		if err != nil {
			return err.Error()
		}
		left.Add(inQuick + inFiles + inStreams)
		handle := func(path string, h http.HandlerFunc) {
			ns := new(atomic.Int64)
			took.Store(path, ns)
			http.HandleFunc(path, func(w http.ResponseWriter, q *http.Request) {
				t := time.Now()
				h(w, q)
				w.(http.Flusher).Flush()
				ns.Add(int64(time.Since(t)))
				left.Done()
			})
		}
		handle("/quick", func(w http.ResponseWriter, _ *http.Request) { time.Sleep(2 * ms); fmt.Fprint(w, "ok") })
		handle("/file", func(w http.ResponseWriter, q *http.Request) { http.ServeFile(w, q, file) }) // sendfile(2)
		handle("/stream", func(w http.ResponseWriter, _ *http.Request) {
			for end := time.Now().Add(400 * ms); time.Now().Before(end); time.Sleep(ms) {
				fmt.Fprint(w, "more")
				w.(http.Flusher).Flush()
			}
		})
		go func() { _ = http.Serve(web, nil) }()
		go func() {
			for {
				c, err := raw.Accept()
				if err != nil {
					return
				}
				b := make([]byte, 1)
				_, _ = c.Read(b)
				c.Close()
			}
		}()
		begin()
		left.Wait()
		ns := func(p string) int64 { v, _ := took.Load(p); return v.(*atomic.Int64).Load() }
		return fmt.Sprint(ns("/quick"), " ", ns("/file"), " ", ns("/stream"))
	}
}

const inQuick, inFiles, inStreams = 100, 3, 40

// Every request is counted once under its own route, and lasts until the last write of its response: also one sent with
// sendfile, and one still written while the collector looks for idle connections. Nothing of an earlier connection is left
// in a socket that is used again.
func TestKernelIn(t *testing.T) {
	needBPF(t)
	r := newTraceReporter(0)
	trc := startTracer(t, r)
	web, raw := "127.0.0.1:18461", "127.0.0.1:18462"
	app := startApp(t, "server", web, raw, t.TempDir())
	known(t, trc, app)
	skipped = skippedRuns{}
	p := newInProbe(r.onReq)
	enable(t, trc, p.extProbe)
	get := func(path string, slow time.Duration) {
		tr := &http.Transport{DisableKeepAlives: path == "/quick"} // the others stay open: ended by sweep
		res, err := (&http.Client{Transport: tr}).Get("http://" + web + path)
		if err != nil {
			t.Error(err)
			return
		}
		defer res.Body.Close()
		for b := make([]byte, 1<<20); ; time.Sleep(slow) {
			if _, err := io.ReadFull(res.Body, b); err != nil {
				return
			}
		}
	}
	go func() {
		for range inQuick { // each after a connection that leaves a capital letter behind
			if c, err := net.Dial("tcp", raw); err == nil {
				_, _ = c.Write([]byte("S"))
				_, _ = c.Read(make([]byte, 1))
				c.Close()
			}
			time.Sleep(10 * ms)
			get("/quick", 0)
		}
		for range inFiles {
			get("/file", 10*ms)
		}
		for range inStreams {
			go get("/stream", 0)
		}
	}()
	stop, swept := make(chan bool), make(chan bool)
	go func() {
		defer close(swept)
		for {
			select {
			case <-stop:
				return
			case <-time.After(ms): // not all the time: the kernel runs no probe on the CPU of a thread that is inside a map read
				p.sweep(false)
			}
		}
	}()
	var took [3]int64
	if _, err := fmt.Sscan(app.run(t), &took[0], &took[1], &took[2]); err != nil {
		t.Fatal(err)
	}
	close(stop)
	<-swept
	time.Sleep(200 * ms) // the ring buffer's reader
	r.inj.settle(time.Now(), true, p.sweep)
	per, inFn := ofPID(r.in.flush(time.Now(), time.Second), app.pid, "(*conn).serve")
	skip := int64(skipped.sum()) // each can cost one request
	t.Logf("app: %v ns; measured %v, %d ns under net/http's server, %d skipped", took, per, inFn, skip)
	if inFn == 0 {
		t.Error("no stack has a name")
	}
	for i, w := range []struct {
		route string
		n     int64
	}{{"GET /quick", inQuick}, {"GET /file", inFiles}, {"GET /stream", inStreams}} {
		got := per[w.route]
		delete(per, w.route)
		if got[1] > w.n || got[1] < w.n-skip || skip == 0 && (got[0] < took[i]*9/10 || got[0] > took[i]*11/10+w.n*int64(2*ms)) {
			t.Errorf("%s: the app answered %d requests in %d ns; measured %v", w.route, w.n, took[i], got)
		}
	}
	if len(per) > 0 && skip == 0 {
		t.Errorf("requests that nobody sent: %v", per)
	}
}

// calls makes n calls on c, one after the other, and returns how long they took.
func calls(c net.Conn, n int) (took time.Duration) {
	b := make([]byte, 100)
	for range n {
		t := time.Now()
		_, _ = c.Write([]byte("GET /a HTTP/1.1\r\n\r\n"))
		if _, err := c.Read(b); err != nil {
			return 0
		}
		took += time.Since(t)
	}
	return took
}

func init() {
	// A client and its server in one process, each scenario on a connection of its own. It prints its calls and their time.
	apps["client"] = func(args []string, begin func()) string {
		n, took, late := 0, time.Duration(0), 0
		dial := func(network, addr string, serve func(net.Conn)) net.Conn {
			l, err := net.Listen(network, addr)
			if err != nil {
				panic(err)
			}
			go func() {
				if c, err := l.Accept(); err == nil {
					serve(c)
				}
			}()
			t := time.Now()
			c, err := net.Dial(network, l.Addr().String())
			if err != nil {
				panic(err)
			}
			if network == "tcp" { // a call too
				n, took = 1, time.Since(t)
			}
			return c
		}
		answer := func(c net.Conn) { // each request after 20 ms: long next to what a busy machine adds
			for b := make([]byte, 1<<16); ; {
				if _, err := c.Read(b); err != nil {
					return
				}
				time.Sleep(20 * ms)
				_, _ = c.Write([]byte("HTTP/1.1 200 OK\r\n\r\n"))
			}
		}
		const get = "*2\r\n$3\r\nGET\r\n$7\r\nuser:17\r\n"
		redis := func(c net.Conn) { // each command 40 ms after it came, however many wait
			due := make(chan time.Time, 1000)
			go func() {
				for t := range due {
					time.Sleep(time.Until(t))
					_, _ = c.Write([]byte("+OK\r\n"))
				}
			}()
			for b := make([]byte, 1<<16); ; {
				n, err := c.Read(b)
				if err != nil {
					close(due)
					return
				}
				for range n / len(get) {
					due <- time.Now().Add(40 * ms)
				}
			}
		}
		switch args[0] {
		case "unix":
			c := dial("unix", args[1], answer)
			begin()
			n, took = 100, calls(c, 100)
			c.Close()
		case "shared": // a command every 4 ms
			c := dial("tcp", "127.0.0.1:0", redis)
			begin()
			go func() {
				for range 200 {
					_, _ = c.Write([]byte(get))
					time.Sleep(4 * ms)
				}
			}()
			_, _ = io.ReadFull(c, make([]byte, 200*5))
			c.Close()
		case "upload": // whose parts come late, then two calls on the same connection
			c := dial("tcp", "127.0.0.1:0", func(c net.Conn) {
				_, _ = io.ReadFull(c, make([]byte, 100+3*65536))
				answer(c)
			})
			begin()
			t := time.Now()
			for i, size := range []int{100, 65536, 65536, 65536 + 1} { // with the byte after the body, answer reads something
				time.Sleep(time.Duration(min(i, 1)) * 1200 * ms)
				_, _ = c.Write(make([]byte, size))
			}
			_, _ = c.Read(make([]byte, 100))
			n, took = n+1, took+time.Since(t)
			took += calls(c, 2)
			n += 2
			c.Close()
		case "pipeline":
			c := dial("tcp", "127.0.0.1:0", redis)
			begin()
			for range 50 {
				t := time.Now()
				last, gap := t, time.Duration(0)
				for range 5 {
					_, _ = c.Write([]byte(get))
					now := time.Now()
					last, gap = now, max(gap, now.Sub(last))
				}
				_, _ = io.ReadFull(c, make([]byte, 5*5))
				n, took = n+1, took+time.Since(t)
				if gap >= ms { // a busy machine held this app up between two sends: they look like commands of their own then
					late++
				}
			}
			c.Close()
		}
		return fmt.Sprint(n, " ", took.Nanoseconds(), " ", late)
	}
}

// What an app counts and times itself is what the network probe says, also after the collector's own garbage collection.
func TestKernelNet(t *testing.T) {
	needBPF(t)
	r := newTraceReporter(0)
	trc := startTracer(t, r)
	unixRounds = true
	defer func() { unixRounds = false }()
	p := newNetProbe("http://192.0.2.1:7070", r.onDur, func(what string, err error) { t.Error(what, err) })
	enable(t, trc, p.extProbe)
	for range 3 { // a link that nothing refers to is closed
		runtime.GC()
		time.Sleep(50 * ms)
	}
	for _, c := range []struct{ name, untimed string }{{"unix", ""}, {"pipeline", ""}, {"upload", ""}, {"shared", "overlap"}} {
		t.Run(c.name, func(t *testing.T) {
			app := startApp(t, "client", c.name, filepath.Join(t.TempDir(), "s"))
			var n, ns, late int64 // late: calls that may be joined to the next one
			if _, err := fmt.Sscan(app.run(t), &n, &ns, &late); err != nil || ns == 0 {
				t.Fatal(n, err)
			}
			for _, e := range r.j.settle(time.Now(), true, p.sweep) { // no stack came for it
				r.unwoundNot(e)
			}
			per, _ := ofPID(r.net.flush(time.Now(), time.Second), app.pid, "")
			got := per[""]
			why := ""
			for _, u := range p.untimed() {
				if u.PID == int64(app.pid) {
					why += u.Why
				}
			}
			t.Logf("app: %d calls, %d ns; measured %v %s", n, ns, got, why)
			if why != c.untimed {
				t.Errorf("listed as not timed: %q, want %q", why, c.untimed)
			}
			if got[1] > n || got[1] < n-late || got[0] > ns || c.untimed == "" && got[0] < ns*9/10 {
				t.Errorf("the app made %d calls that took %d ns; measured %d calls, %d ns", n, ns, got[1], got[0])
			}
		})
	}
}
