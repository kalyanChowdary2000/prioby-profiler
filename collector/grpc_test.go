package main

import (
	"bytes"
	"debug/elf"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"reflect"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/cilium/ebpf"
	"github.com/cilium/ebpf/asm"
	"github.com/cilium/ebpf/link"
)

func TestListenPorts(t *testing.T) {
	text := `  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 00000000:C383 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 1 1 0000000000000000 100 0 0 10 0
   1: 0B00A8C0:C383 0600A8C0:956E 01 00000000:00000000 00:00000000 00000000  1000        0 2 1 0000000000000000 20 4 30 10 -1
   2: 0000000000000000FFFF00000100007F:1F90 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000 0 0 3 1 0 100 0 0 10 0`
	if got, want := listenPorts(text), []uint16{50051, 8080}; !reflect.DeepEqual(got, want) {
		t.Fatalf("listenPorts = %v, want %v (the established 50051 is not a listener)", got, want)
	}
}

// TestListenScan: one scan feeds every map, a closed map is forgotten, a port two scans did not find is dropped, and the
// scan slows to once a minute only while every probe has the listen kprobe.
func TestListenScan(t *testing.T) {
	var got []netLkey
	ok := &listenSink{put: func(k netLkey) error {
		if !slices.Contains(got, k) {
			got = append(got, k)
		}
		return nil
	}, del: func(k netLkey) { got = slices.DeleteFunc(got, func(x netLkey) bool { return x == k }) }, have: func() []netLkey { return slices.Clone(got) }, kprobe: true}
	closed := &listenSink{put: func(netLkey) error { return os.ErrClosed }}
	s := listenScan{sinks: []*listenSink{ok, closed}}
	if s.every() != 10*time.Second {
		t.Fatalf("every = %v, want 10s while a probe lacks the listen kprobe", s.every())
	}
	keys := []netLkey{{Netns: 1, Port: 80}, {Netns: 2, Port: 80}}
	read := map[uint32]bool{1: true, 2: true}
	s.feed(keys, read)
	if !reflect.DeepEqual(got, keys) || len(s.sinks) != 1 {
		t.Fatalf("got %v, %d maps; want %v, the closed map forgotten", got, len(s.sinks), keys)
	}
	if s.every() != time.Minute {
		t.Fatalf("every = %v, want 1m", s.every())
	}
	started := netLkey{Netns: 1, Port: 81} // listen_enter put it there; the scan was a moment earlier
	hidden := netLkey{Netns: 3, Port: 22}  // in a namespace no scan can read
	got = append(got, started, hidden)
	for i, want := range [][]netLkey{{keys[0], keys[1], started, hidden}, {keys[0], keys[1], started, hidden}, {keys[0], started, hidden}} {
		s.feed([][]netLkey{keys, {keys[0], started}, {keys[0], started}}[i], read) // keys[1] closes after the first scan
		if !reflect.DeepEqual(got, want) {
			t.Fatalf("scan %d: %v, want %v", i, got, want)
		}
	}
}

func TestScanCodeArm64(t *testing.T) {
	code := []byte{
		0xfd, 0x7b, 0xbf, 0xa9, // stp x29, x30, [sp, #-16]!
		0xc0, 0x03, 0x5f, 0xd6, // ret
		0xfe, 0xff, 0xff, 0x97, // bl -8: 0x1000 (the target)
		0x02, 0x00, 0x00, 0x94, // bl +8: elsewhere
		0xc0, 0x03, 0x5f, 0xd6, // ret
	}
	rets, calls, after, err := scanCode(elf.EM_AARCH64, code, 0x1000, 0x1000)
	if err != nil || !reflect.DeepEqual(rets, []uint64{4, 16}) || !reflect.DeepEqual(calls, []uint64{8}) || !reflect.DeepEqual(after, []uint64{12}) {
		t.Fatalf("scanCode = %v %v %v, %v; want [4 16] [8] [12]", rets, calls, after, err)
	}
}

func TestScanCodeAmd64(t *testing.T) {
	code := []byte{
		0x48, 0x89, 0xe5, // mov rbp, rsp
		0xc3,                         // ret
		0xe8, 0xf7, 0xff, 0xff, 0xff, // call -9: 0x1000 (the target)
		0xe8, 0x00, 0x00, 0x00, 0x00, // call +0: elsewhere
		0x90, 0xc3, // nop; ret
	}
	rets, calls, after, err := scanCode(elf.EM_X86_64, code, 0x1000, 0x1000)
	if err != nil || !reflect.DeepEqual(rets, []uint64{3, 15}) || !reflect.DeepEqual(calls, []uint64{4}) || !reflect.DeepEqual(after, []uint64{9}) {
		t.Fatalf("scanCode = %v %v %v, %v; want [3 15] [4] [9]", rets, calls, after, err)
	}
}

// The test binary has the runtime's channel and GC functions: each is found with what is probed in it.
func TestReadGoExeRuntime(t *testing.T) {
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	e, err := readGoExe(self, goFuncsOf(kindMutex, kindChan, kindGC))
	if err != nil || e == nil {
		t.Fatalf("readGoExe = %v, %v", e, err)
	}
	n := map[int]int{}
	for _, f := range e.funcs {
		n[f.kind]++
		if f.what == atPark && (len(f.parks) == 0 || len(f.parks) != len(f.resumes)) {
			t.Errorf("kind %d: parks %v, resumes %v", f.kind, f.parks, f.resumes)
		}
	}
	// chansend, chanrecv, selectgo; stop and start the world; internal/sync's Mutex and the two RWMutex ones (Go 1.24+)
	if n[kindChan] != 3 || n[kindGC] != 2 || n[kindMutex] != 3 {
		t.Fatalf("functions per kind %v, want chan 3, gc 2, mutex 3", n)
	}
}

func TestUserWait(t *testing.T) {
	if userWait([]frame{marker("runtime.chanrecv"), marker("runtime.chanrecv1"), marker("runtime.ensureSigM.func1")}) {
		t.Error("a wait of the runtime's own goroutine counted")
	}
	if !userWait([]frame{marker("runtime.selectgo"), marker("main.waitEither")}) {
		t.Error("the program's wait left out")
	}
}

// The test binary is a Go executable: find one of its functions and name an address inside it.
func TestReadGoExe(t *testing.T) {
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	const fn = "github.com/kalyanChowdary2000/prioby-profiler/collector.listenPorts"
	e, err := readGoExe(self, []goProbeFn{{fn: "main.listenPorts"}})
	if err != nil {
		t.Fatal(err)
	}
	if e == nil { // go test names the package by its import path
		if e, err = readGoExe(self, []goProbeFn{{fn: fn}}); err != nil || e == nil {
			t.Fatalf("listenPorts not found in %s: %v", self, err)
		}
	}
	if f := e.funcs[0]; len(f.rets) == 0 || f.rets[0] <= f.entry || e.pie {
		t.Fatalf("entry %#x, returns %v, pie %v", f.entry, f.rets, e.pie)
	}
	f := e.funcs[0]
	// the first frame is an exact address; later ones are return addresses (looked up one byte before)
	got := e.frames([]uint64{f.addr + 4, f.addr + 1}, 0)
	if name := fnOf(got[0]); (name != fn && name != "main.listenPorts") || fnOf(got[1]) != name || got[0].Value().SourceLine == 0 {
		t.Fatalf("frames = %+v, want listenPorts twice", got)
	}
}

func TestHTTPPort(t *testing.T) {
	for _, c := range []struct {
		scheme, host string
		want         uint16
	}{{"http", "cart:8080", 8080}, {"https", "api.example.com", 443}, {"http", "web", 80}, {"http", "[::1]:9000", 9000}, {"", "", 0}} {
		if got := httpPort(c.scheme, c.host); got != c.want {
			t.Errorf("httpPort(%q, %q) = %d, want %d", c.scheme, c.host, got, c.want)
		}
	}
}

// A PIE's first mapping may be any segment: the bias is the same from each.
func TestBias(t *testing.T) {
	e := &goExe{loads: []*elf.Prog{
		{ProgHeader: elf.ProgHeader{Off: 0, Vaddr: 0, Filesz: 0x1000}},
		{ProgHeader: elf.ProgHeader{Off: 0x1000, Vaddr: 0x11000, Filesz: 0x5000}},
	}}
	other := "7f0000000000-7f0000001000 r--p 00000000 00:2f 99 /lib/ld.so\n"
	for _, maps := range []string{
		other + "aaaab0000000-aaaab0001000 r--p 00000000 00:2f 1234 /app\n",
		other + "aaaab0011000-aaaab0016000 r-xp 00001000 00:2f 1234 /app (deleted)\n",
	} {
		if b, ok := e.bias(maps, 1234); !ok || b != 0xaaaab0000000 {
			t.Errorf("bias = %#x, %v; want 0xaaaab0000000\n%s", b, ok, maps)
		}
	}
	if _, ok := e.bias(other, 1234); ok {
		t.Error("bias found without a mapping of the file")
	}
}

// Build a PIE, run it, and name an address it reports of itself.
func TestPIE(t *testing.T) {
	gobin, err := exec.LookPath("go")
	if runtime.GOOS != "linux" || err != nil {
		t.Skip("needs Linux and the go tool")
	}
	dir := t.TempDir()
	src := `package main

import ("fmt"; "reflect"; "time")

//go:noinline
func work() { time.Sleep(time.Hour) }

func main() { fmt.Println(reflect.ValueOf(work).Pointer()); work() }
`
	if err := os.WriteFile(dir+"/main.go", []byte(src), 0o644); err != nil {
		t.Fatal(err)
	}
	build := exec.Command(gobin, "build", "-buildmode=pie", "-o", dir+"/pie", dir+"/main.go")
	build.Env = append(os.Environ(), "CGO_ENABLED=0", "GOFLAGS=")
	if out, err := build.CombinedOutput(); err != nil {
		t.Fatalf("go build: %v\n%s", err, out)
	}
	cmd := exec.Command(dir + "/pie")
	out, _ := cmd.StdoutPipe()
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer cmd.Process.Kill()
	var addr uint64
	if _, err := fmt.Fscan(out, &addr); err != nil {
		t.Fatal(err)
	}
	e, err := readGoExe(dir+"/pie", []goProbeFn{{fn: "main.work"}})
	if err != nil || e == nil || !e.pie {
		t.Fatalf("readGoExe = %+v, %v; want a PIE with main.work", e, err)
	}
	maps, _ := os.ReadFile(fmt.Sprintf("/proc/%d/maps", cmd.Process.Pid))
	var st syscall.Stat_t
	if err := syscall.Stat(dir+"/pie", &st); err != nil {
		t.Fatal(err)
	}
	bias, ok := e.bias(string(maps), st.Ino)
	if !ok || bias == 0 {
		t.Fatalf("bias = %#x, %v\n%s", bias, ok, maps)
	}
	if got := e.frames([]uint64{addr}, bias); len(got) != 1 || fnOf(got[0]) != "main.work" {
		t.Fatalf("frames(%#x) = %+v, want main.work", addr, got)
	}

	// The same program as other toolchains leave it. Go 1.25 and older name a PIE's table .data.rel.ro.gopclntab; with
	// .go.buildinfo gone too, as in a file without section headers, nothing leads to the table.
	b, _ := os.ReadFile(dir + "/pie")
	b = bytes.Replace(b, []byte("\x00.gopclntab\x00"), []byte("\x00.xopclntab\x00"), 1)
	_ = os.WriteFile(dir+"/old", b, 0o755)
	if e, err := readGoExe(dir+"/old", []goProbeFn{{fn: "main.work"}}); err != nil || e == nil {
		t.Fatalf("a PIE of an older Go: %+v, %v", e, err)
	}
	b = bytes.Replace(b, []byte("\x00.go.buildinfo\x00"), []byte("\x00.xo.buildinfo\x00"), 1)
	_ = os.WriteFile(dir+"/bare", b, 0o755)
	if e, err := readGoExe(dir+"/bare", []goProbeFn{{fn: "main.work"}}); !errors.Is(err, errNoNames) || e != nil {
		t.Fatalf("no table to be found: %+v, %v; want errNoNames", e, err)
	}
}

// A call that comes from another program than the cached one (exec keeps the PID) is named from the program that runs now.
func TestReadAfterExec(t *testing.T) {
	self, err := os.Executable()
	if err != nil || runtime.GOOS != "linux" {
		t.Skip("needs /proc")
	}
	const fn = "github.com/kalyanChowdary2000/prioby-profiler/collector.listenPorts"
	e, err := readGoExe(self, []goProbeFn{{fn: fn, kind: kindInvoke}})
	if err != nil || e == nil {
		t.Fatal(e, err)
	}
	pid := uint32(os.Getpid())
	id := fileID(strconv.Itoa(os.Getpid()))
	wrapper := &goExe{tab: e.tab, funcs: []goFunc{{addr: 0x100, end: 0x200}}, names: map[uint64][]frame{}}
	var got seriesKey
	var stack []frame
	g := &grpcProbe{
		links:  map[string]link.Link{id: nil},
		exes:   map[string]*goExe{fileOf(id): e},
		procs:  map[uint32]grpcProc{pid: {exe: wrapper, id: "the wrapper's", key: seriesKey{Comm: "vault-env", PID: int64(pid)}}},
		onCall: func(k seriesKey, fs []frame, _ uint64, _ uint) { got, stack = k, fs },
	}
	rec := make([]byte, 96+8)
	binary.LittleEndian.PutUint64(rec, 5e6)
	binary.LittleEndian.PutUint32(rec[8:], pid)
	binary.LittleEndian.PutUint32(rec[12:], 1)
	binary.LittleEndian.PutUint64(rec[96:], e.funcs[0].addr+4)
	g.read(rec)
	comm, _ := os.ReadFile("/proc/self/comm")
	if len(stack) != 1 || fnOf(stack[0]) != fn || got.Comm != strings.TrimSpace(string(comm)) {
		t.Errorf("after the exec: %+v under %q; want %s under %q", stack, got.Comm, fn, comm)
	}
}

// A process that ends or execs between the scan's look and the open is left for the next scan.
func TestOpenExe(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("needs /proc")
	}
	self := strconv.Itoa(os.Getpid())
	f, err := openExe(self, fileID(self))
	if errors.Is(err, os.ErrNotExist) { // no lease on this disk: from now on it has another fileID
		f, err = openExe(self, fileID(self))
	}
	if err != nil {
		t.Fatal(err)
	}
	f.Close()
	if _, err := openExe(self, "ino 1 size 1 mtime 1"); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("another file than the scan saw: %v, want ErrNotExist", err)
	}
	if _, err := openExe("1073741824", "ino 1 size 1 mtime 1"); !errors.Is(err, os.ErrNotExist) {
		t.Errorf("no such process: %v, want ErrNotExist", err)
	}
}

// Go's mutex waits are summed without the lock probe (it needs tracefs), beside its futex waits; the runtime's own
// channel waits take their share of those not unwound and are left out.
func TestGoWaits(t *testing.T) {
	w := newGoWaits()
	k := seriesKey{PID: int64(os.Getpid()), Comm: "app"}
	with := func(proto string) seriesKey { k := k; k.Proto = proto; return k }
	app, idle := []frame{marker("runtime.chanrecv"), marker("main.work")}, []frame{marker("runtime.chanrecv"), marker("runtime.bgsweep")}
	for _, c := range []struct {
		proto string
		fs    []frame
		want  bool
	}{{"go-mutex", app, true}, {"go-mutex", nil, true}, {"chan", app, true}, {"chan", idle, true}, {"chan", nil, true}, {"gc", nil, true}, {"grpc", app, false}} {
		if got := w.add(with(c.proto), c.fs, 1000, 1000, 1); got != c.want {
			t.Errorf("add(%s) = %v", c.proto, got)
		}
	}
	got := map[string]int64{}
	for _, s := range w.flush(time.Now(), time.Second) {
		if s.labels["proto"] != "" {
			t.Errorf("a wait has the label proto: %v", s.labels)
		}
		for _, x := range s.prof.Sample {
			got[s.labels["__name__"]+s.labels["lock"]] += x.Value[0]
		}
	}
	if want := map[string]int64{"prioby_lockgo-mutex": 2000, "prioby_chan": 1500, "prioby_gc": 1000}; !reflect.DeepEqual(got, want) {
		t.Errorf("got %v, want %v", got, want)
	}
}

func TestGoEntry(t *testing.T) {
	for _, c := range []struct {
		m     elf.Machine
		code  string
		want  bool
		after uint64 // afterStackCheck
	}{
		{elf.EM_AARCH64, "900b40f9 f14300d1", true, 0},                                      // MOVD 16(R28), R16; not whole
		{elf.EM_AARCH64, "900f40f9", true, 0},                                               // MOVD 24(R28), R16 (system stack)
		{elf.EM_AARCH64, "900b40f9 ff6330eb e90a0054 fe0f1af8", true, 12},                   // ...; CMP R16, RSP; BLS
		{elf.EM_AARCH64, "900b40f9 1be082d2 f1633beb 23060054 3f0210eb e9050054", true, 24}, // much local data: ...; SUBS R27, RSP, R17; BCC; CMP R16, R17; BLS
		{elf.EM_X86_64, "493b6618 7620", true, 6},                                           // CMPQ SP, 0x18(R14); JLS
		{elf.EM_X86_64, "493b6610 7620", true, 6},                                           // CMPQ SP, 0x10(R14); JLS
		{elf.EM_X86_64, "493b6610 0f8646010000 55", true, 10},                               // the long JLS
		{elf.EM_X86_64, "4c8d6424f0 4d3b6610", true, 0},                                     // LEAQ -0x10(SP), R12; CMPQ R12, 0x10(R14); not whole
		{elf.EM_X86_64, "4c8d6424e0 4d3b6610 0f8647060000 55", true, 15},                    // ...; JLS
		{elf.EM_X86_64, "4c8da424a8feffff 4d3b6610 7620", true, 14},                         // LEAQ -0x158(SP), R12; ...
		{elf.EM_X86_64, "4989e4 4981ecf8160000 0f8285000000 4d3b6610 767f 55", false, 22},   // much local data: MOVQ SP, R12; SUBQ $0x16f8, R12; JCS; ...
		{elf.EM_X86_64, "661090c3", false, 0},                                               // 0x120 bytes off: something else
		{elf.EM_X86_64, "4156 4989fe 4d3b6610 7620", true, 0},                               // C code, which goEntry is not asked about: PUSHQ R14; MOVQ DI, R14; ...
		{elf.EM_AARCH64, "fd7bbfa9", false, 0},
	} {
		code, err := hex.DecodeString(strings.ReplaceAll(c.code, " ", ""))
		if err != nil {
			t.Fatal(err)
		}
		if got, after := goEntry(c.m, code), afterStackCheck(c.m, code); got != c.want || after != c.after {
			t.Errorf("%v %s: a stack check: %v, its end at %d; want %v, %d", c.m, c.code, got, after, c.want, c.after)
		}
	}
}

// TestDecodeCall: the hand decoder reads what binary.Write lays out for struct call, whole and cut
// after the frames in use (as grpc.bpf.c sends it); a record shorter than the header is refused.
func TestDecodeCall(t *testing.T) {
	want := grpcCall{Dur: 1 << 40, Pid: 7, N: 3, Kind: kindHTTP | 24<<8, HostLen: 9}
	copy(want.Host[:], "api:8080")
	copy(want.Scheme[:], "https")
	want.Ip[0], want.Ip[1], want.Ip[2] = 0x401000, 0x402000, 0x403000
	var b bytes.Buffer
	if err := binary.Write(&b, binary.LittleEndian, &want); err != nil {
		t.Fatal(err)
	}
	for _, n := range []int{b.Len(), 96 + 3*8} {
		var got grpcCall
		if !decodeCall(b.Bytes()[:n], &got) || got != want {
			t.Fatalf("%d bytes: got %+v, want %+v", n, got, want)
		}
	}
	var got grpcCall
	if !decodeCall(b.Bytes()[:96+8], &got) || got.N != 1 || got.Ip[0] != want.Ip[0] {
		t.Fatalf("one frame sent: got N %d, ip %x", got.N, got.Ip[0])
	}
	if decodeCall(b.Bytes()[:95], &got) {
		t.Fatal("a record shorter than the header was decoded")
	}
}

func TestParcaDests(t *testing.T) {
	for _, c := range []struct {
		server string
		addr   [16]byte
		port   uint16
	}{
		{"http://127.0.0.1:7070", [16]byte{10: 0xff, 11: 0xff, 12: 127, 15: 1}, 7070},
		{"https://[::1]", [16]byte{15: 1}, 443},
		{"http://10.0.0.2", [16]byte{10: 0xff, 11: 0xff, 12: 10, 15: 2}, 80},
	} {
		got := parcaDests(c.server)
		if len(got) != 1 || got[0].Addr != c.addr || got[0].Port != c.port {
			t.Errorf("%s: got %+v", c.server, got)
		}
	}
}

// Without a tail call the kernel may give a uprobe program that uses 64 bytes of stack one for all threads of a CPU (bpf/ownstack.h).
func TestUprobesKeepTheirStack(t *testing.T) {
	n := 0
	for _, load := range []func() (*ebpf.CollectionSpec, error){loadCalls, loadGrpc, loadNet, loadIn, loadFsync, loadLock, loadFileio, loadRunq, loadOffcpu, loadTouch} {
		spec, err := load()
		if err != nil {
			t.Fatal(err)
		}
		for name, p := range spec.Programs {
			if !strings.HasPrefix(p.SectionName, "uprobe") {
				continue
			}
			n++
			tail := slices.ContainsFunc(p.Instructions, func(i asm.Instruction) bool { return i.IsBuiltinCall() && i.Constant == int64(asm.FnTailCall) })
			deep := slices.ContainsFunc(p.Instructions, func(i asm.Instruction) bool {
				return (i.Dst == asm.R10 || i.Src == asm.R10) && i.Offset <= -64 || i.OpCode.ALUOp() == asm.Add && i.Constant <= -64
			})
			if !tail && (deep || name != "touch") {
				t.Errorf("%s (%s) has no OWN_STACK", name, p.SectionName)
			}
		}
	}
	if n != 4 {
		t.Errorf("%d uprobe programs, want go_call, call_enter, bun_enter and touch", n)
	}
}
