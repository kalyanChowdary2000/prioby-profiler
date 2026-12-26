package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/cilium/ebpf/features"
	"github.com/cilium/ebpf/link"

	"go.opentelemetry.io/ebpf-profiler/interpreter"
	"go.opentelemetry.io/ebpf-profiler/libpf"
	"go.opentelemetry.io/ebpf-profiler/remotememory"
)

//go:generate go tool bpf2go -target amd64,arm64 -cc clang touch bpf/touch.bpf.c -- -Ibpf -O2 -g

// outOfReach: the unwinder could not read a JVM's own records of its compiled code (ERR_HOTSPOT_NO_CODEBLOB and
// ERR_HOTSPOT_INVALID_CODEBLOB), or where a thread of Python or Perl has its state (ERR_PYTHON_READ_THREAD_STATE_ADDR,
// ERR_PYTHON_BAD_AUTO_TLS_KEY_ADDR, ERR_PERL_READ_STATE_ADDR). Without them every stack of the app ends where its own code begins.
func outOfReach(f *libpf.Frame) bool {
	return f.Type.IsError() && slices.Contains([]libpf.AddressOrLineno{1000, 1003, 2004, 2007, 10000}, f.AddressOrLineno)
}

// toucher brings such pages back within the unwinder's reach (bpf/touch.bpf.c).
type toucher struct {
	want  chan uint32          // processes
	tries map[uint32]*touchTry // the last one, by process
	objs  *touchObjects        // nil: not loaded yet
	err   error                // why it cannot be: before kernel 6.6
}

type touchTry struct {
	at   time.Time
	wait time.Duration // until the next one
	vain bool          // the unwinder still failed after it
}

func newToucher() toucher {
	return toucher{want: make(chan uint32, 64), tries: map[uint32]*touchTry{}}
}

// ask is for the trace loop, which must not wait. Without newToucher it does nothing.
func (t *toucher) ask(pid uint32) {
	select {
	case t.want <- pid:
	default:
	}
}

const touchEvery, touchSeldom = 2 * time.Second, 2 * time.Minute

// due tells whether pid, which failed at now, gets its pages read: not within two seconds, and more and more seldom while that
// does not help.
func (t *toucher) due(pid uint32, now time.Time) bool {
	y := t.tries[pid]
	if y == nil {
		if len(t.tries) > 1000 { // most of them are gone
			clear(t.tries)
		}
		t.tries[pid] = &touchTry{at: now, wait: touchEvery}
		return true
	}
	since := now.Sub(y.at)
	if since < y.wait {
		y.vain = y.vain || since > touchEvery/4 && since < touchEvery // later than a stack that was still on its way
		return false
	}
	if y.vain {
		y.wait = min(2*y.wait, touchSeldom)
	} else {
		y.wait = touchEvery
	}
	y.at, y.vain = now, false
	return true
}

// run reads the pages of the processes asked for, one after the other. runtimes: the tracer's record of a process.
func (t *toucher) run(ctx context.Context, runtimes func(libpf.PID) []interpreter.Instance) {
	for {
		select {
		case <-ctx.Done():
			return
		case pid := <-t.want:
			if !t.due(pid, time.Now()) {
				continue
			}
			for _, r := range runtimes(libpf.PID(pid)) {
				v := &touchPages{}
				if s, ok := r.(interface{ ThreadSlot() (int32, uint32) }); ok {
					v.Slots, v.Key = s.ThreadSlot()
				}
				if p, ok := r.(interface{ ProfilerPages() []libpf.Address }); ok {
					t.touch(pid, p.ProfilerPages(), v)
				}
			}
			t.tries[pid].at = time.Now()
			for len(t.want) > 0 { // asked for before
				<-t.want
			}
		}
	}
}

func (t *toucher) touch(pid uint32, pages []libpf.Address, v *touchPages) {
	if len(pages) == 0 {
		return
	}
	for i, p := range pages[:min(len(pages), len(v.At))] {
		v.At[i], v.N = uint64(p), uint32(i+1)
	}
	rm := remotememory.NewProcessVirtualMemory(libpf.PID(pid))
	for _, p := range pages { // enough for a page that was dropped
		rm.Uint8(p)
	}
	if t.objs == nil && t.err == nil {
		t.objs = &touchObjects{}
		if t.err = features.HaveBPFLinkUprobeMulti(); t.err == nil {
			t.err = loadTouchObjects(t.objs, nil)
		}
		if t.err != nil {
			t.objs = nil
			logf("some stacks of %s (pid %d) end without functions, which only kernel 6.6 or newer lets Prioby repair: %v", procs.key(pid).Comm, pid, t.err)
		}
	}
	if t.objs != nil {
		if err := touchInside(t.objs, pid, v); err != nil && !procGone(pid) {
			logf("some stacks of %s (pid %d) end without functions, and the repair failed: %v", procs.key(pid).Comm, pid, err)
		}
	}
}

// busyFuncs are functions of the C library that every JVM calls several times a second, and Python around each wait.
var busyFuncs = []string{"pthread_cond_timedwait", "pthread_mutex_lock"}

// touchInside has pid read pages itself, the next time that it calls one of busyFuncs.
func touchInside(o *touchObjects, pid uint32, v *touchPages) error {
	if err := o.Pages.Put(uint32(0), v); err != nil {
		return err
	}
	errs := errors.New("no C library to wait in")
	attached := false
	ids := append([]uint32{pid}, busyThread(pid)...)
	for _, lib := range cLibraries(pid) {
		for _, id := range ids {
			l, err := probeBusy(o, id, lib)
			if err != nil {
				errs = errors.Join(errs, err)
				continue
			}
			defer l.Close()
			attached = true
		}
	}
	if !attached {
		return errs
	}
	for range 100 {
		time.Sleep(10 * time.Millisecond)
		if err := o.Pages.Lookup(uint32(0), v); err != nil || v.Next >= v.N && (v.Slots == 0 || v.Main != 0) {
			return err
		}
	}
	return nil // it is not running: the next stack asks again
}

// busyThread is the thread with which every JVM calls one of busyFuncs at least once a second. Kernels 6.6 to 6.9 without a later update
// run a probe on a process only in the thread that has the number asked for, and the process's own does nothing in a JVM; the
// others refuse a thread's number.
func busyThread(pid uint32) (tid []uint32) {
	comms, _ := filepath.Glob(fmt.Sprintf("/proc/%d/task/*/comm", pid))
	for _, f := range comms {
		if b, _ := os.ReadFile(f); strings.HasPrefix(string(b), "VM Peri") { // VM Periodic Tas, since Java 27 VM Peri..Thread
			if n, err := strconv.ParseUint(filepath.Base(filepath.Dir(f)), 10, 32); err == nil {
				tid = append(tid, uint32(n))
			}
		}
	}
	return tid
}

func probeBusy(o *touchObjects, pid uint32, lib string) (link.Link, error) {
	f, err := os.Open(lib)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	fns, err := findFuncs(fdPath(f), []string{".dynsym"}, func(sym string) int { return slices.Index(busyFuncs, sym) })
	if err != nil {
		return nil, err
	}
	at := &link.UprobeMultiOptions{PID: pid}
	for _, fn := range fns {
		at.Addresses = append(at.Addresses, fn.off)
	}
	ex, err := link.OpenExecutable(fdPath(f))
	if err != nil {
		return nil, err
	}
	return ex.UprobeMulti(nil, o.Touch, at)
}

// cLibraries returns the C library's files that pid has mapped (before glibc 2.34 two: the threads' functions had their own).
func cLibraries(pid uint32) (files []string) {
	dir := "/proc/" + strconv.Itoa(int(pid))
	maps, _ := os.ReadFile(dir + "/maps")
	for l := range strings.Lines(string(maps)) {
		f := strings.Fields(l)
		if len(f) < 6 || !strings.Contains(f[1], "x") {
			continue
		}
		name := filepath.Base(f[5])
		for _, p := range []string{"libc.so", "libc-", "libpthread", "ld-musl-"} {
			if strings.HasPrefix(name, p) {
				files = append(files, dir+"/map_files/"+f[0])
				break
			}
		}
		if len(files) == 3 { // a container can call any file so
			break
		}
	}
	return files
}
