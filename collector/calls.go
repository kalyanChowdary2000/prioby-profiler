package main

import (
	"debug/elf"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/cilium/ebpf"
	"github.com/cilium/ebpf/link"

	"go.opentelemetry.io/ebpf-profiler/libpf"
	"go.opentelemetry.io/ebpf-profiler/process"
)

//go:generate go tool bpf2go -target amd64,arm64 -cc clang calls bpf/calls.bpf.c -- -Ibpf -O2 -g

// callKey mirrors struct call_key in bpf/calls.bpf.c.
type callKey struct{ PID, Fn uint32 }

// callCounter (plan P3) counts calls of named native functions with a uprobe on each
// function's entry, in every executable that has the symbol: one uprobe_multi link per file
// (single perf-event uprobes needed CAP_SYS_ADMIN on the lab kernel; this needs none). It writes
// prioby_calls profiles: one frame, named as in -calls (so a stack filter joins them with the
// agent's CPU profile), labels comm, pid, container_id.
type callCounter struct {
	mu    sync.Mutex // scan (its own goroutine) and Close
	names []string
	objs  callsObjects
	links map[string]link.Link // by fileID: one link per real file
	seen  map[string]bool      // files already searched (fileID)
	last  map[callKey]uint64   // map value at the previous flush
	agg   *agg
	found []bool // per name: seen in some executable
	told  bool   // names never found were reported once
}

func newCallCounter(names []string) (*callCounter, error) {
	c := &callCounter{names: names, links: map[string]link.Link{}, seen: map[string]bool{}, last: map[callKey]uint64{}, agg: newAgg("prioby_calls", "calls", "count"), found: make([]bool, len(names))}
	spec, err := loadCalls()
	if err != nil {
		return nil, fmt.Errorf("load calls: %w", err)
	}
	sizeMaps(spec)
	if err := spec.LoadAndAssign(&c.objs, nil); err != nil {
		return nil, fmt.Errorf("load calls: %w", err)
	}
	return c, nil
}

func (c *callCounter) Close() error {
	c.mu.Lock()
	defer c.mu.Unlock()
	var errs []error
	for _, l := range c.links {
		errs = append(errs, l.Close())
	}
	return errors.Join(append(errs, c.objs.Close())...)
}

// fileID identifies the file a process runs as the kernel's uprobes see it: the real inode under
// overlayfs, which containers of one image share. stat on /proc/<pid>/exe shows each container's
// own overlay device (lab: 00:79 and 00:47 for one node binary) but the real inode number, so the
// device is left out: keying on (dev, inode) attached twice and counted every call twice.
// Size and mtime guard against equal inode numbers on different file systems.
func fileID(pid string) string {
	var st syscall.Stat_t
	if syscall.Stat("/proc/"+pid+"/exe", &st) != nil { // kernel thread or gone
		return ""
	}
	return fmt.Sprintf("ino %d size %d mtime %d", st.Ino, st.Size, st.Mtim.Nano())
}

// scan attaches to files not searched yet and detaches from files no process runs any more.
// Uprobes sit on the file, so one link counts every process that runs it, now and later.
func (c *callCounter) scan() {
	c.mu.Lock()
	defer c.mu.Unlock()
	self := strconv.Itoa(os.Getpid())
	live := map[string]bool{}
	dirs, _ := filepath.Glob("/proc/[0-9]*")
	for _, d := range dirs {
		pid := filepath.Base(d)
		if pid == self {
			continue
		}
		id := fileID(pid)
		if id == "" {
			continue
		}
		live[id] = true
		if c.seen[id] {
			continue
		}
		c.seen[id] = true
		exe := d + "/exe"
		syms := matchSymbols(exe, c.names)
		if len(syms) == 0 {
			continue
		}
		ex, err := link.OpenExecutable(exe)
		if err != nil {
			logf("calls: open %s: %v", exe, err)
			continue
		}
		var names []string
		var cookies []uint64
		for sym, i := range syms {
			names = append(names, sym)
			cookies = append(cookies, uint64(i))
		}
		l, err := ex.UprobeMulti(names, c.objs.CallEnter, &link.UprobeMultiOptions{Cookies: cookies})
		if err != nil {
			logf("calls: attach %v in %s: %v", names, exe, err)
			continue
		}
		c.links[id] = l
		for _, i := range syms {
			c.found[i] = true
		}
		logf("calls: counting %v in %s (file %s)", names, exe, id)
	}
	if !c.told {
		c.told = true
		for i, ok := range c.found {
			if !ok {
				logf("calls: no running program has a function %q yet; counting starts when one does (use the name Parca shows; small functions may be inlined and have no symbol)", c.names[i])
			}
		}
	}
	for id, l := range c.links {
		if !live[id] {
			_ = l.Close()
			delete(c.links, id)
			delete(c.seen, id) // search it again if a process runs it later
			logf("calls: detached from file %s (no process runs it)", id)
		}
	}
}

// flush adds the calls since the last flush to the aggregate and returns its profiles.
func (c *callCounter) flush(start time.Time, dur time.Duration) []series {
	now := map[callKey]uint64{}
	var k callKey
	var per []uint64
	it := c.objs.Calls.Iterate()
	for it.Next(&k, &per) {
		var n uint64
		for _, v := range per {
			n += v
		}
		now[k] = n
	}
	if err := it.Err(); err != nil && !errors.Is(err, ebpf.ErrIterationAborted) {
		logf("calls: read map: %v", err)
	}
	for k, d := range callDeltas(c.last, now) {
		if int(k.Fn) < len(c.names) {
			c.agg.add(procs.key(k.PID), []frame{{Fn: c.names[k.Fn]}}, int64(d))
		}
	}
	c.last = now // keys gone from the map (evicted, or the process exited) are dropped here
	return c.agg.flush(start, dur)
}

// callDeltas: the calls since last per key, none for a key with no new calls; a count below last was
// evicted and counted again from 0, so all of it is new.
func callDeltas(last, now map[callKey]uint64) map[callKey]uint64 {
	out := map[callKey]uint64{}
	for k, n := range now {
		d := n - last[k]
		if n < last[k] {
			d = n
		}
		if d > 0 {
			out[k] = d
		}
	}
	return out
}

// procs keeps procKey per PID from a process's first event not unwound until the flush after it exits, so a
// process that exits before the flush keeps its comm and container labels.
var procs = &procCache{m: map[uint32]seriesKey{}}

type procCache struct {
	mu sync.Mutex
	m  map[uint32]seriesKey
}

// warm reads /proc for pid once, while the process is still there.
func (c *procCache) warm(pid uint32) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if _, ok := c.m[pid]; !ok {
		c.m[pid] = procKey(pid)
	}
}

// key is the cached procKey of pid, else read now.
func (c *procCache) key(pid uint32) seriesKey {
	c.mu.Lock()
	k, ok := c.m[pid]
	c.mu.Unlock()
	if ok {
		return k
	}
	return procKey(pid)
}

// forget drops the processes that have exited, exec'd another program or whose PID was reused (comm changed), so a
// live process is read again; called after each flush.
// shortcut: a PID reused with the same comm within one window keeps the old process's container until the next flush.
func (c *procCache) forget() {
	c.mu.Lock()
	defer c.mu.Unlock()
	for pid, k := range c.m {
		if comm, err := os.ReadFile(fmt.Sprintf("/proc/%d/comm", pid)); err != nil || strings.TrimSpace(string(comm)) != k.Comm {
			delete(c.m, pid)
		}
	}
}

// procKey: the series of a process counted in a map, without a trace from the tracer.
func procKey(pid uint32) seriesKey {
	comm, _ := os.ReadFile(fmt.Sprintf("/proc/%d/comm", pid))
	meta := process.New(libpf.PID(pid), libpf.PID(pid)).GetProcessMeta(nil)
	return seriesKey{Comm: strings.TrimSpace(string(comm)), Container: meta.ContainerID.String(), PID: int64(pid)}
}

var (
	rustHash   = regexp.MustCompile(`17h[0-9a-f]{16}E$`) // legacy mangling: _ZN <path> 17h<hash> E
	llvmSuffix = regexp.MustCompile(`\.llvm\.\d+$`)
)

// symbolMatches: name as Parca shows it. The exact ELF symbol (C; Go: main.scoreOrders), or
// the last path element of a plain Rust function (score_orders), legacy or v0 mangling.
// Generic Rust functions (many instances, _RIN...) are not matched.
func symbolMatches(sym, name string) bool {
	if sym == name {
		return true
	}
	sym = llvmSuffix.ReplaceAllString(sym, "")
	switch {
	case strings.HasPrefix(sym, "_ZN") && rustHash.MatchString(sym):
		return endsWithIdent(rustHash.ReplaceAllString(sym, ""), name)
	case strings.HasPrefix(sym, "_RNv"):
		return endsWithIdent(sym, name)
	}
	return false
}

// endsWithIdent: s ends with the mangled identifier <len><name>, not part of a longer length.
func endsWithIdent(s, name string) bool {
	tail := strconv.Itoa(len(name)) + name
	if !strings.HasSuffix(s, tail) {
		return false
	}
	b := s[:len(s)-len(tail)]
	return b != "" && (b[len(b)-1] < '0' || b[len(b)-1] > '9')
}

// matchSymbols returns the ELF function symbols in exe that match names, with the
// index of the name each one matches (first symbol per name).
func matchSymbols(exe string, names []string) map[string]int {
	f, err := elf.Open(exe)
	if err != nil {
		return nil
	}
	defer f.Close()
	syms, _ := f.Symbols()
	dyn, _ := f.DynamicSymbols()
	out := map[string]int{}
	done := make([]bool, len(names))
	for _, s := range append(syms, dyn...) {
		if elf.ST_TYPE(s.Info) != elf.STT_FUNC || s.Value == 0 {
			continue
		}
		for i, n := range names {
			if !done[i] && symbolMatches(s.Name, n) {
				out[s.Name] = i
				done[i] = true
			}
		}
	}
	return out
}
