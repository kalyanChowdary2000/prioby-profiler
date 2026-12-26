package main

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"go.opentelemetry.io/ebpf-profiler/libpf"
	"go.opentelemetry.io/ebpf-profiler/libpf/pfelf"
)

// frameStats counts frames per frame type, and how many of them have no name.
// A runtime whose count drops to 0, or whose frames are all unnamed, has a broken
// unwinder (for example after a runtime upgrade): the collector stays healthy and quiet.
// Native frames are unnamed by design: symbols.go names them at the flush.
type frameStats struct {
	mu           sync.Mutex
	all, unnamed map[string]uint64
}

func newFrameStats() *frameStats {
	return &frameStats{all: map[string]uint64{}, unnamed: map[string]uint64{}}
}

// The library's GC placeholder frames carry a name but no function. Counting them as
// named hid the Ruby during_gc offset bug (every stack became "(garbage collection)").
var gcPlaceholders = map[string]bool{"(garbage collection)": true, "(running)": true, "(marking)": true, "(sweeping)": true, "(compacting)": true}

func (s *frameStats) count(pid libpf.PID, fs []frame) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, h := range fs {
		f := h.Value()
		ty, name := f.Type.String(), f.FunctionName.String()
		if f.Type == libpf.RubyFrame && gcPlaceholders[name] {
			ty += "-gc"
		}
		if f.Type == libpf.NativeFrame && f.Mapping.Valid() {
			if mf := f.Mapping.Value().File.Value(); mf.GoBuildID != "" {
				noNames.check(mf.FileID, uintptr(f.AddressOrLineno), strconv.Itoa(int(pid)))
			}
		}
		s.all[ty]++
		if name == "" {
			s.unnamed[ty]++
		}
	}
}

// summary gives "type=total/unnamed" for each type, sorted, and resets the counts.
func (s *frameStats) summary() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	parts := make([]string, 0, len(s.all))
	for ty, n := range s.all {
		parts = append(parts, fmt.Sprintf("%s=%d/%d", ty, n, s.unnamed[ty]))
	}
	sort.Strings(parts)
	s.all, s.unnamed = map[string]uint64{}, map[string]uint64{}
	if len(parts) == 0 {
		return "none"
	}
	return strings.Join(parts, " ")
}

// nameless: Go programs whose functions cannot be named. Their stacks are addresses, which nothing else explains, so
// tell warns of each program once.
type nameless struct {
	mu    sync.Mutex
	looks map[string]int       // by file: how often check looked at it, or told
	last  map[string]time.Time // by file: check's last look
	todo  []namelessGo
}

type namelessGo struct {
	exe, container string // container: its ID
	why            error
}

var noNames = nameless{looks: map[string]int{}, last: map[string]time.Time{}}

// first: file id was looked at fewer than n times before.
func (n *nameless) first(id string, times int) bool {
	n.mu.Lock()
	defer n.mu.Unlock()
	n.looks[id]++
	return n.looks[id] <= times
}

// due: file id was not looked at for 10 s.
func (n *nameless) due(id string) bool {
	n.mu.Lock()
	defer n.mu.Unlock()
	now := time.Now()
	if now.Sub(n.last[id]) < 10*time.Second {
		return false
	}
	n.last[id] = now
	return true
}

// add notes the program that process pid runs, file id (fileID).
func (n *nameless) add(id, pid string, why error) {
	if !n.first(fileOf(id), 1) {
		return
	}
	p, _ := strconv.Atoi(pid)
	g := namelessGo{exe: exeName(pid), container: procKey(uint32(p)).Container, why: why}
	n.mu.Lock()
	n.todo = append(n.todo, g)
	n.mu.Unlock()
}

// check looks at a frame that the profiler took for native code although its file is a Go program: C code (cgo), or a
// program the profiler could not read. pc is its address in the file. A cgo program shows C frames too: 20 looks.
func (n *nameless) check(file libpf.FileID, pc uintptr, pid string) {
	if name := file.StringNoQuotes(); !n.due(name) || !n.first(name, 20) {
		return
	}
	id := fileID(pid)
	f, err := openExe(pid, id)
	if err != nil {
		return
	}
	defer f.Close()
	tab, err := openGoTable(fdPath(f))
	if errors.Is(err, errNoNames) {
		n.add(id, pid, err)
	}
	if tab == nil {
		return
	}
	defer tab.Close()
	// Twice in one process, 10 s apart: the first stacks of every new process come before the profiler has read it, and
	// some programs (a health check, a command line tool) are over by then.
	var fn string
	if err := pfelf.Guard(func() error { _, _, fn = tab.Symbolize(pc); return nil }); err == nil && fn != "" && !n.first("go "+id+" "+pid, 1) {
		v := "Go"
		_ = pfelf.Guard(func() error {
			pf, err := pfelf.Open(fdPath(f))
			if err == nil {
				defer pf.Close()
				v = cmp.Or(pf.GoVersion(), v)
			}
			return err
		})
		n.add(id, pid, fmt.Errorf("the profiler has no functions for this %s program (a line \"Failed to load\" before this one says why)", v))
	}
}

// tell warns of what was found since the last call, by the container's name.
func (n *nameless) tell(ctx context.Context, mc *metaCache) {
	n.mu.Lock()
	todo := n.todo
	n.todo = nil
	n.mu.Unlock()
	for _, g := range todo {
		where := "on the host"
		switch name := mc.labels(ctx, g.container)["container"]; {
		case isUnit(g.container):
			where = "of " + name
		case name != "":
			where = "in container " + name
		case g.container != "":
			where = "in container " + g.container[:min(12, len(g.container))]
		}
		warn("no function names for "+g.exe+" "+where, fmt.Sprintf("%v; unless the program has a symbol table, its stacks have no function names; its Go calls are not timed", g.why))
	}
}
