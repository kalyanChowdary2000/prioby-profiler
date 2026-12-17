package main

import (
	"bytes"
	"debug/elf"
	"debug/gosym"
	"encoding/binary"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"

	"github.com/cilium/ebpf/link"
	"github.com/cilium/ebpf/ringbuf"
	"golang.org/x/arch/x86/x86asm"

	"go.opentelemetry.io/ebpf-profiler/libpf"
	"go.opentelemetry.io/ebpf-profiler/process"
)

//go:generate go tool bpf2go -target amd64,arm64 -cc clang grpc bpf/grpc.bpf.c -- -Ibpf -O2 -g

// grpcInvoke: every unary gRPC call of a Go client goes through it (the generated stubs call it through
// an interface, so it is never inlined into them).
const grpcInvoke = "google.golang.org/grpc.(*ClientConn).Invoke"

// goExe is what the probe needs from one Go executable.
type goExe struct {
	tab   *gosym.Table
	entry uint64   // file offset of the function's first instruction
	rets  []uint64 // file offsets of its RET instructions
}

// readGoExe finds fn in a Go executable through its line table (.gopclntab), which stripped
// binaries (-ldflags "-s -w") keep. nil, nil: not a Go executable, or no such function.
// shortcut: position-dependent executables only (Go's default on Linux); a PIE needs the load
// address from /proc/<pid>/maps for naming frames. Upgrade when a user runs Go as PIE.
func readGoExe(path, fn string) (*goExe, error) {
	f, err := elf.Open(path)
	if err != nil {
		return nil, nil
	}
	defer f.Close()
	pcln, text := f.Section(".gopclntab"), f.Section(".text")
	if pcln == nil || text == nil || f.Type != elf.ET_EXEC {
		return nil, nil
	}
	data, err := pcln.Data()
	if err != nil {
		return nil, err
	}
	tab, err := gosym.NewTable(nil, gosym.NewLineTable(data, text.Addr))
	if err != nil {
		return nil, err
	}
	sym := tab.LookupFunc(fn)
	if sym == nil {
		return nil, nil
	}
	for _, p := range f.Progs {
		if p.Type != elf.PT_LOAD || sym.Entry < p.Vaddr || sym.End > p.Vaddr+p.Filesz {
			continue
		}
		code := make([]byte, sym.End-sym.Entry)
		if _, err := p.ReadAt(code, int64(sym.Entry-p.Vaddr)); err != nil {
			return nil, err
		}
		rets, err := retOffsets(f.Machine, code)
		if err != nil || len(rets) == 0 {
			return nil, fmt.Errorf("%s: no return found: %v", fn, err)
		}
		e := &goExe{tab: tab, entry: sym.Entry - p.Vaddr + p.Off}
		for _, r := range rets {
			e.rets = append(e.rets, e.entry+r)
		}
		return e, nil
	}
	return nil, fmt.Errorf("%s: not in a loaded segment", fn)
}

// retOffsets lists the offsets of the RET instructions in one function's machine code.
func retOffsets(m elf.Machine, code []byte) ([]uint64, error) {
	var out []uint64
	switch m {
	case elf.EM_AARCH64: // fixed 4-byte instructions; Go's RET is "ret x30"
		for i := 0; i+4 <= len(code); i += 4 {
			if binary.LittleEndian.Uint32(code[i:]) == 0xd65f03c0 {
				out = append(out, uint64(i))
			}
		}
	case elf.EM_X86_64:
		for i := 0; i < len(code); {
			in, err := x86asm.Decode(code[i:], 64)
			if err != nil { // a wrong guess could put a probe inside an instruction: attach nothing
				return nil, fmt.Errorf("decode at +%d: %w", i, err)
			}
			if in.Op == x86asm.RET {
				out = append(out, uint64(i))
			}
			i += in.Len
		}
	default:
		return nil, fmt.Errorf("machine %v not supported", m)
	}
	return out, nil
}

// frames names a call's stack. Every address but the first is a return address: the call is the
// instruction before it.
func (e *goExe) frames(ips []uint64) []frame {
	out := make([]frame, 0, len(ips))
	for i, pc := range ips {
		if i > 0 {
			pc--
		}
		if file, line, fn := e.tab.PCToLine(pc); fn != nil {
			out = append(out, frame{Fn: fn.Name, File: file, Line: int64(line)})
		} else {
			out = append(out, frame{Fn: fmt.Sprintf("0x%x", ips[i])})
		}
	}
	return out
}

type grpcProc struct {
	exe *goExe
	key seriesKey
}

// grpcProbe times unary gRPC calls of Go clients, with the calling goroutine's stack, and hands each
// call to onCall. It attaches to every executable that has grpcInvoke (needs uprobe_multi: kernel 6.6).
type grpcProbe struct {
	objs   grpcObjects
	rd     *ringbuf.Reader
	onCall func(k seriesKey, fs []frame, dur uint64)
	mu     sync.Mutex
	links  map[string]link.Link // by fileID
	exes   map[string]*goExe    // by fileID; nil: searched, nothing to probe
	procs  map[uint32]grpcProc
}

func newGrpcProbe(onCall func(seriesKey, []frame, uint64)) (*grpcProbe, error) {
	g := &grpcProbe{onCall: onCall, links: map[string]link.Link{}, exes: map[string]*goExe{}, procs: map[uint32]grpcProc{}}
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
		if binary.Read(bytes.NewReader(rec.RawSample), binary.LittleEndian, &c) != nil {
			continue
		}
		p, ok := g.proc(c.Pid)
		if !ok || c.N == 0 {
			continue
		}
		g.onCall(p.key, p.exe.frames(c.Ip[:min(int(c.N), len(c.Ip))]), c.Start)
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
	g.procs[pid] = p
	return p, true
}

// scan attaches to executables not searched yet and forgets processes that exited and files no
// process runs any more (as callCounter.scan does).
func (g *grpcProbe) scan() {
	g.mu.Lock()
	defer g.mu.Unlock()
	self := strconv.Itoa(os.Getpid())
	live, pids := map[string]bool{}, map[uint32]bool{}
	dirs, _ := filepath.Glob("/proc/[0-9]*")
	for _, d := range dirs {
		ps := filepath.Base(d)
		id := fileID(ps)
		if ps == self || id == "" {
			continue
		}
		n, _ := strconv.Atoi(ps)
		live[id], pids[uint32(n)] = true, true
		if _, done := g.exes[id]; done {
			continue
		}
		exe := d + "/exe"
		e, err := readGoExe(exe, grpcInvoke)
		g.exes[id] = nil
		if err != nil {
			logf("grpc: %s: %v", exe, err)
		}
		if e == nil {
			continue
		}
		ex, err := link.OpenExecutable(exe)
		if err != nil {
			logf("grpc: open %s: %v", exe, err)
			continue
		}
		addrs, cookies := []uint64{e.entry}, []uint64{0}
		for _, r := range e.rets {
			addrs, cookies = append(addrs, r), append(cookies, 1)
		}
		l, err := ex.UprobeMulti(nil, g.objs.GrpcInvoke, &link.UprobeMultiOptions{Addresses: addrs, Cookies: cookies})
		if err != nil {
			logf("grpc: attach %s: %v", exe, err)
			continue
		}
		g.links[id], g.exes[id] = l, e
		logf("grpc: timing gRPC calls in %s (file %s, %d returns)", exe, id, len(e.rets))
	}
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
