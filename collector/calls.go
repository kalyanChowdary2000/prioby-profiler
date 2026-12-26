package main

import (
	"debug/elf"
	"encoding/binary"
	"errors"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/cilium/ebpf/link"

	"go.opentelemetry.io/ebpf-profiler/libpf"
	"go.opentelemetry.io/ebpf-profiler/libpf/pfelf"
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
	links map[string]link.Link // by fileID: one link per real file; nil: searched, it has none
	at    map[string][]probeAt // by fileOf that: the functions found in it
	seen  map[string]time.Time // by fileOf: the last scan that found a process running it
	last  map[callKey]uint64   // map value at the previous flush
	agg   *agg
	found []atomic.Bool // per name: seen in some executable
	told  bool          // names never found were reported once
}

// missing: the names that no program seen so far has.
func (c *callCounter) missing() (out []string) {
	if c == nil {
		return nil
	}
	for i := range c.found {
		if !c.found[i].Load() {
			out = append(out, c.names[i])
		}
	}
	return out
}

func newCallCounter(names []string) (*callCounter, error) {
	c := &callCounter{names: names, links: map[string]link.Link{}, at: map[string][]probeAt{}, seen: map[string]time.Time{}, last: map[callKey]uint64{}, agg: newAgg("prioby_calls", "calls", "count"), found: make([]atomic.Bool, len(names))}
	c.agg.count = "" // the value is the count
	spec, err := loadCalls()
	if err != nil {
		return nil, fmt.Errorf("load calls: %w", err)
	}
	if err := errors.Join(fit(spec), spec.LoadAndAssign(&c.objs, nil)); err != nil {
		return nil, fmt.Errorf("load calls: %w", err)
	}
	return c, nil
}

func (c *callCounter) Close() error {
	c.mu.Lock()
	defer c.mu.Unlock()
	closeAll(slices.Collect(maps.Values(c.links))...)
	return c.objs.Close()
}

// fileID identifies the file a process runs as the kernel's uprobes see it: the real inode under
// overlayfs, which containers of one image share. stat on /proc/<pid>/exe shows each container's
// own overlay device (lab: 00:79 and 00:47 for one node binary) but the real inode number, so the
// device is left out: keying on (dev, inode) attached twice and counted every call twice.
// Size and mtime guard against equal inode numbers on different file systems.
// What else is in it: fileIDs.id.
func fileID(pid string) string { return fileIDs{}.of(pid) }

func statID(st *syscall.Stat_t) string {
	return fmt.Sprintf("ino %d size %d mtime %d", st.Ino, st.Size, st.Mtim.Nano())
}

func fdPath(f *os.File) string { return fmt.Sprintf("/proc/self/fd/%d", f.Fd()) }

// exeName names a process's executable in the log: its path in its container, and the process.
func exeName(pid string) string {
	path, _ := os.Readlink("/proc/" + pid + "/exe")
	return fmt.Sprintf("%s (pid %s)", path, pid)
}

// running: the PIDs of all processes.
func running() []string {
	pids, _ := filepath.Glob("/proc/[0-9]*")
	for i, d := range pids {
		pids[i] = filepath.Base(d)
	}
	return pids
}

// scan attaches to the files of these processes (none given: of all) that are not searched yet, and detaches from files no
// process has run for 10 minutes. Uprobes sit on the file, so one link counts every process that runs it, now and later. When the
// probes are for one process each (fileIDs.id), given ones have just started a program and get new probes.
func (c *callCounter) scan(pids ...string) {
	all := pids == nil
	if all {
		pids = running()
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	self, now, runs, ids := strconv.Itoa(os.Getpid()), time.Now(), map[string]bool{}, fileIDs{}
	for _, pid := range pids {
		id := ids.of(pid)
		if pid == self || id == "" {
			continue
		}
		runs[id], c.seen[fileOf(id)] = true, now
		if img := imageOf(id); !c.seen[img].IsZero() {
			c.seen[img] = now
		}
		l, done := c.links[id]
		if done && (all || id == fileOf(id)) {
			continue
		}
		closeAll(l) // of the program that this process ran before: see grpcProbe.started
		f, err := openExe(pid, id)
		if err == nil {
			err = c.attach(f, id, pid)
			f.Close()
		}
		if err != nil && !errors.Is(err, os.ErrNotExist) { // else it has ended
			logf("calls: %s: %v", exeName(pid), err)
		}
	}
	if !c.told {
		c.told = true
		for _, n := range c.missing() {
			logf("calls: no running program has a function %q yet; counting starts when one does (use the name Parca shows; small functions may be inlined and have no symbol)", n)
		}
	}
	if !all { // says nothing about the others
		return
	}
	closeAll(letGo(c.links, c.seen, runs, now)...)
	for file, at := range c.at {
		if c.seen[file].IsZero() {
			delete(c.at, file) // searched again if a process runs it later
			if len(at) > 0 {
				logf("calls: detached from file %s (no process runs it)", file)
			}
		}
	}
}

// exeKept: how long an executable that no process runs stays probed. A program that starts again is counted from its
// first call, not from the next scan.
const exeKept = 10 * time.Minute

// attach probes the named functions in one executable, if it has any.
func (c *callCounter) attach(f *os.File, id, pid string) error {
	c.links[id] = nil
	file := fileOf(id)
	syms, known := c.at[file]
	if !known {
		var err error
		if syms, err = matchSymbols(fdPath(f), c.names); err != nil {
			syms = nil
		}
		if c.at[file] = syms; err != nil {
			return err
		}
	}
	if len(syms) == 0 || c.links[file] != nil { // it could have a lease before: those probes are for every process
		return nil
	}
	var names []string
	at := &link.UprobeMultiOptions{}
	for _, s := range syms {
		names, at.Addresses, at.Cookies = append(names, s.sym), append(at.Addresses, s.off), append(at.Cookies, uint64(s.name))
	}
	l, err := probeExe(f, id, pid, c.objs.CallEnter, at, func() {
		c.mu.Lock()
		defer c.mu.Unlock()
		delete(c.links, id)
		delete(c.at, id)
		delete(c.seen, id)
	})
	if err != nil {
		return fmt.Errorf("attach %v: %w", names, err)
	}
	c.links[id] = l
	for _, s := range syms {
		c.found[s.name].Store(true)
	}
	if !known {
		logf("calls: counting %v in %s (file %s)", names, exeName(pid), id)
	}
	return nil
}

// flush adds the calls since the last flush to the aggregate and returns its profiles.
func (c *callCounter) flush(start time.Time, dur time.Duration) []series {
	gone := exited(c.last, func(k callKey) uint32 { return k.PID })
	now := map[callKey]uint64{}
	err := readMap(c.objs.Calls, func(k callKey, per []uint64) {
		for _, v := range per {
			now[k] += v
		}
	})
	if err != nil { // the counts only grow: the next flush adds this window's too
		logf("calls: read map: %v", err)
		return nil
	}
	for k, d := range callDeltas(c.last, now) {
		if int(k.Fn) < len(c.names) {
			c.agg.add(procs.key(k.PID), []frame{marker(c.names[k.Fn])}, int64(d))
		}
	}
	c.last = now // keys gone from the map (evicted) are dropped here
	dropKeys(c.objs.Calls, c.last, gone)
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

// procs keeps procKey per PID from a process's first event until the second flush after it exits, so a process that exits before
// the flush keeps its comm and container labels: the first flush may be too early for a call whose stack does not come (settle).
var procs = newProcCache()

func newProcCache() *procCache {
	return &procCache{m: map[uint32]seriesKey{}, exe: map[uint32]libpf.String{}, gone: map[uint32]bool{}}
}

type procCache struct {
	mu   sync.Mutex
	m    map[uint32]seriesKey
	exe  map[uint32]libpf.String // the program it ran at its last stack (runs)
	gone map[uint32]bool         // it had exited at the last flush
	see  func(container string)  // gets the container of each new process; nil: nobody asks
}

// warm reads /proc for pid once, while the process is still there.
func (c *procCache) warm(pid uint32) { c.born(pid, 0, "") }

// born is warm for a process that may have ended by now: then it has the name comm, and its parent's container.
func (c *procCache) born(pid, parent uint32, comm string) {
	c.mu.Lock()
	k, ok := c.m[pid]
	if !ok {
		if k = procKey(pid); k.Comm == "" && parent != 0 {
			p, read := c.m[parent]
			if !read {
				p = procKey(parent)
			}
			k.Comm, k.Container = comm, p.Container
		}
		c.m[pid] = k
	}
	c.mu.Unlock()
	if !ok && c.see != nil {
		c.see(k.Container)
	}
}

// of is the procKey of pid, read once and kept (warm).
func (c *procCache) of(pid uint32) seriesKey {
	c.warm(pid)
	return c.key(pid)
}

// runs is of for a process that the tracer saw run exe. When that is another program than before (an exec, the last line of many
// start scripts), its name is read again.
func (c *procCache) runs(pid uint32, exe libpf.String) seriesKey {
	c.mu.Lock()
	_, read := c.m[pid]
	again := read && exe != libpf.NullString && exe != c.exe[pid]
	if exe != libpf.NullString {
		c.exe[pid] = exe
	}
	c.mu.Unlock()
	if again {
		if k := procKey(pid); k.Comm != "" { // else it has exited, and what was read before stays
			c.mu.Lock()
			c.m[pid] = k
			c.mu.Unlock()
		}
	}
	return c.of(pid)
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

// forget drops the processes that had exited at the last flush too, exec'd another program or whose PID was reused (comm changed),
// so a live process is read again; called after each flush.
// shortcut: a PID reused within two windows, or with the same comm, keeps the old process's container until the next flush.
func (c *procCache) forget() {
	c.mu.Lock()
	defer c.mu.Unlock()
	for pid, k := range c.m {
		if !c.gone[pid] {
			comm, err := os.ReadFile(fmt.Sprintf("/proc/%d/comm", pid))
			if err != nil {
				c.gone[pid] = true
				continue
			}
			if strings.TrimSpace(string(comm)) == k.Comm {
				continue
			}
		}
		delete(c.m, pid)
		delete(c.exe, pid)
		delete(c.gone, pid)
	}
}

// procGone: no process has this PID now.
func procGone(pid uint32) bool {
	_, err := os.Stat(fmt.Sprintf("/proc/%d", pid))
	return errors.Is(err, os.ErrNotExist)
}

// procKey: the series of a process counted in a map, without a trace from the tracer.
func procKey(pid uint32) seriesKey {
	comm, _ := os.ReadFile(fmt.Sprintf("/proc/%d/comm", pid))
	k := seriesKey{Comm: strings.TrimSpace(string(comm)), PID: int64(pid)}
	k.Container = process.New(libpf.PID(pid), libpf.PID(pid)).GetProcessMeta(nil).ContainerID.String()
	if k.Container == "" {
		cgroup, _ := os.ReadFile(fmt.Sprintf("/proc/%d/cgroup", pid))
		k.Container = unitOf(string(cgroup))
	}
	return k
}

// unitOf is what stands for the container of a process outside one, from its /proc/<pid>/cgroup: its systemd service
// (shop.service), or what a user started by hand (user-1000.slice). "": systemd itself and the kernel's threads.
func unitOf(cgroup string) string {
	unit := ""
	for el := range strings.FieldsFuncSeq(cgroup, func(r rune) bool { return r == '/' || r == '\n' }) {
		if strings.HasSuffix(el, ".service") && !strings.HasPrefix(el, "user@") || unit == "" && strings.HasPrefix(el, "user-") && strings.HasSuffix(el, ".slice") {
			unit = el
		}
	}
	return unit
}

// isUnit: id is unitOf's, not a container's.
func isUnit(id string) bool { return strings.Contains(id, ".") }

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

// probeAt is a function that was asked for: its symbol, where it starts in the file (which a uprobe takes), and the number of its name.
type probeAt struct {
	sym  string
	off  uint64
	name int
}

// matchSymbols returns the functions in the executable at path that match names, one for each name.
func matchSymbols(path string, names []string) ([]probeAt, error) {
	done := make([]bool, len(names))
	return findFuncs(path, []string{".symtab", ".dynsym"}, func(sym string) int {
		for i, name := range names {
			if !done[i] && symbolMatches(sym, name) {
				done[i] = true
				return i
			}
		}
		return -1
	})
}

// findFuncs returns the functions of the file at path for whose symbol name gives a number of 0 or more, from these symbol tables.
// The eBPF library would look up names too, but reads tables of any size, and the file is a container's.
func findFuncs(path string, tables []string, name func(sym string) int) (out []probeAt, err error) {
	err = pfelf.Guard(func() error {
		ef, err := pfelf.Open(path)
		if err != nil {
			return err
		}
		defer ef.Close()
		isGo := ef.IsGolang()
		for _, table := range tables {
			t := symbolTable(ef, table)
			for n := uint32(0); int(n) < len(t.tab)/symSize && len(out) < 1000; n++ {
				y := t.tab[n*symSize:]
				at := binary.LittleEndian.Uint64(y[8:])
				if elf.ST_TYPE(y[4]) != elf.STT_FUNC || at == 0 {
					continue
				}
				sym := string(t.name(n))
				if i := name(sym); i >= 0 {
					if p := ef.ProgByVirtualAddress(at); p != nil {
						off := at - p.Vaddr + p.Off
						if code := make([]byte, 48); isGo {
							n, _ := ef.ReadAt(code, int64(at))
							off += afterStackCheck(ef.Machine, code[:max(n, 0)])
						}
						out = append(out, probeAt{sym, off, i})
					}
				}
			}
		}
		return nil
	})
	return out, err
}
