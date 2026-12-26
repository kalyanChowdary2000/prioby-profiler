package main

import (
	"fmt"
	"maps"
	"math"
	"os"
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
	a.addW(k, []frame{marker("a")}, 10, cn, cc)
	a.addW(k, []frame{marker("a")}, 10, cn, cc)
	cn, cc = coinClaim(20, 2) // 60 ns, 3 events
	a.addW(k, []frame{marker("b")}, 20, cn, cc)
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
		a.addW(k, []frame{marker(fn)}, 0, 1, 1)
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
	a.addW(seriesKey{PID: pid, Route: "GET /a"}, []frame{marker("a")}, 5, 0, 0) // no claim: s = 0
	a.addRest(seriesKey{PID: pid, Route: "GET /b"}, 70, 7)
	ss := a.flush(time.Unix(0, 0), time.Second)
	got := sums(ss)
	if got["a"] != [2]int64{5, 1} || got[fnOf(notUnwound[0])] != [2]int64{70, 7} {
		t.Fatalf("got %v", got)
	}
	for _, s := range ss {
		if s.labels["route"] == "GET /b" && s.labels["comm"] == "" {
			t.Fatalf("not-unwound series has no comm: %v", s.labels)
		}
	}
}

// Waits are picked by their length, and what was not picked is shared by it: a function with long ones and one with short ones
// each keep their own, also in a window with no stack of either. A length that never had one goes to the stacks of the next one, or
// to none.
func TestShareByLength(t *testing.T) {
	a := newAgg("prioby_fsync", "fsync_wait", "nanoseconds")
	of := func(dur uint64) seriesKey { return seriesKey{PID: 1 << 30, Op: "fsync", Len: lenOf(dur)} }
	pick := func(fn string, dur uint64) {
		ns, n := ppsClaim(dur, 30)
		a.addW(of(dur), []frame{marker(fn)}, int64(dur), ns, n)
	}
	pick("save", 2<<30) // so long that it was certain to be picked: it stands for no other
	pick("log", 1<<22)
	for _, want := range []map[string][2]int64{
		{"save": {4 << 30, 2}, "log": {1<<22 + 1<<28, 1 + 64}},
		{"save": {2 << 30, 1}, "log": {1 << 28, 64}},
	} {
		a.addRest(of(2<<30), 2<<30, 1)
		a.addRest(of(1<<22), 1<<28, 64)
		if got := sums(a.flush(time.Unix(0, 0), 10*time.Second)); !maps.Equal(got, want) {
			t.Fatalf("got %v, want %v", got, want)
		}
	}
	a.addRest(of(1<<20), 1<<25, 32)
	a.addRest(of(1<<12), 1<<20, 256)
	if got, want := sums(a.flush(time.Unix(0, 0), 10*time.Second)), map[string][2]int64{"log": {1 << 25, 32}, fnOf(notUnwound[0]): {1 << 20, 256}}; !maps.Equal(got, want) {
		t.Fatalf("lengths without a stack: got %v, want %v", got, want)
	}
	for _, d := range []uint64{0, 1, 3, 4, 15, 16, 1 << 20, 1<<22 - 1, 1 << 40, math.MaxUint64} {
		if n := lenOf(d); d > 0 && (float64(d) < math.Pow(4, float64(n-1)) || float64(d) > math.Pow(4, float64(n))) || n == 0 {
			t.Errorf("lenOf(%d) = %d", d, n)
		}
	}
}

// Stacks known from earlier windows take turns: one row a window, and in the end what each stands for. Not once another program runs
// under the pid.
func TestTurn(t *testing.T) {
	a := newAgg("prioby_fsync", "fsync_wait", "nanoseconds")
	k := seriesKey{Comm: "app", PID: 1 << 30, Len: lenOf(1 << 20)}
	for fn, n := range map[string]float64{"often": 60, "seldom": 20} {
		a.addW(k, []frame{marker(fn)}, 1<<20, 0, n-1)
	}
	a.flush(time.Unix(0, 0), 0)
	got := map[string]int64{}
	for range 40 {
		a.addRest(k, 10<<20, 10)
		one := sums(a.flush(time.Unix(0, 0), 0))
		if len(one) != 1 {
			t.Fatalf("%d rows in a window: %v", len(one), one)
		}
		for fn, v := range one {
			got[fn] += v[1]
		}
	}
	if want := map[string]int64{"often": 300, "seldom": 100}; !maps.Equal(got, want) {
		t.Fatalf("got %v, want %v", got, want)
	}
	if fs := turn(a.known, seriesKey{Comm: "other", PID: k.PID, Len: k.Len}, 1); fnOf(fs[0]) != fnOf(notUnwound[0]) {
		t.Fatalf("another program got %v", fnOf(fs[0]))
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

// id packs a stack id as bpf/shape.h and net.bpf.c next_id do.
func id(cpu, bits, s, counter uint64) uint64 { return cpu<<48 | bits | s<<40 | counter&(1<<38-1) }

func TestSampledIDs(t *testing.T) {
	r := newTraceReporter(5)
	now := time.Now()
	// not unwound: summed at once, never in the joiner
	r.onDur(id(3, noStackBit, 6, 1<<40|5), netEvent{pid: 7, dur: 100, dport: 5432}, false)
	r.onReq(id(3, noStackBit, 6, 6), netEvent{pid: 7, dur: 100, dport: 80, status: 200, line: "GET / HTTP/1.1"}, false)
	if len(r.j.pending) != 0 || len(r.inj.pending) != 0 || len(r.net.rest) != 1 || len(r.in.rest) != 1 {
		t.Fatalf("pending %d %d, rest %d %d", len(r.j.pending), len(r.inj.pending), len(r.net.rest), len(r.in.rest))
	}
	// unwound, handed off: the waker's id keeps its bit and s; the call joins and carries s
	w := id(3, wakerBit|2<<38, 6, 7)
	if w&noStackBit != 0 || idShift(w) != 6 || idStream(w) != 2 {
		t.Fatalf("waker id %x", w)
	}
	r.j.addWaker(w, []frame{marker("caller")}, now)
	rid := id(3, 0, 6, 8)
	r.onDur(rid, netEvent{pid: 7, dur: 100, dport: 5432, wid: w}, false)
	if h, ok := r.j.addStack(rid, seriesKey{Comm: "app", PID: 7}, []frame{marker("writer")}, now); ok {
		r.round(h)
	}
	if len(r.j.pending) != 0 || len(r.j.wakers) != 0 || r.missed.Load() != 0 {
		t.Fatal("call or waker not joined")
	}
	got := sums(r.net.flush(now, time.Second))
	// the call claims 63 x 100 ns and 63 calls; the one call not unwound (100 ns) is in its series
	if got["writer"] != [2]int64{200, 2} {
		t.Fatalf("got %v", got)
	}
}

// Calls not unwound go to the stacks of their own shape: in their latency bucket where one was unwound there, else
// to those the shape's calls came from in the last minutes, never to another shape's.
func TestShapes(t *testing.T) {
	a := newAgg("prioby_net", "net_wait", "nanoseconds")
	call := func(fp uint32, le uint64) seriesKey {
		return seriesKey{PID: 1 << 30, DPort: 5432, Proto: "tcp", Le: le, Shape: fp}
	}
	flush := func(dur time.Duration) map[string][2]int64 { return sums(a.flush(time.Unix(0, 0), dur)) }
	fast, slow := uint64(1<<20), uint64(1<<30)
	busy, rare := []frame{marker("busy")}, []frame{marker("rare")}
	cn, cc := coinClaim(10, 4)
	a.addW(call(3, fast), busy, 10, cn, cc)
	a.addW(call(5, fast), rare, 50, 0, 0) // the first of its period: stands for itself
	a.addRest(call(3, fast), 150, 15)
	a.addRest(call(5, slow), 7000, 1) // slow, and not unwound
	a.addRest(call(0, fast), 9, 1)    // too many new shapes at once: nothing known
	got := flush(10 * time.Second)
	if got["busy"] != [2]int64{160, 16} || got["rare"] != [2]int64{7050, 2} || got[fnOf(notUnwound[0])] != [2]int64{9, 1} {
		t.Fatalf("got %v", got)
	}
	a.addRest(call(5, slow), 7000, 1) // a later window with no call of it unwound
	if got := flush(time.Minute); got["rare"] != [2]int64{7000, 1} || len(got) != 1 {
		t.Fatalf("a later window: %v", got)
	}
	if fs := a.mostly(call(5, 0)); len(fs) != 1 || fnOf(fs[0]) != "rare" {
		t.Fatalf("mostly: %v", fs)
	}
	for range 5 {
		flush(time.Minute)
	}
	a.addRest(call(5, slow), 7000, 1)
	if got := flush(time.Minute); got[fnOf(notUnwound[0])] != [2]int64{7000, 1} || len(a.known) != 0 {
		t.Fatalf("forgotten after some minutes: %v, %d known", got, len(a.known))
	}

	// one series in Parca, whatever the number of shapes
	a.addW(call(3, fast), busy, 10, 0, 0)
	a.addW(call(5, fast), rare, 10, 0, 0)
	a.addW(call(7, fast), rare, 10, 0, 0)
	if ss := a.flush(time.Unix(0, 0), time.Second); len(ss) != 1 || len(ss[0].prof.Sample) != 2 {
		t.Fatalf("series: %v", ss)
	}
}

// A slow call that was not unwound gets the function its shape's calls come from, if that is one; none that is counted elsewhere is kept.
func TestSlowestNotUnwound(t *testing.T) {
	r := newTraceReporter(1)
	call := func(pid, fp uint32) seriesKey {
		return seriesKey{Comm: fmt.Sprint("app-", pid), PID: int64(pid), DPort: 5432, Shape: fp}
	}
	at := func(line uint64) []frame { return []frame{nativeFrame("app", line), marker("export")} } // two places in one function
	r.netCall(call(1, 3), at(1), 10, 1, 0, 0)
	r.netCall(call(1, 3), at(2), 10, 2, 0, 0)
	r.netCall(call(1, 3), nil, 9000, 3, 0, 0)
	r.netCall(call(2, 3), []frame{marker("a")}, 10, 1, 0, 0) // two functions make its calls
	r.netCall(call(2, 3), []frame{marker("b")}, 10, 2, 0, 0)
	r.netCall(call(2, 3), nil, 9000, 3, 0, 0)
	r.netCall(call(3, 3), dropFrames, 10, 1, 0, 0) // timed under its caller
	r.netCall(call(3, 3), nil, 9000, 2, 0, 0)
	r.netCall(call(4, 3), nil, 9000, 2, 0, 0) // known only after it was kept
	r.netCall(call(4, 3), dropFrames, 10, 1, 0, 0)
	r.net.flush(time.Unix(0, 0), time.Second)
	got := map[string]string{}
	for _, s := range r.slow.flush(time.Unix(0, 0), time.Second) {
		l := s.prof.Sample[0].Location
		got[s.labels["comm"]] = l[len(l)-1].Line[0].Function.Name + " " + s.labels["duration"]
	}
	if want := map[string]string{"app-1": "export 9000", "app-2": "[not unwound] 9000"}; !maps.Equal(got, want) {
		t.Fatalf("got %v, want %v", got, want)
	}
}

// The period of a stream of calls settles where it costs at most the budget.
func TestPeriodBudget(t *testing.T) {
	const budget = 16.0
	for _, c := range []struct {
		shapes int
		want   uint32 // the period, 2^want ns; over periodMax: fewer picks
	}{{1, 30}, {5, 33}, {30, 34}, {100, 36}, {500, 39}, {5000, 40}} {
		s := &stream{v: 33, lo: 27, hi: 40, period: true}
		var due, total float64
		for sec := range 1200 {
			p := min(s.v, periodMax)
			picks := 6 / float64(uint64(1)<<(s.v-p)) // four to eight, halved with each step over the longest period
			due += (1 + picks) * float64(c.shapes) * 1e9 / float64(uint64(1)<<p)
			s.n.Add(uint64(due))
			if sec >= 600 {
				total += math.Floor(due)
			}
			due -= math.Floor(due)
			s.v = s.next(budget)
		}
		if rate := total / 600; s.v != c.want || rate > budget && s.v < s.hi {
			t.Errorf("%d shapes: period 2^%d ns, want 2^%d; %.1f walks a second", c.shapes, s.v, c.want, rate)
		}
	}
}

func TestSlowestOff(t *testing.T) {
	net := newAgg("prioby_net", "net_wait", "nanoseconds")
	s := newSlowest(0, net)
	s.add(seriesKey{PID: 1, Dur: 5, Start: 1}, nil) // -slow 0: nothing kept, no panic
	if out := s.flush(time.Unix(0, 0), time.Second); len(out) != 0 {
		t.Fatalf("got %d series", len(out))
	}
	s = newSlowest(1, net)
	for _, d := range []uint64{5, 9, 7} {
		s.add(seriesKey{Comm: "a", PID: 1, Dur: d, Start: int64(d)}, []frame{marker("f")})
	}
	if out := s.flush(time.Unix(0, 0), time.Second); len(out) != 1 || out[0].labels["duration"] != "9" {
		t.Fatalf("got %v", out)
	}
}

// Adding to a stack already seen allocates nothing: it runs for every event.
func TestStackKey(t *testing.T) {
	fs := []frame{marker("main.save"), nativeFrame("app", 0x1f2e)}
	if keyOf(fs) != keyOf([]frame{marker("main.save"), nativeFrame("app", 0x1f2e)}) || keyOf(fs) == keyOf(fs[:1]) || keyOf(fs) == keyOf([]frame{fs[1], fs[0]}) {
		t.Fatal("equal stacks must have one key, others another")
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
