package main

import (
	"encoding/binary"
	"errors"
	"fmt"
	"maps"
	"os"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	"github.com/cilium/ebpf"
	"github.com/cilium/ebpf/features"
	"github.com/cilium/ebpf/link"
	"github.com/cilium/ebpf/ringbuf"

	"go.opentelemetry.io/ebpf-profiler/libpf"
)

// Which function waited for a network call in Bun: the first one of the app that the engine goes on with once the reply is read
// (bpf/net.bpf.c bun_enter). The hook is at the one place of the program where native code enters JavaScript, which the CPU samples
// show.

// bunHitsMax: the hook costs about a microsecond each time that a program enters JavaScript. When that is more often in a second, it
// is taken away for so long that it comes to this many on average, and the calls meanwhile go to the functions seen for others like them.
const bunHitsMax = 5000

type bunWaits struct {
	prog    *ebpf.Program
	pids    *ebpf.Map // as bunNamer.pids, for this program
	hits    *ebpf.Map
	rd      *ringbuf.Reader
	hooks   map[*bunExe]*bunHook
	who     map[uint64]*bunWho     // by the id of a call
	posted  map[uint32][]bunEntry  // by process: replies that another thread has read, whose function is not known yet
	last    map[uint32]uint64      // by process: the function that went on last, this very call of it
	votes   map[bunShape]*bunVotes // whom the calls were charged to
	held    []half                 // calls that are over, for a moment: their function may come
	hitsWas uint64
	at      time.Time
	rest    time.Time // no hooks until then
}

type bunHook struct {
	link  link.Link // nil: not hooked
	was   bool      // has been
	gone  atomic.Bool
	until time.Time // not before
}

func (h *bunHook) close() {
	if h.link != nil {
		_ = h.link.Close()
	}
	h.link = nil
}

type bunWho struct {
	f              frame
	app            bool // false: of a library or of Bun, as long as nothing better comes
	unsure, posted bool // whose reply it is, only the order tells
	at             time.Time
}

// bunShape is what the calls that the same functions make have in common.
type bunShape struct {
	pid, fp uint32
	port    uint16
}

type bunVotes struct {
	posted bool // the replies are read by another thread
	n      map[frame]float64
	given  map[frame]float64 // the calls whose function was not seen
	at     time.Time
}

// known: one function comes in many of the shape's calls. Else nobody waits for them (a connection is opened), and who came was the next
// that was ready. Replies that another thread reads are waited for, and there others can come first more often.
func (v *bunVotes) known() bool {
	return v != nil && (v.most() >= v.all()*0.4 || v.posted && v.most() >= v.all()*0.2)
}

// likely: and f is one of those that come often.
func (v *bunVotes) likely(f frame) bool { return v.known() && v.n[f] >= v.most()/2 }

// pick is whose a call is that nobody was seen to wait for: they get their shares of such calls.
func (v *bunVotes) pick() (best frame) {
	most := -1.0
	for f, n := range v.n {
		if s := n / (v.given[f] + 1); s > most && v.likely(f) {
			best, most = f, s
		}
	}
	v.given[best]++
	return best
}

func (v *bunVotes) most() float64 { return slices.Max(slices.Collect(maps.Values(v.n))) }

func (v *bunVotes) all() (n float64) {
	for _, k := range v.n {
		n += k
	}
	return n
}

// bunEntry mirrors struct bun_entry in bpf/net.bpf.c.
type bunEntry struct {
	ID              uint64
	Generator, Head uint64
	Exec, Provider  uint64
	Start, End      uint32
	PID, Kind       uint32
	At              uint64
}

// follow has the network calls of Bun processes charged to the functions that wait for them.
func (b *bunNamer) follow(p *netProbe) error {
	if err := features.HaveBPFLinkUprobeMulti(); err != nil {
		return fmt.Errorf("kernel 6.6 or newer: %w", err)
	}
	var o struct {
		Enter *ebpf.Program `ebpf:"bun_enter"`
	}
	if err := p.load(&o); err != nil {
		return err
	}
	rd, err := ringbuf.NewReader(p.maps.BunEntries)
	if err != nil {
		return err
	}
	rd.SetDeadline(time.Unix(1, 0)) // never block
	b.mu.Lock()
	defer b.mu.Unlock()
	b.waits = &bunWaits{prog: o.Enter, pids: p.maps.Buns, hits: p.maps.BunHits, rd: rd, hooks: map[*bunExe]*bunHook{}, who: map[uint64]*bunWho{},
		posted: map[uint32][]bunEntry{}, last: map[uint32]uint64{}, votes: map[bunShape]*bunVotes{}, at: time.Now()}
	go func() {
		for range time.Tick(time.Second) {
			b.mu.Lock()
			b.waits.guard(time.Now())
			b.heard()
			b.mu.Unlock()
		}
	}()
	return nil
}

// enters looks for the place where native code enters JavaScript: the call right before the return address of an outermost function.
// The engine's own source gives the code around it (llint_call_javascript), which each build has once.
func (b *bunNamer) enters(p *bunProc, s *bunStack) {
	for i := 1; i < len(s.frames) && p.exe.enter == 0; i++ {
		ret := s.frames[i].PC
		if s.frames[i-1].Exec == 0 || s.frames[i].Exec != 0 || !p.jscProc.exe.has(ret) {
			continue
		}
		code := make([]byte, len(enterCode))
		if at := ret - enterRet; p.read(at, code) && string(code) == enterCode {
			at = ret - callLen
			for _, h := range p.exe.loads {
				if v := at - p.bias; h.Vaddr <= v && v < h.Vaddr+h.Filesz {
					p.exe.enter = v - h.Vaddr + h.Off
				}
			}
		}
	}
}

// hook attaches to the program of p, once, and again after a rest.
func (b *bunNamer) hook(p *bunProc) {
	w, now := b.waits, time.Now()
	h := w.hooks[p.exe]
	if now.Before(w.rest) || h != nil && (h.link != nil && !h.gone.Load() || now.Before(h.until)) {
		return
	}
	if h == nil {
		h = &bunHook{}
		w.hooks[p.exe] = h
	}
	h.gone.Store(false)
	h.until = now.Add(10 * time.Second) // unless it works
	pid := strconv.Itoa(p.pid)
	id := fileID(pid)
	f, err := openExe(pid, id)
	if err == nil {
		h.link, err = probeExe(f, id, pid, w.prog, &link.UprobeMultiOptions{Addresses: []uint64{p.exe.enter}}, func() { h.gone.Store(true) })
		f.Close()
	}
	if h.was = h.was || err == nil; err != nil && !errors.Is(err, os.ErrNotExist) { // else it has ended
		logf("%s: its network calls have no functions: %v", exeName(pid), err)
	}
}

// guard lets go of the programs for a while when the hook runs too often.
func (w *bunWaits) guard(now time.Time) {
	var n []uint64
	if now.Sub(w.at) < time.Second/2 { // the tick before came late: a few hits in no time are not a rate
		return
	}
	if w.hits.Lookup(uint32(0), &n) != nil {
		return
	}
	var all uint64
	for _, v := range n {
		all += v
	}
	rate := float64(all-w.hitsWas) / now.Sub(w.at).Seconds()
	w.hitsWas, w.at = all, now
	if rate < 2*bunHitsMax {
		return
	}
	for _, h := range w.hooks {
		h.close()
	}
	w.rest = now.Add(min(time.Duration(rate/bunHitsMax*float64(time.Second)), time.Minute))
}

// heard takes what the hook has seen.
func (b *bunNamer) heard() {
	w := b.waits
	var rec ringbuf.Record
	now := time.Now()
	for w.rd.ReadInto(&rec) == nil {
		var e bunEntry
		if _, err := binary.Decode(rec.RawSample, binary.LittleEndian, &e); err != nil {
			continue
		}
		if e.Kind == 1 {
			if l := w.posted[e.PID]; len(l) < 64 && w.who[e.ID] == nil && !slices.ContainsFunc(l, func(o bunEntry) bool { return o.ID == e.ID }) {
				w.posted[e.PID] = append(l, e)
			}
			continue
		}
		if p := b.procs[e.PID]; p != nil && p.ready {
			b.with(p, func() { b.resumed(p, &e, now) })
		}
	}
}

// resumed: an async function of p goes on.
func (b *bunNamer) resumed(p *bunProc, e *bunEntry, now time.Time) {
	w := b.waits
	class := p.className(p.base, p.classInfo, uint32(e.Head))
	if !strings.HasSuffix(class, "Generator") {
		return
	}
	if p.generator == 0 && class != "AsyncGenerator" {
		p.generator = uint32(e.Head >> 40 & 0xff)
		b.show(p)
		if p.exe.offsets.generator == 0 {
			p.exe.offsets.generator = p.generator
			logf("%s: Bun, its network calls are charged to the functions that wait for them", exeName(strconv.Itoa(p.pid)))
		}
	}
	fn := p.funcOf(jsKey{e.Exec, e.Provider, e.Start, e.End}, now)
	if fn == nil {
		return
	}
	path := fn.f.Value().SourceFile.String()
	app := strings.HasPrefix(path, "/") && !strings.Contains(path, "/node_modules/")
	l := slices.DeleteFunc(w.posted[e.PID], func(o bunEntry) bool { return e.At > o.At+uint64(100*time.Millisecond) }) // nobody waited for it
	if was := w.who[e.ID]; e.ID != 0 && (was == nil || app && !was.app) {
		w.who[e.ID] = &bunWho{fn.f, app, e.Kind != 0 || was != nil, false, now}
	} else if app && len(l) > 0 && w.last[e.PID] != e.Generator {
		w.who[l[0].ID] = &bunWho{fn.f, app, true, true, now}
		l = l[1:]
	}
	w.posted[e.PID] = l
	if app {
		w.last[e.PID] = e.Generator
	}
}

// hold keeps a call that is over until its function is known (answered); false: not one of Bun's.
func (b *bunNamer) hold(h half) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.waits == nil || h.kind&^0xf != 0 {
		return false
	}
	p := b.procs[h.pid]
	if p == nil || !p.ready || b.waits.hooks[p.exe] == nil || !b.waits.hooks[p.exe].was {
		return false
	}
	h.at = time.Now()
	b.waits.held = append(b.waits.held, h)
	return true
}

// answered returns the calls that were held, with the functions that waited for them.
func (b *bunNamer) answered(now time.Time, final bool) (out []half) {
	b.mu.Lock()
	defer b.mu.Unlock()
	w := b.waits
	if w == nil {
		return nil
	}
	b.heard()
	n := 0
	for n < len(w.held) && (final || now.Sub(w.held[n].at) > 100*time.Millisecond) {
		n++
	}
	for _, h := range w.held[:n] { // first all votes
		if who := w.who[h.id]; who != nil {
			s := bunShape{h.pid, h.fp, h.dport}
			v := w.votes[s]
			if v == nil {
				v = &bunVotes{n: map[frame]float64{}, given: map[frame]float64{}}
				w.votes[s] = v
			}
			if v.at = now; len(v.n) > 100 {
				clear(v.n)
				clear(v.given)
			}
			v.n[who.f]++
			v.posted = who.posted
		}
	}
	for _, h := range w.held[:n] {
		who, v := w.who[h.id], w.votes[bunShape{h.pid, h.fp, h.dport}]
		delete(w.who, h.id)
		var f frame
		switch {
		case who != nil && (!who.unsure || v.likely(who.f)):
			f = who.f
		case v.known():
			f = v.pick()
		}
		if f != (frame{}) {
			h.frames = append(slices.DeleteFunc(slices.Clone(h.frames), func(f frame) bool { return f.Value().Type != libpf.KernelFrame }), f)
		}
		out = append(out, h)
	}
	w.held = slices.Delete(w.held, 0, n)
	maps.DeleteFunc(w.who, func(_ uint64, who *bunWho) bool { return now.Sub(who.at) > 5*time.Minute })
	maps.DeleteFunc(w.votes, func(_ bunShape, v *bunVotes) bool { return now.Sub(v.at) > 10*time.Minute })
	for _, v := range w.votes {
		for f := range v.n {
			v.n[f] *= 0.9 // what is new counts more
			v.given[f] *= 0.9
		}
	}
	return out
}

// left forgets a process.
func (w *bunWaits) left(pid uint32) {
	_ = w.pids.Delete(pid)
	delete(w.posted, pid)
	delete(w.last, pid)
}
