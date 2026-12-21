package main

import (
	"fmt"
	"math"
	"strconv"
	"sync"
	"time"

	"github.com/google/pprof/profile"

	"go.opentelemetry.io/ebpf-profiler/libpf"
)

// frame is a copy of one libpf frame: named (runtime, Go, kernel) or a native
// address with its build ID for server-side symbolization.
type frame struct {
	Fn, File string
	Line     int64
	Addr     uint64
	BuildID  string
	MapFile  string
	Kernel   bool
}

func toFrames(t *libpf.Trace) []frame {
	out := make([]frame, 0, len(t.Frames))
	for _, h := range t.Frames {
		f := h.Value()
		fr := frame{Fn: f.FunctionName.String(), File: f.SourceFile.String(), Line: int64(f.SourceLine), Kernel: f.Type == libpf.KernelFrame}
		if fr.Fn == "" {
			fr.Addr = uint64(f.AddressOrLineno)
			if f.Mapping.Valid() {
				mf := f.Mapping.Value().File.Value()
				fr.MapFile = mf.FileName.String()
				// Same join key as parca-agent (reporter/frames.go), so the server finds
				// the debuginfo that the stock agent uploaded.
				fr.BuildID = mf.GnuBuildID
				if fr.BuildID == "" {
					fr.BuildID = mf.FileID.StringNoQuotes()
				}
			}
		}
		out = append(out, fr)
	}
	return out
}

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
}

// agg sums values per (series, stack) between flushes.
type agg struct {
	mu         sync.Mutex
	name       string // __name__ label, e.g. prioby_net
	sampleType string // e.g. wait
	unit       string // e.g. nanoseconds
	count      string // the count's sample and period type: calls, pauses (prioby_gc) or requests (prioby_in)
	opLabel    string // the label of seriesKey.Op: op, or lock (prioby_lock)
	data       map[seriesKey]map[string]*cell
	rest       map[seriesKey]*cell // events not unwound, by restKey: exact sums, shared at flush
	buf        []byte              // the stack key of the event being added (cellOf), reused under mu
}

func newAgg(name, sampleType, unit string) *agg {
	return &agg{name: name, sampleType: sampleType, unit: unit, count: "calls", opLabel: "op", data: map[seriesKey]map[string]*cell{}, rest: map[seriesKey]*cell{}}
}

// appendStackKey appends the key that tells stack fs apart within a series to b. It runs for every
// stack received, so it formats nothing and allocates only when b must grow.
func appendStackKey(b []byte, fs []frame) []byte {
	for _, f := range fs {
		b = append(append(b, f.Fn...), '|')
		b = append(append(b, f.File...), '|')
		b = append(strconv.AppendInt(b, f.Line, 10), '|')
		b = append(strconv.AppendUint(b, f.Addr, 16), '|')
		b = append(append(b, f.BuildID...), ';')
	}
	return b
}

func (a *agg) add(k seriesKey, fs []frame, value int64) { a.addN(k, fs, value, 1) }

// addN adds n calls that took value in all.
func (a *agg) addN(k seriesKey, fs []frame, value, n int64) {
	a.mu.Lock()
	defer a.mu.Unlock()
	c := cellOf(a.data, k, fs, &a.buf)
	c.value += value
	c.count += n
}

// addW adds one unwound event plus its claim on the events of its series that were not unwound
// (coinClaim, ppsClaim). fs dropFrames: the event takes its share at flush, then both are left out.
func (a *agg) addW(k seriesKey, fs []frame, value int64, claimNs, claimN float64) {
	a.mu.Lock()
	defer a.mu.Unlock()
	c := cellOf(a.data, k, fs, &a.buf)
	c.value += value
	c.count++
	c.claimNs += claimNs
	c.claimN += claimN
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

// cellOf finds or makes the cell of stack fs in series k; buf is scratch for its key (a new cell's key is copied).
func cellOf(data map[seriesKey]map[string]*cell, k seriesKey, fs []frame, buf *[]byte) *cell {
	m := data[k]
	if m == nil {
		m = map[string]*cell{}
		data[k] = m
	}
	*buf = appendStackKey((*buf)[:0], fs)
	c := m[string(*buf)] // no copy for a lookup
	if c == nil {
		c = &cell{frames: fs}
		m[string(*buf)] = c
	}
	return c
}

// dropFrames marks unwound events that another probe already counts (addW).
var dropFrames = []frame{{Fn: "[counted elsewhere]"}}

var dropKey = string(appendStackKey(nil, dropFrames))

// notUnwound is the frame of a series' events not unwound when none of its events was.
var notUnwound = []frame{{Fn: "[not unwound]"}}

// share gives each rest's exact sums to the cells of its series in proportion to their claims, then
// removes the dropFrames cells with their share. A rest with no claims goes under notUnwound.
func share(data map[seriesKey]map[string]*cell, rest map[seriesKey]*cell) {
	var buf []byte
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
		if len(cs) == 0 {
			k := procs.key(uint32(rk.PID))
			rk.Comm, rk.Container = k.Comm, k.Container
			c := cellOf(data, rk, notUnwound, &buf)
			c.value += r.value
			c.count += r.count
			continue
		}
		ns, n := make([]float64, len(cs)), make([]float64, len(cs))
		for i, c := range cs {
			ns[i], n[i] = c.claimNs, c.claimN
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
	a.data, a.rest = map[seriesKey]map[string]*cell{}, map[seriesKey]*cell{}
	a.mu.Unlock()
	share(data, rest)

	var out []series
	for k, cells := range data {
		st := []*profile.ValueType{{Type: a.sampleType, Unit: a.unit}, {Type: a.count, Unit: "count"}}
		if a.sampleType == "calls" { // prioby_calls: the value is the call count already
			st = st[:1]
		}
		p := &profile.Profile{
			SampleType:    st,
			PeriodType:    &profile.ValueType{Type: a.count, Unit: "count"},
			Period:        1,
			TimeNanos:     start.UnixNano(),
			DurationNanos: dur.Nanoseconds(),
		}
		funcs := map[string]*profile.Function{}
		locs := map[string]*profile.Location{}
		maps := map[string]*profile.Mapping{}
		for _, c := range cells {
			s := &profile.Sample{Value: []int64{c.value, c.count}[:len(st)]}
			for _, f := range c.frames { // libpf order is leaf first, like pprof
				lk := fmt.Sprintf("%s|%s|%d|%x|%s", f.Fn, f.File, f.Line, f.Addr, f.BuildID)
				l := locs[lk]
				if l == nil {
					l = &profile.Location{ID: uint64(len(p.Location) + 1)}
					if f.Fn != "" {
						fk := f.Fn + "|" + f.File
						fn := funcs[fk]
						if fn == nil {
							fn = &profile.Function{ID: uint64(len(p.Function) + 1), Name: f.Fn, SystemName: f.Fn, Filename: f.File}
							funcs[fk] = fn
							p.Function = append(p.Function, fn)
						}
						l.Line = []profile.Line{{Function: fn, Line: f.Line}}
					} else {
						l.Address = f.Addr
						if f.BuildID != "" {
							m := maps[f.BuildID]
							if m == nil {
								// Whole-address-space mapping: the server then treats the
								// address as already ELF-relative (parca symbolizer/normalize.go).
								m = &profile.Mapping{ID: uint64(len(p.Mapping) + 1), Start: 0, Limit: ^uint64(0), Offset: 0, File: f.MapFile, BuildID: f.BuildID}
								maps[f.BuildID] = m
								p.Mapping = append(p.Mapping, m)
							}
							l.Mapping = m
						}
					}
					locs[lk] = l
					p.Location = append(p.Location, l)
				}
				s.Location = append(s.Location, l)
			}
			p.Sample = append(p.Sample, s)
		}
		labels := map[string]string{"__name__": a.name, "comm": k.Comm, "pid": fmt.Sprint(k.PID)}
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
		out = append(out, series{labels: labels, prof: p})
	}
	return out
}

// cpuHz is the tracer's perf sampling rate (-ruby-cpu), the stock agent's default.
const cpuHz = 19

// cpuSeries gives flushed CPU samples (one per sample, agg value and count 1 each) the Bun SDK's prioby_cpu types:
// samples/count and cpu/nanoseconds, period cpu/nanoseconds, so the UI and compare read both alike.
func cpuSeries(ss []series) []series {
	const period = int64(1e9) / cpuHz // the tracer's own period (tracer/systemconfig.go)
	for _, s := range ss {
		p := s.prof
		p.SampleType = []*profile.ValueType{{Type: "samples", Unit: "count"}, {Type: "cpu", Unit: "nanoseconds"}}
		p.PeriodType, p.Period = &profile.ValueType{Type: "cpu", Unit: "nanoseconds"}, period
		for _, x := range p.Sample {
			x.Value[1] = x.Value[0] * period
		}
	}
	return ss
}

// slowest keeps the n slowest network calls of each process in the window (-slow, default 1), each written as its
// own prioby_slow series (labels start, duration, dport, phase, proto, reply) with its stack: n new Parca series
// per process and window, so n stays small. 0: none.
type slowest struct {
	mu sync.Mutex
	n  int
	by map[int64][]slowCall // pid -> at most n calls, in no order
}

type slowCall struct {
	k  seriesKey
	fs []frame
}

func newSlowest(n int) *slowest { return &slowest{n: n, by: map[int64][]slowCall{}} }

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
	if len(l) < s.n {
		s.by[k.PID] = append(l, slowCall{k, fs})
		return
	}
	m := 0
	for i := range l {
		if l[i].k.Dur < l[m].k.Dur {
			m = i
		}
	}
	if k.Dur > l[m].k.Dur {
		l[m] = slowCall{k, fs}
	}
}

func (s *slowest) flush(start time.Time, dur time.Duration) []series {
	s.mu.Lock()
	by := s.by
	s.by = map[int64][]slowCall{}
	s.mu.Unlock()
	a := newAgg("prioby_slow", "net_wait", "nanoseconds")
	for _, l := range by {
		for _, c := range l {
			if c.k.Comm == "" { // a call not unwound (netCall): its process named here, not per event
				k := procs.key(uint32(c.k.PID))
				c.k.Comm, c.k.Container = k.Comm, k.Container
			}
			a.add(c.k, c.fs, int64(c.k.Dur))
		}
	}
	return a.flush(start, dur)
}
