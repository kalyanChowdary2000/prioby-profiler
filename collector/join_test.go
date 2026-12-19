package main

import (
	"fmt"
	"math"
	"sort"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestJoinEitherOrder(t *testing.T) {
	j := newJoiner()
	now := time.Unix(100, 0)
	k := seriesKey{Comm: "app", PID: 7}
	fr := []frame{{Fn: "listProducts"}}

	if _, ok := j.addStack(1, k, fr, now); ok {
		t.Fatal("stack alone must not complete a round")
	}
	h, ok := j.addDur(1, netEvent{dur: 30e6, dport: 5432, kind: kindConnect | 4, start: 99}, now)
	if !ok || h.dur != 30e6 || h.dport != 5432 || h.kind != kindConnect|4 || h.start != 99 || h.key != k || h.frames[0].Fn != "listProducts" {
		t.Fatalf("stack then dur: got %+v %v", h, ok)
	}

	if _, ok := j.addDur(2, netEvent{dur: 60e6, dport: 8080}, now); ok {
		t.Fatal("dur alone must not complete a round")
	}
	h, ok = j.addStack(2, k, fr, now)
	if !ok || h.dur != 60e6 || h.dport != 8080 {
		t.Fatalf("dur then stack: got %+v %v", h, ok)
	}

	j.addStack(3, k, fr, now)
	j.addDur(4, netEvent{dur: 7e6, pid: 42, dport: 5432}, now) // its stack never comes: its time is returned
	durs := j.expire(now.Add(time.Minute), 30*time.Second)
	if len(j.pending) != 0 || j.dropped != 2 || len(durs) != 1 || durs[0].dur != 7e6 || durs[0].pid != 42 {
		t.Fatalf("expire: pending=%d dropped=%d durs=%+v", len(j.pending), j.dropped, durs)
	}
}

func TestWaker(t *testing.T) {
	j := newJoiner()
	now := time.Unix(100, 0)
	sender := []frame{{Fn: "tcp_sendmsg", Kernel: true}, {Fn: "SocketConnection.DoSendAsync"}}
	j.addWaker(wakerBit|9, []frame{{Fn: "futex_wake", Kernel: true}, {Fn: "pthread_cond_signal"}, {Fn: "RedisCartStore.GetCartAsync"}}, now)
	j.addStack(4, seriesKey{}, sender, now)
	h, _ := j.addDur(4, netEvent{dur: 1e6, wid: wakerBit | 9, dport: 6379}, now)
	fs, ok := j.withWaker(h)
	var names []string
	for _, f := range fs {
		names = append(names, f.Fn)
	}
	if want := "tcp_sendmsg SocketConnection.DoSendAsync " + handedOff + " pthread_cond_signal RedisCartStore.GetCartAsync"; !ok || strings.Join(names, " ") != want {
		t.Fatalf("got %q %v, want %q", names, ok, want)
	}
	if _, ok := j.withWaker(h); ok { // taken once
		t.Fatal("a waker's stack is used by one round")
	}
	if fs, ok := j.withWaker(half{frames: sender}); !ok || len(fs) != 2 {
		t.Fatal("a round without a waker keeps its stack")
	}
	j.addWaker(wakerBit|10, sender, now)
	j.expire(now.Add(time.Minute), 30*time.Second)
	if len(j.wakers) != 0 || j.dropped != 0 {
		t.Fatalf("expire: wakers=%d dropped=%d", len(j.wakers), j.dropped)
	}
}

func TestProfileBuild(t *testing.T) {
	a := newAgg("prioby_net", "wait", "nanoseconds")
	k := seriesKey{Comm: "app", PID: 7, Container: "abc"}
	leafFirst := []frame{{Fn: "tcp_sendmsg", Kernel: true}, {Fn: "listProducts", File: "shop.py", Line: 3}, {Addr: 0x1234, BuildID: "b1", MapFile: "app"}}
	a.add(k, leafFirst, 30)
	a.add(k, leafFirst, 50)
	out := a.flush(time.Unix(0, 0), 10*time.Second)
	if len(out) != 1 {
		t.Fatalf("series: %d", len(out))
	}
	p := out[0].prof
	if len(p.Sample) != 1 || p.Sample[0].Value[0] != 80 || p.Sample[0].Value[1] != 2 {
		t.Fatalf("sample: %+v", p.Sample)
	}
	if err := p.CheckValid(); err != nil {
		t.Fatal(err)
	}
	locs := p.Sample[0].Location
	if locs[1].Line[0].Function.Name != "listProducts" || locs[2].Address != 0x1234 || locs[2].Mapping.BuildID != "b1" {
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
	fr := []frame{{Fn: "dial"}}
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
	s := newSlowest(2)
	for i, d := range []uint64{5, 50, 20, 1, 40} {
		s.add(seriesKey{PID: 7, DPort: 5432, Start: int64(100 + i), Dur: d}, []frame{{Fn: "q"}})
	}
	s.add(seriesKey{PID: 8, Start: 1, Dur: 3}, nil)
	out := s.flush(time.Unix(0, 0), time.Second)
	var got []string
	for _, x := range out {
		if x.labels["__name__"] != "prioby_slow" || x.prof.Sample[0].Value[0] != mustInt(x.labels["duration"]) {
			t.Fatalf("series: %v %v", x.labels, x.prof.Sample[0].Value)
		}
		got = append(got, x.labels["pid"]+":"+x.labels["start"]+":"+x.labels["duration"])
	}
	sort.Strings(got)
	if want := "7:101:50 7:104:40 8:1:3"; strings.Join(got, " ") != want {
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
	r := &traceReporter{net: newAgg("prioby_net", "net_wait", "nanoseconds"), slow: newSlowest(5)}
	fr := []frame{{Fn: "q"}}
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

// The in probe can send one request's duration twice (its sweep and its close at the same moment): the second is
// not counted again, whether it comes after the join or before the stack.
func TestJoinDuplicateDur(t *testing.T) {
	j := newJoiner()
	now := time.Unix(100, 0)
	k, fr := seriesKey{Comm: "app", PID: 7}, []frame{{Fn: "handler"}}
	j.addStack(1, k, fr, now)
	if _, ok := j.addDur(1, netEvent{dur: 5e6}, now); !ok {
		t.Fatal("first duration must join")
	}
	if _, ok := j.addDur(1, netEvent{dur: 5e6}, now); ok {
		t.Fatal("second duration after the join must be dropped")
	}
	j.addDur(2, netEvent{dur: 9e6}, now)
	j.addDur(2, netEvent{dur: 9e6}, now) // twice before its stack
	if durs := j.expire(now.Add(time.Minute), 30*time.Second); len(durs) != 1 {
		t.Fatalf("one duration expected at expiry, got %d", len(durs))
	}
	if len(j.joined) != 0 {
		t.Fatalf("joined ids must be forgotten at expiry: %d left", len(j.joined))
	}
}
