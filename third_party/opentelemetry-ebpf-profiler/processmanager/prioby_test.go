package processmanager // Prioby's own tests: what it changed in this package, so that the next import of upstream keeps it.

import (
	"debug/elf"
	"io/fs"
	"os"
	"slices"
	"syscall"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"go.opentelemetry.io/ebpf-profiler/interpreter"
	"go.opentelemetry.io/ebpf-profiler/libc"
	"go.opentelemetry.io/ebpf-profiler/libpf"
	"go.opentelemetry.io/ebpf-profiler/metrics"
	"go.opentelemetry.io/ebpf-profiler/nativeunwind/elfunwindinfo"
	"go.opentelemetry.io/ebpf-profiler/process"
	"go.opentelemetry.io/ebpf-profiler/remotememory"
	"go.opentelemetry.io/ebpf-profiler/times"
	"go.opentelemetry.io/ebpf-profiler/util"
)

// The assemblies of a single-file .NET app are read-only views of the app's file, at an offset.
func TestSingleFileNetMapping(t *testing.T) {
	for m, want := range map[process.RawMapping]bool{
		{Path: "/srv/shop", FileOffset: 0x9000, Flags: elf.PF_R}:            true,
		{Path: "/srv/shop", FileOffset: 0, Flags: elf.PF_R}:                 false,
		{Path: "/srv/shop", FileOffset: 0x9000, Flags: elf.PF_R | elf.PF_W}: false,
	} {
		require.Equal(t, want, isInterpreterMapping(&m), "%+v", m)
	}
}

// A program that replaced another one under its PID has its own libc: every container's process is first seen as runc,
// and with runc's layout the Python app that it becomes has no Python frames.
func TestExecForgetsLibc(t *testing.T) {
	pid := libpf.PID(123)
	runc, python := libpf.Intern("/runc"), libpf.Intern("/usr/bin/python3")
	old := &libc.LibcInfo{TSDInfo: libc.TSDInfo{Offset: 8, Multiplier: 16}}
	info := &processInfo{meta: process.Meta{Executable: runc}, libcInfo: old}
	pm := &ProcessManager{
		ebpf:             &testEbpfHandler{},
		interpreters:     map[libpf.PID]map[util.OnDiskFileIdentifier]interpreter.Instance{},
		pidToProcessInfo: map[libpf.PID]*processInfo{pid: info},
		exitEvents:       map[libpf.PID]times.KTime{},
	}
	pm.SynchronizeProcess(&testProcess{pid: pid, exe: runc})
	require.Same(t, old, info.libcInfo)
	pm.SynchronizeProcess(&testProcess{pid: pid, exe: python})
	require.Nil(t, info.libcInfo)
}

// passes tells when the mappings of a process are read.
type passes struct {
	testProcess
	read func()
}

func (p *passes) IterateMappings(f func(process.RawMapping) bool) (uint32, error) {
	p.read()
	return p.testProcess.IterateMappings(f)
}

// And its own interpreters: those of runc, a Go program, are gone before the ones of the Go app that it becomes are looked for.
// All of them: a library that both programs use (ddtrace-run and uwsgi: libpython) is at another address now.
func TestExecDetachesFirst(t *testing.T) {
	pid := libpf.PID(123)
	runc, app := libpf.Intern("/runc"), libpf.Intern("/shop")
	pm := &ProcessManager{
		ebpf:                     &testEbpfHandler{},
		interpreterTracerEnabled: true,
		interpreters: map[libpf.PID]map[util.OnDiskFileIdentifier]interpreter.Instance{
			pid: {{DeviceID: 1, InodeNum: 2}: &TestInstance{}, {DeviceID: 1, InodeNum: 3}: &TestInstance{}},
		},
		pidToProcessInfo: map[libpf.PID]*processInfo{pid: {meta: process.Meta{Executable: runc}}},
		exitEvents:       map[libpf.PID]times.KTime{},
	}
	var attached []int // at each reading of the mappings; the last one attaches
	pm.SynchronizeProcess(&passes{testProcess{pid: pid, exe: app, mappings: []process.RawMapping{{Device: 1, Inode: 3}}},
		func() { attached = append(attached, len(pm.interpreters[pid])) }})
	require.Equal(t, []int{2, 0}, attached)
}

// short is a process of one real file that ends while its mappings are read.
type short struct{ testProcess }

func (*short) OpenMappingFile(*process.RawMapping) (fs.File, error) {
	return os.Open("../nativeunwind/elfunwindinfo/testdata/test.so")
}
func (*short) CalculateMappingFileID(m *process.RawMapping) (libpf.FileID, error) {
	return libpf.NewFileID(m.Inode, 0), nil
}
func (p *short) IterateMappings(f func(process.RawMapping) bool) (uint32, error) {
	_, _ = p.testProcess.IterateMappings(f)
	return 0, &os.PathError{Op: "read", Path: "/proc/1/maps", Err: syscall.ESRCH}
}

// The files of such a process are unloaded like those of any other. They stayed, one for each program that a build runs once.
func TestEndsWhileRead(t *testing.T) {
	pm, err := New(t.Context(), Config{TraceReporter: &traceCapture{}, EbpfHandler: &testEbpfHandler{}, MonitorInterval: time.Hour, ExecutableUnloadDelay: time.Hour,
		StackDeltaProvider: elfunwindinfo.NewStackDeltaProvider()})
	require.NoError(t, err)
	loaded := func() metrics.MetricValue {
		s := metrics.Summary{}
		pm.eim.UpdateMetricSummary(s)
		return s[metrics.IDNumExeIDLoadedToEBPF]
	}
	pm.SynchronizeProcess(&short{testProcess{pid: 1, exe: libpf.Intern("/tmp/job"), mappings: []process.RawMapping{{Vaddr: 0x550000000000, Length: 0x1000, Flags: elf.PF_R | elf.PF_X, Device: 1, Inode: 7, Path: "/tmp/job"}}}})
	require.EqualValues(t, 1, loaded())
	pm.ProcessedUntil(times.GetKTime())
	require.NoError(t, pm.eim.CleanupUnused(0))
	require.Zero(t, loaded())
	require.Empty(t, pm.pidToProcessInfo)
}

// hidden is a process whose files cannot be opened through it.
type hidden struct{ short }

func (*hidden) OpenMappingFile(*process.RawMapping) (fs.File, error) { return nil, fs.ErrNotExist }

// A program is opened where the collector finds it, not through its process: what is mapped there held a removed container's space.
func TestOpenProgram(t *testing.T) {
	defer func() { OpenProgram = nil }()
	pm, err := New(t.Context(), Config{TraceReporter: &traceCapture{}, EbpfHandler: &testEbpfHandler{}, MonitorInterval: time.Hour, ExecutableUnloadDelay: time.Hour,
		StackDeltaProvider: elfunwindinfo.NewStackDeltaProvider()})
	require.NoError(t, err)
	for inode, found := range []bool{false, true} { // the inode: an error is remembered
		OpenProgram = func(pid libpf.PID, path string) (f *os.File) {
			require.Equal(t, "/srv/app", path)
			if found {
				f, err = os.Open("../nativeunwind/elfunwindinfo/testdata/test.so")
				require.NoError(t, err)
			}
			return f
		}
		_, _, err := pm.newFrameMapping(&hidden{short{testProcess{pid: 1}}}, &process.RawMapping{Vaddr: 0x550000000000, Length: 0x1000, Flags: elf.PF_R | elf.PF_X, Device: 1, Inode: uint64(inode + 1), Path: "/srv/app"}, false)
		require.Equal(t, found, err == nil, "%v", err)
	}
}

// attaches notes the addresses at which an interpreter is attached.
type attaches struct {
	interpreter.Data
	at []libpf.Address
}

func (a *attaches) Attach(_ interpreter.EbpfHandler, _ libpf.PID, bias libpf.Address, _ remotememory.RemoteMemory) (interpreter.Instance, error) {
	a.at = append(a.at, bias)
	return &TestInstance{}, nil
}

// A Python launcher (ddtrace-run, poetry run) execs the app's Python: the same program, with libpython at another address. The
// old address, kept, left the app without Python frames for as long as it ran.
func TestExecOfTheSameProgram(t *testing.T) {
	pid, lib, data := libpf.PID(123), util.OnDiskFileIdentifier{DeviceID: 1, InodeNum: 2}, &attaches{}
	pm := &ProcessManager{
		ebpf:         &testEbpfHandler{},
		interpreters: map[libpf.PID]map[util.OnDiskFileIdentifier]interpreter.Instance{pid: {lib: &TestInstance{}}},
		pidToProcessInfo: map[libpf.PID]*processInfo{pid: {mappings: []Mapping{{Vaddr: 0x7f0000001000, Length: 0x1000, Device: 1, Inode: 2,
			FrameMapping: libpf.NewFrameMapping(libpf.FrameMappingData{Start: 0x1000})}}}},
	}
	for _, bias := range []libpf.Address{0x7f0000000000, 0x7e0000000000} {
		_, err := pm.handleNewInterpreter(&testProcess{pid: pid}, nil, bias, lib, data, false)
		require.NoError(t, err)
	}
	require.Equal(t, []libpf.Address{0x7e0000000000}, data.at)
}

// namesAll gives every native frame a name, as the Go interpreter does for the code of its program.
type namesAll struct{ TestInstance }

func (*namesAll) Symbolize(_ libpf.EbpfFrame, frames *libpf.Frames, _ libpf.FrameMapping) error {
	frames.Append(&libpf.Frame{Type: libpf.GoFrame, FunctionName: libpf.Intern("main.checkout")})
	return nil
}

// The last stacks of a process are handled after its exit. They have names, and leave no nameless frame in the cache that all
// processes of the program share: one of them restarted, and the others lost their functions for as long as they ran.
func TestNamesAfterExit(t *testing.T) {
	pm, err := New(t.Context(), Config{TraceReporter: &traceCapture{}, EbpfHandler: &testEbpfHandler{}, MonitorInterval: time.Hour, ExecutableUnloadDelay: time.Hour})
	require.NoError(t, err)
	pm.interpreterTracerEnabled = true
	const file = 0xaa
	shop := libpf.NewFrameMapping(libpf.FrameMappingData{File: libpf.NewFrameMappingFile(libpf.FrameMappingFileData{FileID: libpf.NewFileID(file, 0)}), End: 0x10000})
	for _, pid := range []libpf.PID{1, 2} {
		pm.interpreters[pid] = map[util.OnDiskFileIdentifier]interpreter.Instance{{InodeNum: 1}: &namesAll{}}
		pm.pidToProcessInfo[pid] = &processInfo{mappings: []Mapping{{Vaddr: 0x400000, Length: 0x10000, FrameMapping: shop}}}
	}
	name := func(pid libpf.PID, addr uint64) string {
		frame := libpf.NewEbpfFrame(libpf.NativeFrame, 0, 2, addr)
		frame[1] = file
		tr := pm.HandleTrace(&libpf.EbpfTrace{PID: pid, TID: pid, NumFrames: 1, FrameData: frame}, nil)
		return tr.Frames[0].Value().FunctionName.String()
	}

	pm.processPIDExit(1)
	require.Equal(t, "main.checkout", name(1, 0x1234))
	require.Equal(t, "main.checkout", name(2, 0x1234))
	pm.ProcessedUntil(times.GetKTime())
	require.Len(t, pm.interpreters, 1)
	require.Len(t, pm.pidToProcessInfo, 1)

	// The same while a process becomes another program: its own last stack can go without a name, the next process cannot.
	pm.interpreters[3] = map[util.OnDiskFileIdentifier]interpreter.Instance{{InodeNum: 1}: &namesAll{}}
	pm.pidToProcessInfo[3] = &processInfo{mappings: slices.Clone(pm.pidToProcessInfo[2].mappings)}
	readings := 0
	pm.SynchronizeProcess(&passes{testProcess{pid: 3, exe: libpf.Intern("/backup")}, func() {
		if readings++; readings == 2 {
			name(3, 0x2345)
		}
	}})
	require.Equal(t, 2, readings)
	require.Equal(t, "main.checkout", name(2, 0x2345))
}
