package main

import (
	"fmt"
	"math"
	"slices"
	"sort"
	"strconv"
	"strings"
	"testing"
	"time"
	"unique"

	"go.opentelemetry.io/ebpf-profiler/libpf"
)

func TestJoinEitherOrder(t *testing.T) {
	j := newJoiner()
	now := time.Unix(100, 0)
	k := seriesKey{Comm: "app", PID: 7}
	fr := []frame{marker("listProducts")}

	if _, ok := j.addStack(1, k, fr, now); ok {
		t.Fatal("stack alone must not complete a round")
	}
	h, ok := j.addDur(1, netEvent{dur: 30e6, dport: 5432, kind: kindConnect | 4, start: 99}, now)
	if !ok || h.dur != 30e6 || h.dport != 5432 || h.kind != kindConnect|4 || h.start != 99 || h.key != k || fnOf(h.frames[0]) != "listProducts" {
		t.Fatalf("stack then dur: got %+v %v", h, ok)
	}

	if _, ok := j.addDur(2, netEvent{dur: 60e6, dport: 8080}, now); ok {
		t.Fatal("dur alone must not complete a round")
	}
	h, ok = j.addStack(2, k, fr, now)
	if !ok || h.dur != 60e6 || h.dport != 8080 {
		t.Fatalf("dur then stack: got %+v %v", h, ok)
	}

	j.addDur(4, netEvent{dur: 7e6, pid: 42, dport: 5432}, now) // its stack never comes: its time is returned
	none := func(bool) map[uint64]bool { return map[uint64]bool{} }
	if durs := j.settle(now.Add(stackWait), false, none); len(durs) != 0 {
		t.Fatalf("given up too early: %+v", durs)
	}
	durs := j.settle(now.Add(stackWait+1), false, none)
	if len(j.pending) != 0 || j.dropped != 1 || len(durs) != 1 || durs[0].dur != 7e6 || durs[0].pid != 42 {
		t.Fatalf("settle: pending=%d dropped=%d durs=%+v", len(j.pending), j.dropped, durs)
	}
	j.addDur(5, netEvent{dur: 1}, now)
	if durs := j.settle(now, true, none); len(durs) != 1 { // the last flush waits for nothing
		t.Fatalf("final: %+v", durs)
	}
}

// A call keeps its stack for as long as it is open, however long that is.
func TestStackOfLongCall(t *testing.T) {
	j := newJoiner()
	now := time.Unix(100, 0)
	open := map[uint64]bool{1: true, wakerBit | 1: true}
	sweep := func(bool) map[uint64]bool { return open }
	for id := range uint64(2) {
		j.addStack(1+id, seriesKey{}, []frame{marker("export")}, now)
		j.addWaker(wakerBit|(1+id), []frame{marker("caller")}, now)
	}
	for i := range 100 {
		j.settle(now.Add(time.Duration(i)*time.Minute), false, sweep)
		if want := []int{2, 1}[min(i, 1)]; len(j.pending) != want || len(j.wakers) != want { // the other's end may still be on its way at the first sweep
			t.Fatalf("sweep %d: %d stacks, %d wakers", i, len(j.pending), len(j.wakers))
		}
	}
	delete(open, 1) // it ends: its event comes after a sweep that no longer found it
	j.settle(now, false, sweep)
	if h, ok := j.addDur(1, netEvent{dur: 6000e9, wid: wakerBit | 1}, now); !ok || fnOf(h.frames[0]) != "export" {
		t.Fatalf("got %+v %v", h, ok)
	}
	j.addStack(3, seriesKey{}, nil, now)
	for _, c := range []struct {
		after time.Duration
		left  int
	}{{time.Minute, 1}, {3 * time.Minute, 0}} { // the open calls cannot be read
		if j.settle(now.Add(c.after), false, func(bool) map[uint64]bool { return nil }); len(j.pending) != c.left {
			t.Fatalf("after %v: %d left", c.after, len(j.pending))
		}
	}
}

func TestWaker(t *testing.T) {
	j := newJoiner()
	now := time.Unix(100, 0)
	sender := []frame{kernelFrame("tcp_sendmsg"), marker("SocketConnection.DoSendAsync")}
	j.addWaker(wakerBit|9, []frame{kernelFrame("futex_wake"), marker("pthread_cond_signal"), marker("RedisCartStore.GetCartAsync")}, now)
	j.addStack(4, seriesKey{}, sender, now)
	h, _ := j.addDur(4, netEvent{dur: 1e6, wid: wakerBit | 9, dport: 6379}, now)
	fs, ok := j.withWaker(h)
	var names []string
	for _, f := range fs {
		names = append(names, fnOf(f))
	}
	if want := "tcp_sendmsg SocketConnection.DoSendAsync " + fnOf(handedOff) + " pthread_cond_signal RedisCartStore.GetCartAsync"; !ok || strings.Join(names, " ") != want {
		t.Fatalf("got %q %v, want %q", names, ok, want)
	}
	if _, ok := j.withWaker(h); ok { // taken once
		t.Fatal("a waker's stack is used by one round")
	}
	if fs, ok := j.withWaker(half{frames: sender}); !ok || len(fs) != 2 {
		t.Fatal("a round without a waker keeps its stack")
	}
}

func kernelFrame(fn string) frame {
	return unique.Make(libpf.Frame{Type: libpf.KernelFrame, FunctionName: libpf.Intern(fn)})
}

func nativeFrame(file string, addr uint64) frame {
	return unique.Make(libpf.Frame{Type: libpf.NativeFrame, AddressOrLineno: libpf.AddressOrLineno(addr),
		Mapping: libpf.NewFrameMapping(libpf.FrameMappingData{File: libpf.NewFrameMappingFile(libpf.FrameMappingFileData{FileName: libpf.Intern(file)})})})
}

func TestProfileBuild(t *testing.T) {
	a := newAgg("prioby_net", "wait", "nanoseconds")
	k := seriesKey{Comm: "app", PID: 7, Container: "abc"}
	leafFirst := []frame{kernelFrame("tcp_sendmsg"), unique.Make(libpf.Frame{Type: libpf.PythonFrame, FunctionName: libpf.Intern("listProducts"), SourceFile: libpf.Intern("shop.py"), SourceLine: 3}), nativeFrame("app", 0x1234)}
	a.add(k, leafFirst, 30)
	a.add(k, leafFirst, 50)
	a.add(k, append(slices.Clone(leafFirst[:2]), nativeFrame("app", 0x1238)), 20) // another address with the same name: the same stack
	out := a.flush(time.Unix(0, 0), 10*time.Second)
	if len(out) != 1 {
		t.Fatalf("series: %d", len(out))
	}
	p := out[0].prof
	if len(p.Sample) != 1 || p.Sample[0].Value[0] != 100 || p.Sample[0].Value[1] != 3 {
		t.Fatalf("sample: %+v", p.Sample)
	}
	if err := p.CheckValid(); err != nil {
		t.Fatal(err)
	}
	locs := p.Sample[0].Location
	if locs[0].Line[0].Function.Filename != "vmlinux" || locs[1].Line[0].Function.Name != "listProducts" || locs[1].Line[0].Line != 3 || locs[2].Line[0].Function.Name != "[app]" {
		t.Fatalf("locations: %+v", locs)
	}
	if len(a.flush(time.Unix(0, 0), time.Second)) != 0 {
		t.Fatal("flush must reset")
	}
}

func TestLatencyBuckets(t *testing.T) {
	for d, want := range map[uint64]uint64{0: 1 << 13, 8192: 1 << 13, 8193: 1 << 14, 30e6: 1 << 25, 1 << 36: 1 << 36, 1<<36 + 1: math.MaxUint64} {
		if got := leOf(d); got != want {
			t.Errorf("leOf(%d) = %d, want %d", d, got, want)
		}
	}
}

func TestNetLabels(t *testing.T) {
	a := newAgg("prioby_net", "net_wait", "nanoseconds")
	fr := []frame{marker("dial")}
	a.add(seriesKey{PID: 1, DPort: 5432, Kind: kindConnect | 4, Le: 1 << 20}, fr, 1)
	a.add(seriesKey{PID: 1, DPort: 53, Kind: kindUDP | 1, Le: math.MaxUint64}, fr, 1)
	a.add(seriesKey{PID: 1, DPort: 6379, Kind: 3}, fr, 1)
	a.add(seriesKey{PID: 1, DPort: 80, Kind: 15}, fr, 1) // unknown end: no reply label
	got := map[string]string{}
	for _, s := range a.flush(time.Unix(0, 0), time.Second) {
		got[s.labels["dport"]] = fmt.Sprint(s.labels["phase"], "/", s.labels["proto"], "/", s.labels["reply"], "/", s.labels["le"])
	}
	want := map[string]string{"5432": "connect//refused/1048576", "53": "/udp/none/+Inf", "6379": "//reset/", "80": "///"}
	if fmt.Sprint(got) != fmt.Sprint(want) {
		t.Fatalf("labels: got %v, want %v", got, want)
	}
}

func TestSlowest(t *testing.T) {
	s := newSlowest(2, newAgg("prioby_net", "net_wait", "nanoseconds"))
	for i, d := range []uint64{5, 50, 20, 1, 40} {
		s.add(seriesKey{PID: 7, DPort: 5432, Start: int64(100 + i), Dur: d}, []frame{marker("q")})
	}
	procs.m[8], procs.m[9] = seriesKey{Comm: "web", Container: "abc"}, seriesKey{Comm: "web", Container: "abc"} // two workers of one program
	defer func() { delete(procs.m, 8); delete(procs.m, 9) }()
	s.add(seriesKey{PID: 8, Start: 1, Dur: 3}, nil)
	s.add(seriesKey{PID: 9, Start: 2, Dur: 9}, nil)
	s.add(seriesKey{PID: 9, Start: 3, Dur: 6}, nil)
	out := s.flush(time.Unix(0, 0), time.Second)
	var got []string
	for _, x := range out {
		if x.labels["__name__"] != "prioby_slow" || x.prof.Sample[0].Value[0] != mustInt(x.labels["duration"]) {
			t.Fatalf("series: %v %v", x.labels, x.prof.Sample[0].Value)
		}
		got = append(got, x.labels["container_id"]+":"+x.labels["start"]+":"+x.labels["duration"])
	}
	sort.Strings(got)
	if want := ":101:50 :104:40 abc:2:9 abc:3:6"; strings.Join(got, " ") != want {
		t.Fatalf("got %q, want %q", got, want)
	}
	if len(s.flush(time.Unix(0, 0), time.Second)) != 0 {
		t.Fatal("flush must reset")
	}
}

func mustInt(s string) int64 {
	n, _ := strconv.ParseInt(s, 10, 64)
	return n
}

// Every network call carries proto (tcp for TCP rounds and connects), so a regex on proto can select them.
func TestNetCallProto(t *testing.T) {
	r := newTraceReporter(5)
	fr := []frame{marker("q")}
	r.netCall(seriesKey{PID: 1, DPort: 5432}, fr, 10, 1, 0, 0)
	r.netCall(seriesKey{PID: 1, DPort: 443, Kind: kindConnect}, fr, 10, 2, 0, 0)
	r.netCall(seriesKey{PID: 1, DPort: 53, Kind: kindUDP}, fr, 10, 3, 0, 0)
	r.netCall(seriesKey{PID: 1, DPort: 8080, Proto: "http"}, fr, 10, 4, 0, 0)
	r.netCall(seriesKey{PID: 1, Kind: kindUnix}, fr, 10, 5, 0, 0) // a Unix socket: no dport
	got := map[string]string{}
	for _, s := range r.net.flush(time.Unix(0, 0), time.Second) {
		got[s.labels["dport"]] = s.labels["proto"]
	}
	want := map[string]string{"5432": "tcp", "443": "tcp", "53": "udp", "8080": "http", "": "unix"}
	if fmt.Sprint(got) != fmt.Sprint(want) {
		t.Fatalf("proto: got %v, want %v", got, want)
	}
}

// A call that a sweep reports is counted once, whatever comes later: its end adds only the time since.
func TestSweptCalls(t *testing.T) {
	r := newTraceReporter(1)
	fr := []frame{marker("handler")}
	pid := int64(1 << 30)
	call := func(dur uint64) netEvent {
		return netEvent{dur: dur, pid: uint32(pid), dport: 80, fp: 9, start: 5, status: 200, line: "GET /a HTTP/1.1"}
	}
	stack := func(j *joiner, id uint64) half {
		h, _ := j.addStack(id, seriesKey{PID: pid}, fr, time.Now())
		return h
	}
	sums2 := func(a *agg) [2]int64 {
		return sums(a.flush(time.Unix(0, 0), 10*time.Second))["handler"]
	}
	for _, p := range []struct {
		name string
		j    *joiner
		a    *agg
		end  func(id uint64, e netEvent, sweep bool)
	}{{"net", r.j, r.net, r.onDur}, {"in", r.inj, r.in, r.onReq}} {
		quiet := func(bool) map[uint64]bool { return map[uint64]bool{1: true, 2: true} }
		stack(p.j, 1)
		p.j.settle(time.Now(), false, func(bool) map[uint64]bool {
			p.end(1, call(100), true)
			return quiet(false)
		})
		if got := sums2(p.a); got != [2]int64{100, 1} {
			t.Fatalf("%s: a call that fell silent: %v", p.name, got)
		}
		p.j.settle(time.Now(), false, func(bool) map[uint64]bool { // still silent
			p.end(1, call(100), true)
			return quiet(false)
		})
		p.end(1, call(100), false)
		if got := sums2(p.a); got != [2]int64{} || len(p.j.early) != 0 {
			t.Fatalf("%s: counted twice: %v, early %v", p.name, got, p.j.early)
		}

		stack(p.j, 2)
		p.end(2, call(100), true)
		p.end(2, call(70_100), false) // the reply went on after a pause
		if got := sums2(p.a); got != [2]int64{70_100, 1} {
			t.Fatalf("%s: a reply with a pause: %v", p.name, got)
		}

		stack(p.j, 3)
		p.j.settle(time.Now(), false, func(bool) map[uint64]bool { // it ends between the sweep's read of the map and its report
			p.end(3, call(100), false)
			p.end(3, call(100), true)
			return quiet(false)
		})
		if got := sums2(p.a); got != [2]int64{100, 1} || len(p.j.early) != 0 {
			t.Fatalf("%s: ended during a sweep: %v", p.name, got)
		}
	}
	out := r.slow.flush(time.Unix(0, 0), time.Second)
	if len(out) != 1 || out[0].labels["duration"] != "70100" || out[0].prof.Function[0].Name != "handler" {
		t.Fatalf("slowest: %v", out)
	}
}
