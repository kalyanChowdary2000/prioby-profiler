package main

import (
	"os"
	"runtime"
	"testing"
	"time"
)

// sums: value and count per stack (first frame) over all series of a flush.
func sums(ss []series) map[string][2]int64 {
	out := map[string][2]int64{}
	for _, s := range ss {
		for _, smp := range s.prof.Sample {
			fn := smp.Location[0].Line[0].Function.Name
			v := out[fn]
			out[fn] = [2]int64{v[0] + smp.Value[0], v[1] + smp.Value[1]}
		}
	}
	return out
}

func TestShareExactAndProportional(t *testing.T) {
	a := newAgg("prioby_net", "net_wait", "nanoseconds")
	k := seriesKey{Comm: "app", Container: "c1", PID: 1, DPort: 5432}
	cn, cc := coinClaim(10, 2) // 30 ns, 3 events
	a.addW(k, []frame{{Fn: "a"}}, 10, cn, cc)
	a.addW(k, []frame{{Fn: "a"}}, 10, cn, cc)
	cn, cc = coinClaim(20, 2) // 60 ns, 3 events
	a.addW(k, []frame{{Fn: "b"}}, 20, cn, cc)
	a.addW(k, dropFrames, 20, cn, cc)                                   // counted elsewhere: takes its share, then left out
	a.addRest(seriesKey{PID: 1, DPort: 5432}, 1000, 10)                 // claims ns 60:60:60, events 6:3:3
	a.addRest(seriesKey{PID: 1, DPort: 5432, Start: 5, Dur: 9}, 200, 2) // same series once reduced
	got := sums(a.flush(time.Unix(0, 0), time.Second))
	// ns 1200 in thirds: 400 each; events 12 by 6:3:3 with floor rounding: 6, 3, 3
	want := map[string][2]int64{"a": {20 + 400, 2 + 6}, "b": {20 + 400, 1 + 3}}
	if len(got) != len(want) || got["a"] != want["a"] || got["b"] != want["b"] {
		t.Fatalf("got %v, want %v", got, want)
	}
}

func TestShareRounding(t *testing.T) {
	a := newAgg("prioby_net", "net_wait", "nanoseconds")
	k := seriesKey{PID: 1}
	for _, fn := range []string{"a", "b", "c"} {
		a.addW(k, []frame{{Fn: fn}}, 0, 1, 1)
	}
	a.addRest(k, 100, 10)
	var ns, n int64
	for _, v := range sums(a.flush(time.Unix(0, 0), time.Second)) {
		ns, n = ns+v[0], n+v[1]
		if v[0] < 33 || v[0] > 34 || v[1] < 4 || v[1] > 5 {
			t.Fatalf("uneven share %v", v)
		}
	}
	if ns != 100 || n != 13 {
		t.Fatalf("sums %d ns %d events, want 100 and 13", ns, n)
	}
}

func TestShareNotUnwound(t *testing.T) {
	a := newAgg("prioby_in", "request_time", "nanoseconds")
	pid := int64(os.Getpid())
	a.addW(seriesKey{PID: pid, Route: "GET /a"}, []frame{{Fn: "a"}}, 5, 0, 0) // no claim: s = 0
	a.addRest(seriesKey{PID: pid, Route: "GET /b"}, 70, 7)
	ss := a.flush(time.Unix(0, 0), time.Second)
	got := sums(ss)
	if got["a"] != [2]int64{5, 1} || got[notUnwound[0].Fn] != [2]int64{70, 7} {
		t.Fatalf("got %v", got)
	}
	for _, s := range ss {
		if s.labels["route"] == "GET /b" && s.labels["comm"] == "" {
			t.Fatalf("not-unwound series has no comm: %v", s.labels)
		}
	}
}

func TestNextShift(t *testing.T) {
	for _, c := range []struct {
		v            uint32
		rate, budget float64
		want         uint32
	}{
		{6, 31, 30, 7},    // just over: one step
		{6, 120, 30, 8},   // 4x: two steps
		{6, 125, 30, 9},   // over 4x: three
		{6, 20, 30, 6},    // within [budget/4, budget]: stays
		{6, 7, 30, 5},     // under a quarter: one down
		{0, 0, 30, 0},     // lower limit
		{19, 1e9, 30, 20}, // upper limit
	} {
		if got := nextShift(c.v, c.rate, c.budget, 0, 20); got != c.want {
			t.Errorf("nextShift(%d, %v, %v) = %d, want %d", c.v, c.rate, c.budget, got, c.want)
		}
	}
	if got := nextShift(24, 0, 30, 17, 40); got != 23 {
		t.Errorf("down from 24: %d", got)
	}
	if got := nextShift(17, 0, 30, 17, 40); got != 17 {
		t.Errorf("at the lower limit 17: %d", got)
	}
}

func TestClaims(t *testing.T) {
	if n, c := coinClaim(10, 0); n != 0 || c != 0 {
		t.Fatalf("s=0 claims %v %v", n, c)
	}
	if n, c := ppsClaim(1<<10, 12); n != 3<<10 || c != 3 { // drawn with p = 1/4
		t.Fatalf("pps claims %v %v", n, c)
	}
	if n, c := ppsClaim(1<<12, 12); n != 0 || c != 0 {
		t.Fatalf("a wait of T or more is exact: %v %v", n, c)
	}
}

// id packs a stack id as bpf/sample.h and net.bpf.c next_id do.
func id(cpu, bits, s, counter uint64) uint64 { return cpu<<48 | bits | s<<40 | counter&(1<<40-1) }

func TestSampledIDs(t *testing.T) {
	r := &traceReporter{net: newAgg("prioby_net", "net_wait", "nanoseconds"), slow: newSlowest(5), j: newJoiner(),
		in: newAgg("prioby_in", "request_time", "nanoseconds"), inj: newJoiner(), routes: newRoutes()}
	now := time.Now()
	// not unwound: summed at once, never in the joiner
	r.onDur(id(3, noStackBit, 6, 1<<40|5), netEvent{pid: 7, dur: 100, dport: 5432})
	r.onReq(id(3, noStackBit, 6, 6), netEvent{pid: 7, dur: 100, dport: 80, status: 200, line: "GET / HTTP/1.1"})
	if len(r.j.pending) != 0 || len(r.inj.pending) != 0 || len(r.net.rest) != 1 || len(r.in.rest) != 1 {
		t.Fatalf("pending %d %d, rest %d %d", len(r.j.pending), len(r.inj.pending), len(r.net.rest), len(r.in.rest))
	}
	// unwound, handed off: the waker's id keeps its bit and s; the round joins and carries s
	w := id(3, wakerBit, 6, 7)
	if w&noStackBit != 0 || idShift(w) != 6 {
		t.Fatalf("waker id %x", w)
	}
	r.j.addWaker(w, []frame{{Fn: "caller"}}, now)
	rid := id(3, 0, 6, 8)
	r.onDur(rid, netEvent{pid: 7, dur: 100, dport: 5432, wid: w})
	if h, ok := r.j.addStack(rid, seriesKey{Comm: "app", PID: 7}, []frame{{Fn: "writer"}}, now); ok {
		r.round(h)
	}
	if len(r.j.pending) != 0 || len(r.j.wakers) != 0 || r.missed.Load() != 0 {
		t.Fatal("round or waker not joined")
	}
	got := sums(r.net.flush(now, time.Second))
	// the round claims 63 x 100 ns and 63 calls; the one round not unwound (100 ns) is in its series
	if got["writer"] != [2]int64{200, 2} {
		t.Fatalf("got %v", got)
	}
}

func TestOwnGapHalfBudget(t *testing.T) {
	if perSec, budget := float64(time.Second)/float64(ownGap()), float64(walksPerCPU*runtime.NumCPU()); perSec > budget/2*1.001 { // 0.1%: the gap is whole ns
		t.Fatalf("own walks %.2f/s, over half the budget %.0f/s", perSec, budget)
	}
}

func TestSlowestOff(t *testing.T) {
	s := newSlowest(0)
	s.add(seriesKey{PID: 1, Dur: 5, Start: 1}, nil) // -slow 0: nothing kept, no panic
	if out := s.flush(time.Unix(0, 0), time.Second); len(out) != 0 {
		t.Fatalf("got %d series", len(out))
	}
	s = newSlowest(1)
	for _, d := range []uint64{5, 9, 7} {
		s.add(seriesKey{Comm: "a", PID: 1, Dur: d, Start: int64(d)}, []frame{{Fn: "f"}})
	}
	if out := s.flush(time.Unix(0, 0), time.Second); len(out) != 1 || out[0].labels["duration"] != "9" {
		t.Fatalf("got %v", out)
	}
}

// The stack key keeps the old text form, and adding to an existing stack allocates nothing.
func TestStackKey(t *testing.T) {
	fs := []frame{{Fn: "main.save", File: "main.go", Line: 42}, {Addr: 0x1f2e, BuildID: "abc"}}
	if got := string(appendStackKey(nil, fs)); got != "main.save|main.go|42|0|;||0|1f2e|abc;" {
		t.Fatalf("key %q", got)
	}
	if string(appendStackKey(nil, fs[:1])) == string(appendStackKey(nil, []frame{{Fn: "main.save", File: "main.go", Line: 4}})) {
		t.Fatal("different lines, same key")
	}
	a := newAgg("prioby_lock", "lock_wait", "nanoseconds")
	k := seriesKey{Comm: "app", PID: 1}
	a.addW(k, fs, 1, 0, 0)
	if n := testing.AllocsPerRun(100, func() { a.addW(k, fs, 1, 0, 0) }); n != 0 {
		t.Errorf("%v allocations per event on a known stack", n)
	}
	if got := sums(a.flush(time.Unix(0, 0), time.Second)); got["main.save"] != [2]int64{102, 102} { // AllocsPerRun runs it once more to warm up
		t.Fatalf("sums %v", got)
	}
}
