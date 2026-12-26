package golang

import (
	"encoding/json"
	"fmt"
	"os"
	"reflect"
	"regexp"
	"runtime"
	"strings"
	"testing"
	"unsafe"

	"go.opentelemetry.io/ebpf-profiler/host"
	"go.opentelemetry.io/ebpf-profiler/interpreter"
	"go.opentelemetry.io/ebpf-profiler/libpf"
	"go.opentelemetry.io/ebpf-profiler/libpf/pfelf"
	"go.opentelemetry.io/ebpf-profiler/nativeunwind/elfunwindinfo"
	"go.opentelemetry.io/ebpf-profiler/process"
	"go.opentelemetry.io/ebpf-profiler/remotememory"
	"go.opentelemetry.io/ebpf-profiler/support"
)

type nopEbpf struct{ interpreter.EbpfHandler }

func (nopEbpf) UpdateProcData(libpf.InterpreterType, libpf.PID, unsafe.Pointer) error {
	return nil
}

func BenchmarkGolang(b *testing.B) {
	pc, _, _, ok := runtime.Caller(1)
	if !ok {
		b.Fatal("Failed to get PC from runtime")
	}
	fn := runtime.FuncForPC(pc)
	exec, err := os.Executable()
	if err != nil {
		b.Fatalf("Failed to get the executable: %v", err)
	}

	libpfPID := libpf.PID(os.Getpid())
	pid := process.New(libpfPID, libpfPID)

	elfRef := pfelf.NewReference(exec, pid)
	hostFileID, err := host.FileIDFromBytes([]byte{0xAA, 0x55, 0xAA, 0x55, 0xAA, 0x55, 0xAA, 0x55})
	if err != nil {
		b.Fatalf("Failed to create hostID: %v", err)
	}
	rm := remotememory.NewProcessVirtualMemory(libpfPID)

	b.ReportAllocs()
	for b.Loop() {
		gD, err := GetLoader(Config{}).Load(nil, interpreter.NewLoaderInfo(hostFileID, elfRef, nil))
		if err != nil {
			b.Fatalf("Failed to create loader: %v", err)
		}

		gI, err := gD.Attach(nopEbpf{}, libpfPID, 0x0, rm)
		if err != nil {
			b.Fatalf("Failed to create instance: %v", err)
		}

		frames := libpf.Frames{}
		ef := libpf.NewEbpfFrame(libpf.NativeFrame, 0, 2, uint64(pc))
		ef[1] = uint64(hostFileID)

		if err := gI.Symbolize(ef, &frames, libpf.FrameMapping{}); err != nil {
			b.Fatalf("Failed to symbolize 0x%x: %v", pc, err)
		}

		if len(frames) != 1 {
			b.Fatalf("Expected a single entry but got %d", len(frames))
		}
		for _, uniqueFrame := range frames {
			f := uniqueFrame.Value()
			// The returned anonymous function has the suffic 'func1'.
			// Therefore check only for a matching prefix.
			if !strings.HasPrefix(f.FunctionName.String(), fn.Name()) {
				b.Fatalf("Expected '%s()' but got '%s()'", fn, f.FunctionName)
			}
		}
	}
}

func leaf(pcs []uintptr) int   { return runtime.Callers(1, pcs) }
func middle(pcs []uintptr) int { n := leaf(pcs); return n }

//go:noinline
func outer(pcs []uintptr) int {
	if len(pcs) == 0 {
		return 0
	}
	return middle(pcs)
}

// Functions that the compiler inlined are named as Go's runtime names them, each with its own file and line.
func TestInlined(t *testing.T) {
	exec, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	ef, err := pfelf.Open(exec)
	if err != nil {
		t.Skipf("no ELF file: %v", err)
	}
	defer ef.Close()
	tab, err := elfunwindinfo.NewGopclntab(ef)
	if err != nil {
		t.Fatal(err)
	}
	d := &goData{pclntab: tab}
	generic := regexp.MustCompile(`\[.*\]`) // its types, which Go's runtime writes as [...]
	symbolize := func(pc uintptr, flags libpf.FrameFlags) (out []string) {
		var frames libpf.Frames
		if err := (&goInstance{d: d}).Symbolize(libpf.NewEbpfFrame(libpf.NativeFrame, flags, 2, uint64(pc)), &frames, libpf.FrameMapping{}); err != nil {
			t.Fatalf("%#x: %v", pc, err)
		}
		for _, f := range frames {
			out = append(out, fmt.Sprintf("%s %s:%d", generic.ReplaceAllString(f.Value().FunctionName.String(), "[...]"), f.Value().SourceFile, f.Value().SourceLine))
		}
		return out
	}
	str := func(f runtime.Frame) string { // "?": an address without a line, which our frames show as no file
		return fmt.Sprintf("%s %s:%d", f.Function, strings.TrimPrefix(f.File, "?"), f.Line)
	}

	// a real stack: runtime.Callers gives an address for each function, also for those inlined at the one before
	pcs := make([]uintptr, 10)
	pcs = pcs[:outer(pcs)]
	fs := runtime.CallersFrames(pcs)
	for i := 0; i < len(pcs); {
		got := symbolize(pcs[i], support.FrameFlagReturnAddress)
		if i == 0 && (len(got) < 2 || !strings.Contains(got[0], ".leaf ")) {
			t.Errorf("leaf is not shown as inlined: %q", got)
		}
		for _, g := range got {
			if f, _ := fs.Next(); g != str(f) {
				t.Errorf("got %q, want %q", g, str(f))
			}
		}
		i += len(got)
	}

	// every address of functions with much inlined code: what runs there, by Go's runtime
	addrs, inlined := 0, 0
	for _, fn := range []any{outer, fmt.Sprintf, json.Unmarshal, json.Marshal, strings.Map, os.ReadFile, pfelf.Open, reflect.DeepEqual, tab.Frames, elfunwindinfo.NewGopclntab} {
		entry := reflect.ValueOf(fn).Pointer()
		for pc := entry; runtime.FuncForPC(pc+1).Entry() == entry; pc++ {
			f, _ := runtime.CallersFrames([]uintptr{pc + 1}).Next()
			got := symbolize(pc, 0)
			if got[0] != str(f) {
				t.Fatalf("%#x: got %q, want %q", pc, got, str(f))
			}
			if last := got[len(got)-1]; !strings.HasPrefix(last, runtime.FuncForPC(entry).Name()+" ") {
				t.Fatalf("%#x: the outermost is %q, want %s", pc, last, runtime.FuncForPC(entry).Name())
			}
			addrs++
			if len(got) > 1 {
				inlined++
			}
		}
	}
	if inlined*20 < addrs {
		t.Errorf("only %d of %d addresses in inlined code", inlined, addrs)
	}
	t.Logf("%d addresses, %d in inlined code", addrs, inlined)
}
