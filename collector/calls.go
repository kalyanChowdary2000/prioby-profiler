package main

import (
	"debug/elf"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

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
	seen  map[string]time.Time // files already searched (fileID): the last scan that found a process running it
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
	c := &callCounter{names: names, links: map[string]link.Link{}, seen: map[string]time.Time{}, last: map[callKey]uint64{}, agg: newAgg("prioby_calls", "calls", "count"), found: make([]atomic.Bool, len(names))}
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
	return statID(&st)
}

func statID(st *syscall.Stat_t) string {
	return fmt.Sprintf("ino %d size %d mtime %d", st.Ino, st.Size, st.Mtim.Nano())
}

// openExe opens the file that process pid runs, for reading and probing by fdPath: everything then sees one file,
// also when the process ends. os.ErrNotExist: the process has ended, or runs another file than id (its fileID a
// moment ago): the next scan looks again. Probing the wrong file under id would count its calls twice.
func openExe(pid, id string) (*os.File, error) {
	f, err := os.Open("/proc/" + pid + "/exe")
	if err != nil {
		return nil, err
	}
	var st syscall.Stat_t
	if err := syscall.Fstat(int(f.Fd()), &st); err != nil || statID(&st) != id {
		f.Close()
		return nil, errors.Join(err, os.ErrNotExist)
	}
	return f, nil
}

func fdPath(f *os.File) string { return fmt.Sprintf("/proc/self/fd/%d", f.Fd()) }

// exeName names a process's executable in the log: its path in its container, and the process.
func exeName(pid string) string {
	path, _ := os.Readlink("/proc/" + pid + "/exe")
	return fmt.Sprintf("%s (pid %s)", path, pid)
}

// scan attaches to files not searched yet and detaches from files no process has run for 10 minutes.
// Uprobes sit on the file, so one link counts every process that runs it, now and later.
func (c *callCounter) scan() {
	c.mu.Lock()
	defer c.mu.Unlock()
	self, now := strconv.Itoa(os.Getpid()), time.Now()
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
		if _, done := c.seen[id]; !done {
			f, err := openExe(pid, id)
			if errors.Is(err, os.ErrNotExist) {
				continue
			}
			if err == nil {
				err = c.attach(f, id, exeName(pid))
				f.Close()
			}
			if err != nil {
				logf("calls: %s: %v", exeName(pid), err)
			}
		}
		c.seen[id] = now
	}
	if !c.told {
		c.told = true
		for _, n := range c.missing() {
			logf("calls: no running program has a function %q yet; counting starts when one does (use the name Parca shows; small functions may be inlined and have no symbol)", n)
		}
	}
	for id, t := range c.seen {
		if now.Sub(t) > exeKept {
			if l := c.links[id]; l != nil {
				_ = l.Close()
				delete(c.links, id)
				logf("calls: detached from file %s (no process runs it)", id)
			}
			delete(c.seen, id) // search it again if a process runs it later
		}
	}
}

// exeKept: how long an executable that no process runs stays probed. A program that starts again is counted from its
// first call, not from the next scan.
const exeKept = 10 * time.Minute

// attach probes the named functions in one executable, if it has any.
func (c *callCounter) attach(f *os.File, id, name string) error {
	syms, err := matchSymbols(f, c.names)
	if err != nil || len(syms) == 0 {
		return err
	}
	ex, err := link.OpenExecutable(fdPath(f))
	if err != nil {
		return err
	}
	var names []string
	var cookies []uint64
	for sym, i := range syms {
		names = append(names, sym)
		cookies = append(cookies, uint64(i))
	}
	l, err := ex.UprobeMulti(names, c.objs.CallEnter, &link.UprobeMultiOptions{Cookies: cookies})
	if err != nil {
		return fmt.Errorf("attach %v: %w", names, err)
	}
	c.links[id] = l
	for _, i := range syms {
		c.found[i].Store(true)
	}
	logf("calls: counting %v in %s (file %s)", names, name, id)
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

// procs keeps procKey per PID from a process's first event until the flush after it exits, so a
// process that exits before the flush keeps its comm and container labels.
var procs = &procCache{m: map[uint32]seriesKey{}}

type procCache struct {
	mu  sync.Mutex
	m   map[uint32]seriesKey
	see func(container string) // gets the container of each new process; nil: nobody asks
}

// warm reads /proc for pid once, while the process is still there.
func (c *procCache) warm(pid uint32) {
	c.mu.Lock()
	k, ok := c.m[pid]
	if !ok {
		k = procKey(pid)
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

// matchSymbols returns the ELF function symbols in an executable that match names, with the
// index of the name each one matches (first symbol per name).
func matchSymbols(r io.ReaderAt, names []string) (map[string]int, error) {
	f, err := elf.NewFile(r)
	if err != nil {
		return nil, err
	}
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
	return out, nil
}
