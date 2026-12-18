package main

import (
	"fmt"
	"strings"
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
	Op        string // prioby_fileio: read or write
}

type cell struct {
	frames []frame
	value  int64
	count  int64
}

// agg sums values per (series, stack) between flushes.
type agg struct {
	mu         sync.Mutex
	name       string // __name__ label, e.g. prioby_net
	sampleType string // e.g. wait
	unit       string // e.g. nanoseconds
	data       map[seriesKey]map[string]*cell
}

func newAgg(name, sampleType, unit string) *agg {
	return &agg{name: name, sampleType: sampleType, unit: unit, data: map[seriesKey]map[string]*cell{}}
}

func stackKey(fs []frame) string {
	var b strings.Builder
	for _, f := range fs {
		fmt.Fprintf(&b, "%s|%s|%d|%x|%s;", f.Fn, f.File, f.Line, f.Addr, f.BuildID)
	}
	return b.String()
}

func (a *agg) add(k seriesKey, fs []frame, value int64) { a.addN(k, fs, value, 1) }

// addN adds n calls that took value in all.
func (a *agg) addN(k seriesKey, fs []frame, value, n int64) {
	a.mu.Lock()
	defer a.mu.Unlock()
	m := a.data[k]
	if m == nil {
		m = map[string]*cell{}
		a.data[k] = m
	}
	sk := stackKey(fs)
	c := m[sk]
	if c == nil {
		c = &cell{frames: fs}
		m[sk] = c
	}
	c.value += value
	c.count += n
}

type series struct {
	labels map[string]string
	prof   *profile.Profile
}

// flush turns the sums into one pprof per series and resets them.
func (a *agg) flush(start time.Time, dur time.Duration) []series {
	a.mu.Lock()
	data := a.data
	a.data = map[seriesKey]map[string]*cell{}
	a.mu.Unlock()

	var out []series
	for k, cells := range data {
		st := []*profile.ValueType{{Type: a.sampleType, Unit: a.unit}, {Type: "calls", Unit: "count"}}
		if a.sampleType == "calls" { // prioby_calls: the value is the call count already
			st = st[:1]
		}
		p := &profile.Profile{
			SampleType:    st,
			PeriodType:    &profile.ValueType{Type: "calls", Unit: "count"},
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
		if k.Op != "" {
			labels["op"] = k.Op
		}
		out = append(out, series{labels: labels, prof: p})
	}
	return out
}
