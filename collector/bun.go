package main

import (
	"debug/elf"
	"encoding/binary"
	"errors"
	"fmt"
	"maps"
	"os"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
	"unsafe"

	"github.com/cilium/ebpf"
	"github.com/cilium/ebpf/ringbuf"
	"golang.org/x/sys/unix"

	"go.opentelemetry.io/ebpf-profiler/libpf"
	"go.opentelemetry.io/ebpf-profiler/libpf/pfelf"
	"go.opentelemetry.io/ebpf-profiler/times"
)

// bunNamer gives the CPU samples of Bun processes their JavaScript functions, which the profiler has no unwinder for. bpf/cpu.bpf.c
// walks the frames at each sample, jsc.go reads from the process what they are.
type bunNamer struct {
	mu      sync.Mutex
	procs   map[uint32]*bunProc   // nil value: not Bun
	exes    map[string]*bunExe    // by file; nil: not Bun
	pids    *ebpf.Map             // buns
	rd      *ringbuf.Reader       // bun_samples
	faster  *ebpf.Program         // learn
	quick   []bunStack            // its samples
	waiting map[uint32][]bunStack // by CPU: read, their sample is not here yet
	waits   *bunWaits             // nil: network calls are not followed
}

// bunNames is there once the CPU is sampled.
var bunNames atomic.Pointer[bunNamer]

// bunExe is a program with Bun's engine in it.
type bunExe struct {
	settings span // of the engine: addresses in the file
	loads    []elf.ProgHeader
	offsets  *jscOffsets // once found in one process: the same in all
	enter    uint64      // where native code enters JavaScript, in the file; 0: not seen yet
}

type bunProc struct {
	jscProc
	exe      *bunExe
	settings span
	bias     uint64 // of its addresses to those in the file
	ready    bool
	seen     map[[2]uint64]bool // block and function object of the frames so far
	next     int                // how many of them to try with
	tries    int
	lost     int // samples in a row whose frames are no functions any more
	since    time.Time
	spent    time.Duration // on its names
}

// bunStack mirrors struct bun_sample in bpf/cpu.bpf.c.
type bunStack struct {
	at     int64 // unix ns
	lr     uint64
	pid    uint32
	frames []bunFrame
}

type bunFrame struct {
	PC, Block, Callee, Args uint64
	Exec, Provider          uint64
	Start, End              uint32
	JIT                     uint64
}

const bunFrameSize = 64

func newBunNamer(pids, samples *ebpf.Map, faster *ebpf.Program) (*bunNamer, error) {
	rd, err := ringbuf.NewReader(samples)
	if err != nil {
		return nil, err
	}
	rd.SetDeadline(time.Unix(1, 0)) // never block (readRing)
	return &bunNamer{procs: map[uint32]*bunProc{}, exes: map[string]*bunExe{}, pids: pids, rd: rd, faster: faster, waiting: map[uint32][]bunStack{}}, nil
}

// started: the process runs a new program, maybe the same one again (bun --watch): nothing known of its memory is right any more.
func (b *bunNamer) started(pid uint32) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.drop(pid)
}

func (b *bunNamer) drop(pid uint32) {
	if b.procs[pid] != nil {
		_ = b.pids.Delete(pid)
		if b.waits != nil {
			b.waits.left(pid)
		}
	}
	delete(b.procs, pid)
}

// forget drops the processes that have ended.
func (b *bunNamer) forget() {
	b.mu.Lock()
	defer b.mu.Unlock()
	files := map[*bunExe]bool{}
	for pid, p := range b.procs {
		if procGone(pid) {
			b.drop(pid)
		} else if p != nil {
			files[p.exe] = true
		}
	}
	for id, e := range b.exes {
		if e == nil || !files[e] {
			if b.waits != nil && b.waits.hooks[e] != nil {
				b.waits.hooks[e].close()
				delete(b.waits.hooks, e)
			}
			delete(b.exes, id)
		}
	}
}

// proc is what is known of a process, looked up once; nil: it does not run Bun.
func (b *bunNamer) proc(pid uint32) *bunProc {
	p, ok := b.procs[pid]
	if ok {
		return p
	}
	var st syscall.Stat_t
	path := fmt.Sprintf("/proc/%d/exe", pid)
	if syscall.Stat(path, &st) != nil {
		return nil
	}
	id := statID(&st)
	e, ok := b.exes[id]
	if !ok {
		_ = pfelf.Guard(func() (err error) { e, err = readBunExe(path); return err })
		b.exes[id] = e
	}
	if e != nil {
		p = &bunProc{exe: e, next: 2, seen: map[[2]uint64]bool{}, since: time.Now()}
		p.jscProc = jscProc{jscMem: jscMem{pid: int(pid)}, fns: map[jsKey]*jsFunc{}, files: map[jsText]*jsFile{}, snaps: map[jsCode]*compiled{}}
		text, err := os.ReadFile(fmt.Sprintf("/proc/%d/maps", pid))
		if err != nil || !p.place(string(text), st.Ino) {
			return nil // it has just begun
		}
		if b.pids.Put(pid, cpuBun{}) != nil { // from now on its frames are sent
			p = nil
		} else {
			go b.quicken(pid, p)
		}
	}
	b.procs[pid] = p
	return p
}

// quicken samples the main thread of p more often until its functions are known: 19 times a second, one that does little is hardly
// ever seen at work. It costs only while that thread runs.
func (b *bunNamer) quicken(pid uint32, p *bunProc) {
	attr := unix.PerfEventAttr{Type: unix.PERF_TYPE_SOFTWARE, Config: unix.PERF_COUNT_SW_CPU_CLOCK, Sample: 499, Bits: unix.PerfBitFreq | unix.PerfBitDisabled}
	attr.Size = uint32(unsafe.Sizeof(attr))
	fd, err := unix.PerfEventOpen(&attr, int(pid), -1, -1, unix.PERF_FLAG_FD_CLOEXEC)
	if err == nil {
		defer unix.Close(fd)
		err = errors.Join(unix.IoctlSetInt(fd, unix.PERF_EVENT_IOC_SET_BPF, b.faster.FD()), unix.IoctlSetInt(fd, unix.PERF_EVENT_IOC_ENABLE, 0))
	}
	if err != nil {
		if !procGone(pid) {
			logf("%s: Bun, its functions get names only once it is busy: %v", exeName(strconv.Itoa(int(pid))), err)
		}
		return
	}
	for n, done := 0, false; n < 5000 && !done; {
		time.Sleep(200 * time.Millisecond)
		b.mu.Lock()
		b.read()
		for _, s := range b.quick {
			if q := b.procs[s.pid]; q != nil {
				b.with(q, func() { b.taught(q, &s) })
			}
			if s.pid == pid {
				n++
			}
		}
		b.quick = nil
		done = b.procs[pid] != p || p.ready && (p.exe.enter != 0 || b.waits == nil && time.Since(p.since) > 10*time.Second)
		b.mu.Unlock()
	}
}

// taught: p was seen at work.
func (b *bunNamer) taught(p *bunProc, s *bunStack) {
	if !p.ready {
		b.learn(p, s)
	} else if b.waits != nil {
		if b.enters(p, s); p.exe.enter != 0 {
			b.hook(p)
		}
	}
}

// readBunExe looks for the engine's settings, which have a section of their own (since Bun 1.2.x). nil: another program.
func readBunExe(path string) (*bunExe, error) {
	f, err := pfelf.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	if err := f.LoadSections(); err != nil {
		return nil, err
	}
	for _, s := range f.Sections {
		if strings.HasSuffix(s.Name, "__wtf_config") && s.Size >= 4096 && s.Size <= 1<<20 {
			e := &bunExe{settings: span{s.Addr, s.Addr + s.Size}}
			for _, p := range f.Progs {
				if p.Type == elf.PT_LOAD {
					e.loads = append(e.loads, p.ProgHeader)
				}
			}
			return e, nil
		}
	}
	return nil, nil
}

// place finds in /proc/<pid>/maps where the program (inode ino) and the functions compiled at run time are.
func (p *bunProc) place(text string, ino uint64) bool {
	for l := range strings.Lines(text) {
		f := strings.Fields(l) // start-end perms offset dev inode path
		if len(f) < 5 {
			continue
		}
		from, to, _ := strings.Cut(f[0], "-")
		lo, err1 := strconv.ParseUint(from, 16, 64)
		hi, err2 := strconv.ParseUint(to, 16, 64)
		off, err3 := strconv.ParseUint(f[2], 16, 64)
		if err1 != nil || err2 != nil || err3 != nil {
			continue
		}
		switch {
		case f[4] == strconv.FormatUint(ino, 10):
			if p.jscProc.exe.lo == 0 {
				p.jscProc.exe.lo = lo
				for _, h := range p.exe.loads {
					if off >= h.Off&^0xffff && off < h.Off+h.Filesz { // a mapping begins at a page
						bias := lo - (h.Vaddr - h.Off + off)
						p.bias = bias
						p.settings = span{p.exe.settings.lo + bias, p.exe.settings.hi + bias}
						break
					}
				}
			}
			p.jscProc.exe.hi = max(p.jscProc.exe.hi, hi)
		case lo == p.jscProc.exe.hi && len(f) == 5: // its zeroed data follows without a name
			p.jscProc.exe.hi = hi
		case strings.Contains(f[1], "wx"):
			if hi-lo > p.code.hi-p.code.lo {
				p.code = span{lo, hi}
			}
		}
	}
	return p.settings.hi != 0 && p.code.hi != 0
}

// name returns the stack of a CPU sample with the JavaScript functions in it; ok: there are some. fs is the profiler's stack, which
// ends where the JavaScript begins.
func (b *bunNamer) name(pid, cpu uint32, at time.Time, fs []frame) (out []frame, ok bool) {
	b.mu.Lock()
	defer b.mu.Unlock()
	p := b.proc(pid)
	if p == nil {
		return fs, false
	}
	b.read()
	s := b.take(cpu, pid, at.UnixNano())
	if s == nil || !b.with(p, func() { out, ok = b.named(p, s, at, fs) }) || !ok {
		return fs, false
	}
	return out, true
}

// with reads from the memory of p, which is the app's and may be anything: that must not end the collector, nor keep it busy.
func (b *bunNamer) with(p *bunProc, do func()) bool {
	began := time.Now()
	if p.spent > 5*time.Second+began.Sub(p.since)/20 {
		return false
	}
	err := pfelf.Guard(func() error { do(); return nil })
	p.spent += time.Since(began)
	if err != nil {
		logf("%s: its JavaScript functions have no names: %v", exeName(strconv.Itoa(p.pid)), err)
		b.drop(uint32(p.pid))
		b.procs[uint32(p.pid)] = nil
	}
	return err == nil
}

func (b *bunNamer) named(p *bunProc, s *bunStack, at time.Time, fs []frame) (out []frame, ok bool) {
	if !p.ready && !b.learn(p, s) {
		return fs, false
	}
	if b.waits != nil {
		if b.enters(p, s); p.exe.enter != 0 {
			b.hook(p)
		}
	}
	js, native := p.stack(s, at)
	if js == nil {
		if native < 0 {
			if p.lost++; p.lost > 20 { // not seen to start anew: as after an exec
				b.drop(uint32(p.pid))
			}
		}
		return fs, false
	}
	p.lost = 0
	for _, f := range fs {
		switch f.Value().Type {
		case libpf.KernelFrame:
			out = append(out, f)
			continue
		case libpf.NativeFrame:
			if native--; native >= 0 {
				out = append(out, f)
				continue
			}
		}
		break
	}
	return append(out, js...), true
}

// read takes what the kernel has walked so far.
func (b *bunNamer) read() {
	var rec ringbuf.Record
	for b.rd.ReadInto(&rec) == nil {
		r, le := rec.RawSample, binary.LittleEndian
		if len(r) < 32 {
			continue
		}
		s := bunStack{at: times.KTime(le.Uint64(r)).UnixNano(), lr: le.Uint64(r[8:]) & addrBits, pid: le.Uint32(r[16:])}
		cpu, n := le.Uint32(r[20:]), int(le.Uint32(r[24:]))
		if len(r) < 32+n*bunFrameSize {
			continue
		}
		s.frames = make([]bunFrame, n)
		_, _ = binary.Decode(r[32:], le, s.frames)
		if cpu == 1<<32-1 {
			b.quick = append(b.quick, s)
		} else {
			b.waiting[cpu] = append(b.waiting[cpu], s)
		}
	}
}

// take is the walk that belongs to the sample of a CPU at this moment: it was made right before the profiler's.
func (b *bunNamer) take(cpu, pid uint32, at int64) *bunStack {
	const apart = 5 * int64(time.Millisecond)
	l := b.waiting[cpu]
	best := -1
	for i, s := range l {
		if d := at - s.at; s.pid == pid && d > -apart && d < apart && (best < 0 || max(d, -d) < max(at-l[best].at, l[best].at-at)) {
			best = i
		}
	}
	if best < 0 {
		b.waiting[cpu] = slices.DeleteFunc(l, func(s bunStack) bool { return at-s.at > int64(10*time.Second) })
		return nil
	}
	s := l[best]
	b.waiting[cpu] = slices.Delete(l, 0, best+1)
	return &s
}

// cell: an object of the engine can be at this address. Most frames of an idle app are native code's, with anything in these places:
// they must not crowd out the few functions. Objects are at multiples of 16, and so are the IDs of their structures.
func (p *bunProc) cell(at uint64) bool {
	if !pointer(at) || at%16 != 0 {
		return false
	}
	id := p.u32(at)
	return id != 0 && id%16 == 0
}

// learn finds the way to the functions of a new process: at once when another one runs the same program, else when the
// frames of enough different functions were seen.
func (b *bunNamer) learn(p *bunProc, s *bunStack) bool {
	for _, f := range s.frames {
		if (p.code.has(f.PC) || p.jscProc.exe.has(f.PC)) && p.cell(f.Block) && p.cell(f.Callee) && (p.base == 0 || slices.Contains(jsBlocks, p.classOf(f.Block))) {
			p.seen[[2]uint64{f.Block, f.Callee}] = true
		}
	}
	known := p.exe.offsets != nil
	if len(p.seen) < p.next {
		return false
	}
	var cells, blocks, funcs []uint64
	for k := range p.seen {
		cells, blocks, funcs = append(cells, k[0], k[1]), append(blocks, k[0]), append(funcs, k[1])
	}
	p.jscOffsets = jscOffsets{classInfo: p.classInfo}
	if p.base == 0 {
		p.classInfo = 0
	}
	if known {
		p.jscOffsets = *p.exe.offsets
	}
	began, err := time.Now(), error(nil)
	if p.base == 0 && p.findBase(p.settings, cells) < 3 { // once found it stays: later tries have few objects, but functions
		clear(p.class)
		err, p.base = fmt.Errorf("no classes in its memory"), 0
	} else if !known {
		err = p.find(p.near(blocks), p.near(funcs))
	} else if !slices.ContainsFunc(blocks, func(b uint64) bool { return slices.Contains(jsBlocks, p.classOf(b)) }) {
		err, p.base = fmt.Errorf("no functions in its memory"), 0
	}
	pid := strconv.Itoa(p.pid)
	if err != nil {
		if p.base != 0 { // from now on only functions count
			maps.DeleteFunc(p.seen, func(k [2]uint64, _ bool) bool { return !slices.Contains(jsBlocks, p.classOf(k[0])) })
		}
		if p.next = max(len(p.seen)+1, len(p.seen)*5/4-10); len(p.seen) > 1000 {
			clear(p.seen)
		}
		if p.tries++; p.tries == 30 {
			logf("%s: its JavaScript functions have no names so far: %v", exeName(pid), err)
		}
		return false
	}
	if !known {
		o := p.jscOffsets
		p.exe.offsets = &o
		logf("%s: Bun, its JavaScript functions have names (found in %v)", exeName(pid), time.Since(began).Round(time.Millisecond))
	}
	p.seen = nil
	b.show(p)
	return false // this sample was walked without them
}

// show tells the kernel programs the way to the functions of p.
func (b *bunNamer) show(p *bunProc) {
	at := cpuBun{Block: p.block, Owner: uint32(p.owner), Jit: uint32(p.jit), Source: uint32(p.source), Generator: p.generator}
	p.ready = b.pids.Put(uint32(p.pid), at) == nil
	if b.waits != nil && p.ready {
		_ = b.waits.pids.Put(uint32(p.pid), at)
	}
}

// stack is the JavaScript functions of a walk, innermost first, and how many native functions the first of them has called; nil and
// -1: there were frames like theirs, but none is a function.
func (p *bunProc) stack(s *bunStack, now time.Time) (js []frame, native int) {
	var last jsKey // of the frame before
	var lastFn *jsFunc
	first, was := true, false
	lost := false
	for i, f := range s.frames {
		lib := !p.code.has(f.PC) && !p.jscProc.exe.has(f.PC)
		if f.Exec == 0 {
			if first {
				native++
			}
			was = false
			continue
		}
		own := jsKey{f.Exec, f.Provider, f.Start, f.End}
		if p.funcOf(own, now) == nil {
			lost, was = true, false
			continue
		}
		if first && lib && i == 0 { // a function of a library without a frame of its own
			native++
		}
		in := jsStack{own}
		if f.JIT != 0 {
			if st := p.inlined(s, i, f, own, was); st != nil {
				in = st
			}
		}
		for _, k := range in {
			fn := p.funcOf(k, now)
			if fn == nil {
				continue
			}
			// an async function runs as two, its body in what made it: one function
			if lastFn != nil && fn.f == lastFn.f && k.exec != last.exec && k.provider == last.provider && k.start <= last.start && last.end <= k.end {
				last, lastFn = k, fn
				continue
			}
			js = append(js, fn.f)
			last, lastFn = k, fn
		}
		first, was = false, true
	}
	if js == nil && lost {
		return nil, -1
	}
	return js, native
}

// inlined is the functions that frame i is in, when its code is of a compiler that puts functions into each other. below: the
// frame before it, which it called, is JavaScript.
func (p *bunProc) inlined(s *bunStack, i int, f bunFrame, own jsKey, below bool) jsStack {
	k := jsCode{f.Block, f.JIT, own}
	c := p.snaps[k]
	if c == nil || c.early && p.table != exitsUnknown {
		c = p.snapshot(f.JIT, own)
		if p.kept += c.size; len(p.snaps) > 5000 || p.kept > 1<<21 { // shortcut: as for the names
			clear(p.snaps)
			p.kept = c.size
		}
		p.snaps[k] = c
	}
	var site jsStack
	if n := f.Args >> 32; n < uint64(len(c.sites)) {
		site = c.sites[n]
	}
	or := func(a, b jsStack) jsStack {
		if a != nil {
			return a
		}
		return b
	}
	switch back := f.PC - callSize; {
	case i == 0 && c.has(f.PC):
		return c.at(f.PC)
	case i == 0 && c.has(s.lr-callSize): // in native code without a frame of its own
		return c.at(s.lr - callSize)
	case i > 0 && c.has(back) && below: // a call of a JavaScript function always stores its site, one of the engine not always
		return or(site, c.at(back))
	case i > 0 && c.has(back):
		return or(c.at(back), site)
	}
	return site
}
