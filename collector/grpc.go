package main

import (
	"bytes"
	"debug/elf"
	"debug/gosym"
	"encoding/binary"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"

	"github.com/cilium/ebpf/link"
	"github.com/cilium/ebpf/ringbuf"
	"golang.org/x/arch/x86/x86asm"

	"go.opentelemetry.io/ebpf-profiler/libpf"
	"go.opentelemetry.io/ebpf-profiler/process"
)

//go:generate go tool bpf2go -target amd64,arm64 -cc clang grpc bpf/grpc.bpf.c -- -Ibpf -O2 -g

// Kinds of Go calls and waits (KIND_ in grpc.bpf.c); kindNames[kind] is the proto label of the network
// kinds, and how main.go tells the others apart.
const (
	kindInvoke = iota
	kindRecv
	kindHTTP
	kindMutex
	kindChan
	kindGC
)

var kindNames = []string{"grpc", "grpc-stream", "http", "go-mutex", "chan", "gc"}

// What is probed in a function (roles in grpc.bpf.c).
const (
	atCall  = iota // its entry and every RET: the call
	atEntry        // its entry only (a pause that another function ends)
	atRet          // its RETs only
	atPark         // every call to runtime.gopark in it and the instruction after: the goroutine's sleep
)

// goProbeFn is one function to probe.
type goProbeFn struct {
	fn         string
	kind, what int
}

// goFuncs are the functions timed per goroutine.
var goFuncs = []goProbeFn{
	// every unary gRPC call goes through it (the generated stubs call it through an interface, so it is never inlined)
	{"google.golang.org/grpc.(*ClientConn).Invoke", kindInvoke, atCall},
	// one wait for the next message of a client stream (stream.Recv, CloseAndRecv); inside Invoke it is skipped
	{"google.golang.org/grpc.(*clientStream).RecvMsg", kindRecv, atCall},
	// one HTTP request of http.Client, until the response headers: on the caller's goroutine, unlike the
	// socket writes (persistConn.writeLoop)
	{"net/http.(*Transport).roundTrip", kindHTTP, atCall},
	// sync.Mutex (Go 1.24+: internal/sync), RWMutex readers and writers: called only to sleep, after spinning
	{"internal/sync.runtime_SemacquireMutex", kindMutex, atCall},
	{"sync.runtime_SemacquireMutex", kindMutex, atCall}, // Go 1.23 and older
	{"sync.runtime_SemacquireRWMutexR", kindMutex, atCall},
	{"sync.runtime_SemacquireRWMutex", kindMutex, atCall},
	// a blocked channel send or receive, or select: the goroutine parks inside these
	{"runtime.chansend", kindChan, atPark},
	{"runtime.chanrecv", kindChan, atPark},
	{"runtime.selectgo", kindChan, atPark},
	// a GC pause: the world is stopped (reason checked in grpc.bpf.c, Go 1.21+) until it is started again
	{"runtime.stopTheWorldWithSema", kindGC, atEntry},
	{"runtime.startTheWorldWithSema", kindGC, atRet},
}

// goFuncsOf: the goFuncs of the given kinds.
func goFuncsOf(kinds ...int) []goProbeFn {
	var out []goProbeFn
	for _, f := range goFuncs {
		if slices.Contains(kinds, f.kind) {
			out = append(out, f)
		}
	}
	return out
}

// userWait: a channel wait of the program, not only of the Go runtime's own goroutines (every frame in runtime).
func userWait(fs []frame) bool {
	return slices.ContainsFunc(fs, func(f frame) bool { return !strings.HasPrefix(f.Fn, "runtime.") })
}

// goFunc is one probed function: file offsets of the instructions probed in it.
type goFunc struct {
	kind, what int
	entry      uint64
	rets       []uint64
	parks      []uint64 // calls to runtime.gopark
	resumes    []uint64 // the instruction after each of them
}

// goExe is what the probe needs from one Go executable.
type goExe struct {
	tab   *gosym.Table
	pie   bool
	loads []*elf.Prog // PT_LOAD segments: a PIE's load address from /proc/<pid>/maps
	funcs []goFunc
	names map[uint64]frame // by file address: naming from the line table is slow, call sites are few (read() only)
}

// readGoExe finds fns in a Go executable (position-dependent or PIE) through its line table
// (.gopclntab), which stripped binaries (-ldflags "-s -w") keep. nil, nil: not a Go executable, or
// none of fns in it. A function that cannot be probed safely is left out, with an error.
func readGoExe(path string, fns []goProbeFn) (*goExe, error) {
	f, err := elf.Open(path)
	if err != nil {
		return nil, nil
	}
	defer f.Close()
	pcln, text := f.Section(".gopclntab"), f.Section(".text")
	if pcln == nil || text == nil || (f.Type != elf.ET_EXEC && f.Type != elf.ET_DYN) {
		return nil, nil
	}
	data, err := pcln.Data()
	if err != nil {
		return nil, err
	}
	tab, err := gosym.NewTable(nil, gosym.NewLineTable(data, textStart(f, data)))
	if err != nil {
		return nil, err
	}
	e := &goExe{tab: tab, pie: f.Type == elf.ET_DYN, names: map[uint64]frame{}}
	for _, p := range f.Progs {
		if p.Type == elf.PT_LOAD {
			e.loads = append(e.loads, p)
		}
	}
	var gopark uint64
	if sym := tab.LookupFunc("runtime.gopark"); sym != nil {
		gopark = sym.Entry
	}
	var errs []error
	for _, fn := range fns {
		sym := tab.LookupFunc(fn.fn)
		if sym == nil {
			continue
		}
		p := e.segment(sym.Entry, sym.End)
		if p == nil {
			errs = append(errs, fmt.Errorf("%s: not in a loaded segment", fn.fn))
			continue
		}
		code := make([]byte, sym.End-sym.Entry)
		if _, err := p.ReadAt(code, int64(sym.Entry-p.Vaddr)); err != nil {
			return nil, err
		}
		if !goEntry(f.Machine, code) {
			errs = append(errs, fmt.Errorf("%s: no Go stack check at its entry (Go older than 1.17, or a misread line table): not probed", fn.fn))
			continue
		}
		rets, parks, resumes, err := scanCode(f.Machine, code, sym.Entry, gopark)
		if err != nil || len(rets) == 0 || (fn.what == atPark && len(parks) == 0) {
			errs = append(errs, fmt.Errorf("%s: no return or no call to runtime.gopark found: %v", fn.fn, err))
			continue
		}
		g := goFunc{kind: fn.kind, what: fn.what, entry: sym.Entry - p.Vaddr + p.Off}
		for _, r := range rets {
			g.rets = append(g.rets, g.entry+r)
		}
		for i := range parks {
			g.parks, g.resumes = append(g.parks, g.entry+parks[i]), append(g.resumes, g.entry+resumes[i])
		}
		e.funcs = append(e.funcs, g)
	}
	if len(e.funcs) == 0 {
		return nil, errors.Join(errs...)
	}
	return e, errors.Join(errs...)
}

// segment is the PT_LOAD segment holding the addresses [start, end).
func (e *goExe) segment(start, end uint64) *elf.Prog {
	for _, p := range e.loads {
		if start >= p.Vaddr && end <= p.Vaddr+p.Filesz {
			return p
		}
	}
	return nil
}

func (e *goExe) has(kind int) bool {
	for _, f := range e.funcs {
		if f.kind == kind {
			return true
		}
	}
	return false
}

// bias is what the process added to the executable's addresses (0 unless PIE): from the first
// mapping of the file (inode ino) in /proc/<pid>/maps, whose file offset a segment places at a
// known address.
func (e *goExe) bias(maps string, ino uint64) (uint64, bool) {
	for _, l := range strings.Split(maps, "\n") {
		f := strings.Fields(l) // start-end perms offset dev inode path
		if len(f) < 6 || f[4] != strconv.FormatUint(ino, 10) {
			continue
		}
		lo, _, _ := strings.Cut(f[0], "-")
		start, err1 := strconv.ParseUint(lo, 16, 64)
		off, err2 := strconv.ParseUint(f[2], 16, 64)
		if err1 != nil || err2 != nil {
			return 0, false
		}
		for _, p := range e.loads {
			if off >= p.Off && off < p.Off+p.Filesz {
				return start - (p.Vaddr + off - p.Off), true
			}
		}
	}
	return 0, false
}

// textStart is the address the line table's offsets count from (runtime.text). It is not the start of
// .text in cgo and externally linked binaries (dockerd: 0x120 further), so it is read, in this order,
// from the symbol, the line table's header (Go 1.18-1.25) or the module data (Go 1.26+, as the
// profiler reads it: elfgopclntab.go).
func textStart(f *elf.File, pcln []byte) uint64 {
	if syms, err := f.Symbols(); err == nil {
		for _, s := range syms {
			if s.Name == "runtime.text" {
				return s.Value
			}
		}
	}
	if len(pcln) >= 32 && binary.LittleEndian.Uint32(pcln) >= 0xfffffff0 { // Go 1.18+ header: textStart at 24
		if v := binary.LittleEndian.Uint64(pcln[24:]); v != 0 {
			return v
		}
	}
	if m := f.Section(".go.module"); m != nil {
		var b [8]byte
		if _, err := m.ReadAt(b[:], 22*8); err == nil && binary.LittleEndian.Uint64(b[:]) != 0 {
			return binary.LittleEndian.Uint64(b[:])
		}
	}
	return f.Section(".text").Addr
}

// goEntry: code opens with Go's stack-bound check, as every probed function does (register ABI: g in
// R28 on arm64, R14 on amd64 from Go 1.17; stackguard0 at 16, or stackguard1 at 24 in functions that run
// on the system stack). Anything else was read at a wrong address: a probe there could sit inside an
// instruction.
func goEntry(m elf.Machine, code []byte) bool {
	switch m {
	case elf.EM_AARCH64: // MOVD 16(R28), R16 or MOVD 24(R28), R16
		return len(code) >= 4 && (binary.LittleEndian.Uint32(code) == 0xf9400b90 || binary.LittleEndian.Uint32(code) == 0xf9400f90)
	case elf.EM_X86_64: // CMPQ SP, 0x10(R14), or LEAQ -n(SP), R12 then CMPQ R12, 0x10(R14); or 0x18(R14)
		for _, d := range []byte{0x10, 0x18} {
			if i := bytes.Index(code[:min(len(code), 16)], []byte{0x3b, 0x66, d}); i > 0 && (code[i-1] == 0x49 || code[i-1] == 0x4d) {
				return true
			}
		}
	}
	return false
}

// scanCode lists the offsets of the RET instructions in one function's machine code (at address addr),
// and of its direct calls to address target (0: none) with the offset of the instruction after each.
func scanCode(m elf.Machine, code []byte, addr, target uint64) (rets, calls, after []uint64, err error) {
	switch m {
	case elf.EM_AARCH64: // fixed 4-byte instructions; Go's RET is "ret x30"
		for i := 0; i+4 <= len(code); i += 4 {
			in := binary.LittleEndian.Uint32(code[i:])
			if in == 0xd65f03c0 {
				rets = append(rets, uint64(i))
			} else if in&0xfc000000 == 0x94000000 && target != 0 && addr+uint64(i)+uint64(int64(int32(in<<6)>>6)*4) == target { // BL imm26
				calls, after = append(calls, uint64(i)), append(after, uint64(i+4))
			}
		}
	case elf.EM_X86_64:
		for i := 0; i < len(code); {
			in, err := x86asm.Decode(code[i:], 64)
			if err != nil { // a wrong guess could put a probe inside an instruction: attach nothing
				return nil, nil, nil, fmt.Errorf("decode at +%d: %w", i, err)
			}
			if in.Op == x86asm.RET {
				rets = append(rets, uint64(i))
			} else if rel, ok := in.Args[0].(x86asm.Rel); ok && in.Op == x86asm.CALL && target != 0 && addr+uint64(i+in.Len)+uint64(int64(rel)) == target {
				calls, after = append(calls, uint64(i)), append(after, uint64(i+in.Len))
			}
			i += in.Len
		}
	default:
		return nil, nil, nil, fmt.Errorf("machine %v not supported", m)
	}
	return rets, calls, after, nil
}

// frames names a call's stack. Every address but the first is a return address: the call is the
// instruction before it. The first, an address inside the probed function, is named by the function's
// entry, so that all its calls share one frame.
func (e *goExe) frames(ips []uint64, bias uint64) []frame {
	out := make([]frame, 0, len(ips))
	for i, ip := range ips {
		pc := ip - bias
		if i > 0 {
			pc--
		} else if fn := e.tab.PCToFunc(pc); fn != nil {
			pc = fn.Entry
		}
		f, ok := e.names[pc]
		if !ok {
			if file, line, fn := e.tab.PCToLine(pc); fn != nil {
				f = frame{Fn: fn.Name, File: file, Line: int64(line)}
			} else {
				f = frame{Fn: fmt.Sprintf("0x%x", pc)}
			}
			e.names[pc] = f
		}
		out = append(out, f)
	}
	return out
}

// httpPort is the destination port of a request URL's scheme and host ("host", "host:port",
// "[::1]:port"); 0 if unknown.
func httpPort(scheme, host string) uint16 {
	if _, p, err := net.SplitHostPort(host); err == nil {
		n, _ := strconv.ParseUint(p, 10, 16)
		return uint16(n)
	}
	switch scheme {
	case "http":
		return 80
	case "https":
		return 443
	}
	return 0
}

type grpcProc struct {
	exe  *goExe
	key  seriesKey
	bias uint64
}

// grpcProbe times the calls and waits of fns in Go executables (gRPC unary calls, gRPC stream receives,
// HTTP requests, mutex and channel waits, GC pauses), with the goroutine's stack, and hands each to
// onCall with its kind name in k.Proto (and, for HTTP, the URL's port; a GC pause has no frames). It
// attaches to every executable that has one of fns (needs uprobe_multi: kernel 6.6).
type grpcProbe struct {
	fns    []goProbeFn
	objs   grpcObjects
	rd     *ringbuf.Reader
	onCall func(k seriesKey, fs []frame, dur uint64)
	mu     sync.Mutex
	links  map[string]link.Link // by fileID
	exes   map[string]*goExe    // by fileID; nil: searched, nothing to probe
	procs  map[uint32]grpcProc
}

func newGrpcProbe(fns []goProbeFn, onCall func(seriesKey, []frame, uint64)) (*grpcProbe, error) {
	g := &grpcProbe{fns: fns, onCall: onCall, links: map[string]link.Link{}, exes: map[string]*goExe{}, procs: map[uint32]grpcProc{}}
	spec, err := loadGrpc()
	if err != nil {
		return nil, err
	}
	if err := spec.Variables["self_pid"].Set(uint32(os.Getpid())); err != nil {
		return nil, err
	}
	if err := spec.LoadAndAssign(&g.objs, nil); err != nil {
		return nil, fmt.Errorf("load grpc: %w", err)
	}
	if g.rd, err = ringbuf.NewReader(g.objs.Events); err != nil {
		g.objs.Close()
		return nil, err
	}
	go g.read()
	return g, nil
}

func (g *grpcProbe) Close() error {
	g.mu.Lock()
	defer g.mu.Unlock()
	errs := []error{g.rd.Close()}
	for _, l := range g.links {
		errs = append(errs, l.Close())
	}
	return errors.Join(append(errs, g.objs.Close())...)
}

func (g *grpcProbe) read() {
	for {
		rec, err := g.rd.Read()
		if err != nil {
			if !errors.Is(err, ringbuf.ErrClosed) {
				logf("grpc: ringbuf: %v", err)
			}
			return
		}
		var c grpcCall
		raw := make([]byte, binary.Size(c)) // the record ends after the frames in use
		copy(raw, rec.RawSample)
		if binary.Read(bytes.NewReader(raw), binary.LittleEndian, &c) != nil {
			continue
		}
		p, ok := g.proc(c.Pid)
		if !ok || (c.N == 0 && c.Kind != kindGC) {
			continue
		}
		k := p.key
		k.Proto = kindNames[min(int(c.Kind), len(kindNames)-1)]
		if c.Kind == kindHTTP {
			k.DPort = httpPort(string(bytes.TrimRight(c.Scheme[:], "\x00")), string(c.Host[:min(int(c.HostLen), len(c.Host))]))
		}
		g.onCall(k, p.exe.frames(c.Ip[:min(int(c.N), len(c.Ip))], p.bias), c.Dur)
	}
}

// proc returns the executable and labels of a process, cached until it exits.
func (g *grpcProbe) proc(pid uint32) (grpcProc, bool) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if p, ok := g.procs[pid]; ok {
		return p, true
	}
	ps := strconv.Itoa(int(pid))
	e := g.exes[fileID(ps)]
	if e == nil {
		return grpcProc{}, false
	}
	comm, _ := os.ReadFile("/proc/" + ps + "/comm")
	meta := process.New(libpf.PID(pid), libpf.PID(pid)).GetProcessMeta(nil)
	p := grpcProc{exe: e, key: seriesKey{Comm: strings.TrimSpace(string(comm)), Container: meta.ContainerID.String(), PID: int64(pid)}}
	if e.pie { // the stack holds run-time addresses; the line table, the file's
		var st syscall.Stat_t
		maps, err := os.ReadFile("/proc/" + ps + "/maps")
		if err != nil || syscall.Stat("/proc/"+ps+"/exe", &st) != nil {
			return grpcProc{}, false
		}
		var ok bool
		if p.bias, ok = e.bias(string(maps), st.Ino); !ok {
			logf("grpc: pid %d: executable not found in /proc/%d/maps", pid, pid)
			return grpcProc{}, false
		}
	}
	g.procs[pid] = p
	return p, true
}

// timesHTTP: the HTTP requests of process pid are timed per caller (its executable has the probe).
func (g *grpcProbe) timesHTTP(pid uint32) bool {
	p, ok := g.proc(pid)
	return ok && p.exe.has(kindHTTP)
}

// scan attaches to executables not searched yet and forgets processes that exited and files no
// process runs any more (as callCounter.scan does).
func (g *grpcProbe) scan() {
	self := strconv.Itoa(os.Getpid())
	live, pids, todo := map[string]bool{}, map[uint32]bool{}, map[string]string{}
	dirs, _ := filepath.Glob("/proc/[0-9]*")
	g.mu.Lock()
	for _, d := range dirs {
		ps := filepath.Base(d)
		id := fileID(ps)
		if ps == self || id == "" {
			continue
		}
		n, _ := strconv.Atoi(ps)
		live[id], pids[uint32(n)] = true, true
		if _, done := g.exes[id]; !done {
			todo[id] = d + "/exe"
		}
	}
	g.mu.Unlock()
	// Reading a large executable's line table takes seconds: the lock would stop read() meanwhile, and the
	// ring buffer would overflow. Only this goroutine writes exes and links.
	for id, exe := range todo {
		e, l := g.attach(exe, id)
		g.mu.Lock()
		g.exes[id] = e
		if l != nil {
			g.links[id] = l
		}
		g.mu.Unlock()
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	for id, l := range g.links {
		if !live[id] {
			_ = l.Close()
			delete(g.links, id)
		}
	}
	for id := range g.exes {
		if !live[id] {
			delete(g.exes, id) // search it again if a process runs it later
		}
	}
	for pid := range g.procs {
		if !pids[pid] {
			delete(g.procs, pid)
		}
	}
}

// attach probes the goFuncs in one executable. nil, nil: nothing to probe.
func (g *grpcProbe) attach(exe, id string) (*goExe, link.Link) {
	e, err := readGoExe(exe, g.fns)
	if err != nil {
		logf("grpc: %s: %v", exe, err)
	}
	if e == nil {
		return nil, nil
	}
	ex, err := link.OpenExecutable(exe)
	if err != nil {
		logf("grpc: open %s: %v", exe, err)
		return nil, nil
	}
	var addrs, cookies []uint64
	add := func(at []uint64, role uint64, kind int) { // role: ROLE_ in grpc.bpf.c
		for _, a := range at {
			addrs, cookies = append(addrs, a), append(cookies, uint64(kind)<<2|role)
		}
	}
	for _, f := range e.funcs {
		switch f.what {
		case atCall:
			add([]uint64{f.entry}, 0, f.kind)
			add(f.rets, 1, f.kind)
		case atEntry:
			add([]uint64{f.entry}, 0, f.kind)
		case atRet:
			add(f.rets, 1, f.kind)
		case atPark:
			add(f.parks, 2, f.kind)
			add(f.resumes, 3, f.kind)
		}
	}
	l, err := ex.UprobeMulti(nil, g.objs.GoCall, &link.UprobeMultiOptions{Addresses: addrs, Cookies: cookies})
	if err != nil {
		logf("grpc: attach %s: %v", exe, err)
		return nil, nil
	}
	var what []string
	for _, f := range e.funcs {
		if n := kindNames[f.kind]; !slices.Contains(what, n) {
			what = append(what, n)
		}
	}
	logf("grpc: timing %s in %s (file %s)", strings.Join(what, ", "), exe, id)
	return e, l
}
