package main

import (
	"cmp"
	"encoding/binary"
	"fmt"
	"math"
	"slices"
	"strings"
	"sync"
	"time"
	"unique"

	"github.com/google/pprof/profile"
	"github.com/zeebo/xxh3"

	"go.opentelemetry.io/ebpf-profiler/libpf"
	"go.opentelemetry.io/ebpf-profiler/libpf/pfunsafe"
)

// frame is one frame of a stack as the tracer made it: interned, so equal frames are one pointer. It has a
// function name (runtimes, Go, the kernel, markers), or an address in a file that symbols.go names at the flush.
type frame = unique.Handle[libpf.Frame]

// marker is a frame that is no function of the program, e.g. [not unwound], or one named without the tracer.
func marker(name string) frame { return unique.Make(libpf.Frame{FunctionName: libpf.Intern(name)}) }

// fnOf is a frame's function name; "" for native code not named yet.
func fnOf(f frame) string { return f.Value().FunctionName.String() }

// stackKey tells stacks apart within a series: a hash of the frames' pointers.
type stackKey = xxh3.Uint128

func keyOf(fs []frame) stackKey { return xxh3.Hash128(pfunsafe.FromSlice(fs)) }

type seriesKey struct {
	Comm      string
	Container string
	PID       int64
	DPort     uint16
	Kind      uint16 // prioby_net: net.bpf.c event kind, as labels phase, proto, reply (kindLabels)
	Le        uint64 // prioby_net: latency bucket (leOf); 0 = no label
	Start     int64  // prioby_slow: start (unix ns) and duration of the one call in the series
	Dur       uint64
	Proto     string // calls timed per Go caller: grpc, grpc-stream, http; "" for TCP rounds
	Op        string // prioby_fileio: read or write; prioby_lock: futex or go-mutex (label agg.opLabel)
	Route     string // prioby_in: method and path (routeOf), status class, listening port
	Status    string
	Port      uint16
	Shape     uint32 // prioby_net, prioby_in: which calls come from the same code (bpf/shape.h); 0: not known. No label
	Len       uint8  // events picked by their length (ppsClaim): its class (lenOf); 0: not known. No label
}

// leOf is the latency bucket of a duration: the smallest power of two nanoseconds at or above it,
// from 2^13 (8 µs) to 2^36 (69 s); longer is math.MaxUint64 (label "+Inf"). 25 values.
func leOf(d uint64) uint64 {
	for b := uint64(1 << 13); b <= 1<<36; b <<= 1 {
		if d <= b {
			return b
		}
	}
	return math.MaxUint64
}

// Event kinds (net.bpf.c K_ and END_ values) and their labels.
const (
	kindConnect = 0x10
	kindUDP     = 0x20
	kindUnix    = 0x40
)

var replyNames = [...]string{1: "none", 2: "closed", 3: "reset", 4: "refused", 5: "timeout", 6: "error"}

func kindLabels(kind uint16, l map[string]string) {
	switch kind & 0xf0 {
	case kindConnect:
		l["phase"] = "connect"
	case kindUDP:
		l["proto"] = "udp"
	case kindUnix:
		l["proto"] = "unix"
	}
	if e := kind & 0xf; e != 0 && int(e) < len(replyNames) {
		l["reply"] = replyNames[e]
	}
}

type cell struct {
	frames          []frame
	value           int64
	count           int64
	claimNs, claimN float64 // what its unwound events stand for among those not unwound (addW)

	// in known only:
	comm string  // the program it came from: another one may run under its pid since
	owed float64 // its share of the time that turn has given out since, less what it got
}

// agg sums values per (series, stack) between flushes.
type agg struct {
	mu         sync.Mutex
	name       string // __name__ label, e.g. prioby_net
	sampleType string // e.g. wait
	unit       string // e.g. nanoseconds
	count      string // the count's sample and period type: calls, pauses (prioby_gc) or requests (prioby_in); "": the value is the count
	opLabel    string // the label of seriesKey.Op: op, or lock (prioby_lock)
	data       map[seriesKey]map[stackKey]*cell
	rest       map[seriesKey]*cell              // events not unwound, by restKey: exact sums, shared at flush
	known      map[seriesKey]map[stackKey]*cell // by shapeKey: its stacks of the last minutes; claimN: how many calls each stood for
}

func newAgg(name, sampleType, unit string) *agg {
	return &agg{name: name, sampleType: sampleType, unit: unit, count: "calls", opLabel: "op", data: map[seriesKey]map[stackKey]*cell{}, rest: map[seriesKey]*cell{}, known: map[seriesKey]map[stackKey]*cell{}}
}

func (a *agg) add(k seriesKey, fs []frame, value int64) { a.addN(k, fs, value, 1) }

// addN adds n calls that took value in all.
func (a *agg) addN(k seriesKey, fs []frame, value, n int64) {
	a.mu.Lock()
	defer a.mu.Unlock()
	c := cellOf(a.data, k, fs)
	c.value += value
	c.count += n
}

// addW adds one unwound event plus its claim on the events of its series that were not unwound
// (coinClaim, ppsClaim). fs dropFrames: the event takes its share at flush, then both are left out.
func (a *agg) addW(k seriesKey, fs []frame, value int64, claimNs, claimN float64) {
	a.mu.Lock()
	defer a.mu.Unlock()
	c := cellOf(a.data, k, fs)
	c.value += value
	c.count++
	c.claimNs += claimNs
	c.claimN += claimN
	if k.Shape != 0 || k.Len != 0 {
		c = cellOf(a.known, shapeKey(k), fs)
		c.comm = k.Comm
		c.claimN += 1 + claimN
	}
}

// addRest adds n events not unwound that took ns in all. Only PID and the labels of k count (restKey),
// so a caller needs no /proc read per event.
func (a *agg) addRest(k seriesKey, ns, n int64) {
	k = restKey(k)
	procs.warm(uint32(k.PID))
	a.mu.Lock()
	defer a.mu.Unlock()
	c := a.rest[k]
	if c == nil {
		c = &cell{}
		a.rest[k] = c
	}
	c.value += ns
	c.count += n
}

func restKey(k seriesKey) seriesKey {
	k.Comm, k.Container, k.Start, k.Dur = "", "", 0, 0
	return k
}

// shapeKey is what the calls of one shape (or the waits of one length) have in common: all of restKey but how long exactly they took
// and how they ended.
func shapeKey(k seriesKey) seriesKey {
	k = restKey(k)
	k.Kind &= 0xf0
	k.Le, k.Route, k.Status = 0, "", ""
	return k
}

// cellOf finds or makes the cell of stack fs in series k.
func cellOf(data map[seriesKey]map[stackKey]*cell, k seriesKey, fs []frame) *cell {
	m := data[k]
	if m == nil {
		m = map[stackKey]*cell{}
		data[k] = m
	}
	sk := keyOf(fs)
	c := m[sk]
	if c == nil {
		c = &cell{frames: fs}
		m[sk] = c
	}
	return c
}

// dropFrames marks unwound events that another probe already counts (addW).
var dropFrames = []frame{marker("[counted elsewhere]")}

var dropKey = keyOf(dropFrames)

// notUnwound is the frame of a series' events not unwound when none of its events was.
var notUnwound = []frame{marker("[not unwound]")}

// runcFrames is a CPU sample of runc in a container: its time is the container's, its functions are not the app's.
// Its waits are not measured (bpf/waits.h).
var runcFrames = []frame{unique.Make(libpf.Frame{FunctionName: libpf.Intern("[runc]"), SourceFile: libpf.Intern(noFile)})}

// share gives each rest's exact sums to the cells of its series in proportion to their claims; where there are none, to a stack
// known from the last minutes (turn). Then it removes the dropFrames cells with their share.
func share(data map[seriesKey]map[stackKey]*cell, rest map[seriesKey]*cell, known map[seriesKey]map[stackKey]*cell) {
	by := map[seriesKey][]*cell{}
	for k, cells := range data {
		if rk := restKey(k); rest[rk] != nil {
			for _, c := range cells {
				if c.claimN > 0 {
					by[rk] = append(by[rk], c)
				}
			}
		}
	}
	for rk, r := range rest {
		cs := by[rk]
		var ns, n []float64
		for _, c := range cs {
			ns, n = append(ns, c.claimNs), append(n, c.claimN)
		}
		if len(cs) == 0 {
			k := procs.key(uint32(rk.PID))
			rk.Comm, rk.Container = k.Comm, k.Container
			cs, ns, n = []*cell{cellOf(data, rk, turn(known, rk, float64(r.value)))}, []float64{1}, []float64{1}
		}
		nsPart, nPart := spread(r.value, ns, n), spread(r.count, n, n)
		for i, c := range cs {
			c.value += nsPart[i]
			c.count += nPart[i]
		}
	}
	for k, cells := range data {
		delete(cells, dropKey)
		if len(cells) == 0 {
			delete(data, k)
		}
	}
}

// turn is the stack that ns of calls of k go to as a whole: one known to make calls of its shape, or waits about as long (up to
// four times, or else the next length on either side), or noStack. They take turns, each as often as its share is. A part for
// every one of them in every window would be a row each for Parca to keep.
func turn(known map[seriesKey]map[stackKey]*cell, k seriesKey, ns float64) []frame {
	sk, lens := shapeKey(k), []uint8{k.Len}
	if k.Len != 0 {
		lens = append(lens, k.Len+1, k.Len-1)
	}
	for _, sk.Len = range lens {
		var sum float64
		var like []*cell
		for _, c := range known[sk] {
			if k.Comm == "" || c.comm == k.Comm {
				like, sum = append(like, c), sum+c.claimN
			}
		}
		if len(like) == 0 {
			continue
		}
		next := like[0]
		for _, c := range like {
			if c.owed += ns * c.claimN / sum; c.owed > next.owed {
				next = c
			}
		}
		next.owed -= ns
		return next.frames
	}
	return noStack(k.Op, uint32(k.PID))
}

// fade makes what is known of shapes count half after 30 s; a stack is forgotten some minutes after its last call: 3, or up to 16
// if it stood for very many.
func fade(known map[seriesKey]map[stackKey]*cell, dur time.Duration) {
	f := math.Exp2(-dur.Seconds() / 30)
	for k, cells := range known {
		for sk, c := range cells {
			if c.claimN *= f; c.claimN < 1.0/64 {
				delete(cells, sk)
			}
		}
		if len(cells) == 0 {
			delete(known, k)
		}
	}
}

// mostly is a stack that nearly all (90%) of the calls of k's shape came from lately, told apart by its functions' names; nil: none.
func (a *agg) mostly(k seriesKey) []frame {
	a.mu.Lock()
	defer a.mu.Unlock()
	var sum float64
	var top *cell
	by := map[string]*cell{}
	for _, c := range a.known[shapeKey(k)] {
		if k.Comm != "" && c.comm != k.Comm {
			continue
		}
		var names strings.Builder
		for _, f := range c.frames {
			for _, l := range syms.lines(f) {
				names.WriteString(l.fn + "\n")
			}
		}
		g := by[names.String()]
		if g == nil {
			g = &cell{frames: c.frames}
			by[names.String()] = g
		}
		g.claimN += c.claimN
		sum += c.claimN
		if top == nil || g.claimN > top.claimN {
			top = g
		}
	}
	if top == nil || top.claimN < 0.9*sum {
		return nil
	}
	return top.frames
}

// spread splits total in proportion to w (or to alt, which must not sum to 0, if w does) with cumulative floor rounding:
// the parts are whole and sum to total exactly.
func spread(total int64, w, alt []float64) []int64 {
	var sum float64
	for _, x := range w {
		sum += x
	}
	if sum == 0 {
		return spread(total, alt, alt)
	}
	out := make([]int64, len(w))
	var cum float64
	var prev int64
	for i, x := range w {
		cum += x
		at := total
		if i < len(w)-1 {
			at = min(int64(math.Floor(float64(total)*cum/sum)), total)
		}
		out[i], prev = at-prev, at
	}
	return out
}

type series struct {
	labels map[string]string
	prof   *profile.Profile
}

// flush turns the sums into one pprof per series and resets them.
func (a *agg) flush(start time.Time, dur time.Duration) []series {
	a.mu.Lock()
	data, rest := a.data, a.rest
	a.data, a.rest = map[seriesKey]map[stackKey]*cell{}, map[seriesKey]*cell{}
	share(data, rest, a.known)
	fade(a.known, dur)
	a.mu.Unlock()
	syms.resolve()

	// one series for all processes of a program in a container: with a label per process, a program started once per request made a
	// thousand series a window. Nor have the shapes and lengths a label.
	by := map[seriesKey][]*cell{}
	for k, cells := range data {
		k.PID, k.Shape, k.Len = 0, 0, 0
		for _, c := range cells {
			by[k] = append(by[k], c)
		}
	}
	var out []series
	for k, cells := range by {
		p := a.profile(cells)
		p.TimeNanos, p.DurationNanos = start.UnixNano(), dur.Nanoseconds()
		out = append(out, series{labels: a.labels(k), prof: p})
	}
	return out
}

func (a *agg) profile(cells []*cell) *profile.Profile {
	st := []*profile.ValueType{{Type: a.sampleType, Unit: a.unit}}
	if a.count != "" {
		st = append(st, &profile.ValueType{Type: a.count, Unit: "count"})
	}
	p := &profile.Profile{SampleType: st, PeriodType: &profile.ValueType{Type: cmp.Or(a.count, a.sampleType), Unit: "count"}, Period: 1}
	funcs := map[[2]string]*profile.Function{}
	locs := map[line]*profile.Location{}
	at := map[frame][]*profile.Location{}  // one location per named function: a native frame shows those inlined there too
	stacks := map[string]*profile.Sample{} // by location ids: stacks that differ only in addresses with the same name are one
	var key []byte
	for _, c := range cells {
		ls := make([]*profile.Location, 0, len(c.frames))
		key = key[:0]
		for _, f := range c.frames { // leaf first, like pprof
			fl, ok := at[f]
			if !ok {
				for _, l := range syms.lines(f) {
					loc := locs[l]
					if loc == nil {
						fn := funcs[[2]string{l.fn, l.file}]
						if fn == nil {
							fn = &profile.Function{ID: uint64(len(p.Function) + 1), Name: l.fn, SystemName: l.fn, Filename: l.file}
							funcs[[2]string{l.fn, l.file}] = fn
							p.Function = append(p.Function, fn)
						}
						loc = &profile.Location{ID: uint64(len(p.Location) + 1), Line: []profile.Line{{Function: fn, Line: l.n}}}
						locs[l] = loc
						p.Location = append(p.Location, loc)
					}
					fl = append(fl, loc)
				}
				at[f] = fl
			}
			for _, loc := range fl {
				ls = append(ls, loc)
				key = binary.AppendUvarint(key, loc.ID)
			}
		}
		s := stacks[string(key)]
		if s == nil {
			s = &profile.Sample{Location: ls, Value: make([]int64, len(st))}
			stacks[string(key)] = s
			p.Sample = append(p.Sample, s)
		}
		s.Value[0] += c.value
		if len(st) > 1 {
			s.Value[1] += c.count
		}
	}
	return p
}

func (a *agg) labels(k seriesKey) map[string]string {
	labels := map[string]string{"__name__": a.name, "comm": k.Comm}
	if k.Container != "" {
		labels["container_id"] = k.Container
	}
	if k.DPort != 0 {
		labels["dport"] = fmt.Sprint(k.DPort)
	}
	if k.Proto != "" {
		labels["proto"] = k.Proto
	}
	kindLabels(k.Kind, labels)
	if k.Le == math.MaxUint64 {
		labels["le"] = "+Inf"
	} else if k.Le != 0 {
		labels["le"] = fmt.Sprint(k.Le)
	}
	if k.Start != 0 {
		labels["start"], labels["duration"] = fmt.Sprint(k.Start), fmt.Sprint(k.Dur)
	}
	if k.Op != "" {
		labels[a.opLabel] = k.Op
	}
	if k.Route != "" {
		labels["route"], labels["status"], labels["port"] = k.Route, k.Status, fmt.Sprint(k.Port)
	}
	return labels
}

// slowest keeps the n slowest network calls of each program in a container in the window (-slow, default 1), each written as
// its own prioby_slow series (labels start, duration, dport, phase, proto, reply) with its stack: n new Parca series
// per program and window, so n stays small. 0: none.
type slowest struct {
	mu  sync.Mutex
	n   int
	net *agg                 // its shapes name the calls that were not unwound
	by  map[int64][]slowCall // pid -> at most n calls, in no order; put together per program at the flush
}

type slowCall struct {
	k  seriesKey
	fs []frame // nil: not unwound
}

func newSlowest(n int, net *agg) *slowest {
	return &slowest{n: n, net: net, by: map[int64][]slowCall{}}
}

// counted elsewhere: a call not unwound of a shape whose calls nearly all are.
func (s *slowest) elsewhere(k seriesKey, fs []frame) bool {
	if fs == nil {
		fs = s.net.mostly(k)
	}
	return len(fs) == 1 && fs[0] == dropFrames[0]
}

// add offers a call (k.Start and k.Dur set); it is kept if it is among the n slowest of its process.
func (s *slowest) add(k seriesKey, fs []frame) {
	if s.n == 0 {
		return
	}
	if k.Comm == "" {
		procs.warm(uint32(k.PID))
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	l := s.by[k.PID]
	m := 0
	for i := range l {
		if l[i].k.Dur < l[m].k.Dur {
			m = i
		}
	}
	switch {
	case len(l) == s.n && k.Dur <= l[m].k.Dur || s.elsewhere(k, fs):
	case len(l) < s.n:
		s.by[k.PID] = append(l, slowCall{k, fs})
	default:
		l[m] = slowCall{k, fs}
	}
}

// flush writes them; after net's flush, which reads the names of the stacks it knows.
func (s *slowest) flush(start time.Time, dur time.Duration) []series {
	s.mu.Lock()
	by := s.by
	s.by = map[int64][]slowCall{}
	s.mu.Unlock()
	programs := map[[2]string][]slowCall{}
	for _, l := range by {
		for _, c := range l {
			if c.k.Comm == "" { // a call not unwound (netCall): its process named here, not per event
				k := procs.key(uint32(c.k.PID))
				c.k.Comm, c.k.Container = k.Comm, k.Container
			}
			if p := [2]string{c.k.Comm, c.k.Container}; !s.elsewhere(c.k, c.fs) { // known only since
				programs[p] = append(programs[p], c)
			}
		}
	}
	a := newAgg("prioby_slow", "net_wait", "nanoseconds")
	for _, l := range programs {
		slices.SortFunc(l, func(x, y slowCall) int { return cmp.Compare(y.k.Dur, x.k.Dur) })
		for _, c := range l[:min(len(l), s.n)] {
			if c.fs == nil {
				c.fs = s.net.mostly(c.k)
			}
			if c.fs == nil {
				c.fs = notUnwound
			}
			a.add(c.k, c.fs, int64(c.k.Dur))
		}
	}
	return a.flush(start, dur)
}
