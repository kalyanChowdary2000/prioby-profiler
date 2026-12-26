package main

import (
	"encoding/binary"
	"fmt"
	"os"
	"regexp"
	"runtime"
	"strconv"
	"syscall"
	"testing"
	"time"
	"unsafe"

	"github.com/cilium/ebpf/link"

	"go.opentelemetry.io/ebpf-profiler/libpf"
)

// The numbers in outOfReach are the profiler's own: an update of it may give them to other errors.
func TestOutOfReach(t *testing.T) {
	codes, err := os.ReadFile("../third_party/opentelemetry-ebpf-profiler/support/ebpf/errors.h")
	if err != nil {
		t.Fatal(err)
	}
	found := 0
	for _, m := range regexp.MustCompile(`(ERR_\w+) = (\d+)`).FindAllStringSubmatch(string(codes), -1) {
		n, _ := strconv.Atoi(m[2])
		if !outOfReach(&libpf.Frame{Type: libpf.NativeFrame.Error(), AddressOrLineno: libpf.AddressOrLineno(n)}) {
			continue
		}
		found++
		switch m[1] {
		case "ERR_HOTSPOT_NO_CODEBLOB", "ERR_HOTSPOT_INVALID_CODEBLOB", "ERR_PYTHON_READ_THREAD_STATE_ADDR", "ERR_PYTHON_BAD_AUTO_TLS_KEY_ADDR", "ERR_PERL_READ_STATE_ADDR":
		default:
			t.Errorf("%s is not about memory out of reach", m[1])
		}
	}
	if found != 5 {
		t.Errorf("%d of 5 errors", found)
	}
}

// A process that fails gets its pages read once; while that helps, again after the next failure, else more and more seldom.
func TestTouchDue(t *testing.T) {
	now := time.Unix(1000, 0)
	x := newToucher()
	step := func(after time.Duration, want bool) {
		t.Helper()
		now = now.Add(after)
		if got := x.due(7, now); got != want {
			t.Errorf("%v after the last failure: %v", after, got)
		}
	}
	step(0, true)
	step(100*time.Millisecond, false) // was on its way
	step(3*time.Second, true)         // it had helped
	step(time.Second, false)          // it had not
	step(time.Second, true)           // the next wait is 4 s
	step(time.Second, false)
	step(2*time.Second, false)
	step(time.Second, true) // 8 s
	step(6*time.Second, false)
	step(3*time.Second, true) // no failure right after the last one: 2 s
	step(2*time.Second, true)
	for range 20 {
		step(time.Second, false)
		now = now.Add(touchSeldom)
		step(0, true)
	}
	if !x.due(8, now) {
		t.Error("another process has to wait")
	}
}

//go:noinline
func count4() { counted.Add(1) }

var slotsAt uintptr

// touch: maps two pages of a file without reading them, says where, and later calls count4. The second one has the thread's slots, as
// in musl: it also says how far from the thread's own pointer their address is.
func init() {
	apps["touch"] = func(_ []string, begin func()) string {
		runtime.LockOSThread()
		begin()
		f, err := os.Open("/proc/self/exe")
		if err != nil {
			return err.Error()
		}
		m, err := syscall.Mmap(int(f.Fd()), 0, 2*4096, syscall.PROT_READ, syscall.MAP_PRIVATE)
		if err != nil {
			return err.Error()
		}
		var own uintptr // without cgo the runtime sets none on arm64
		if runtime.GOARCH == "amd64" {
			syscall.RawSyscall(158, 0x1003, uintptr(unsafe.Pointer(&own)), 0) // arch_prctl(ARCH_GET_FS)
		}
		at := &slotsAt
		far := func() int64 { return int64(uintptr(unsafe.Pointer(at)) - own) }
		if far() != int64(int32(far())) {
			at = new(uintptr) // on the heap, like the runtime's record of a thread
		}
		*at = uintptr(unsafe.Pointer(&m[4096]))
		fmt.Println(uintptr(unsafe.Pointer(&m[0])), far())
		begin()
		count4()
		runtime.KeepAlive(at)
		return "called"
	}
}

// The process itself reads pages that it did not have, in a function of its own.
func TestKernelTouch(t *testing.T) {
	needUprobeMulti(t)
	var o touchObjects
	if err := loadTouchObjects(&o, nil); err != nil {
		t.Fatal(err)
	}
	defer o.Close()
	a := startApp(t, "touch")
	var at uint64
	v := &touchPages{N: 1, Key: 5}
	if _, err := fmt.Sscan(a.run(t), &at, &v.Slots); err != nil {
		t.Fatal(err)
	}
	v.At[0] = at
	present := func(at uint64) bool {
		f, err := os.Open(fmt.Sprintf("/proc/%d/pagemap", a.pid))
		if err != nil {
			t.Fatal(err)
		}
		defer f.Close()
		var b [8]byte
		if _, err := f.ReadAt(b[:], int64(at/4096*8)); err != nil {
			t.Fatal(err)
		}
		return binary.LittleEndian.Uint64(b[:])>>63 == 1
	}
	if present(at) || present(at+4096) {
		t.Fatal("the app has a page already")
	}
	if err := o.Pages.Put(uint32(0), v); err != nil {
		t.Fatal(err)
	}
	ex, err := link.OpenExecutable("/proc/self/exe")
	if err != nil {
		t.Fatal(err)
	}
	l, err := ex.UprobeMulti([]string{here + "count4"}, o.Touch, &link.UprobeMultiOptions{PID: uint32(a.pid)})
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	_, _ = a.out.ReadString('\n') // ready
	if s := a.run(t); s != "called" {
		t.Fatal(s)
	}
	if err := o.Pages.Lookup(uint32(0), v); err != nil || v.Next == 0 || !present(at) || !present(at+4096) {
		t.Errorf("next %d, present %v, the thread's slots %v, %v", v.Next, present(at), present(at+4096), err)
	}
}
