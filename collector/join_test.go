package main

import (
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
	h, ok := j.addDur(1, 30e6, 0, 5432, now)
	if !ok || h.dur != 30e6 || h.dport != 5432 || h.key != k || h.frames[0].Fn != "listProducts" {
		t.Fatalf("stack then dur: got %+v %v", h, ok)
	}

	if _, ok := j.addDur(2, 60e6, 0, 8080, now); ok {
		t.Fatal("dur alone must not complete a round")
	}
	h, ok = j.addStack(2, k, fr, now)
	if !ok || h.dur != 60e6 || h.dport != 8080 {
		t.Fatalf("dur then stack: got %+v %v", h, ok)
	}

	j.addStack(3, k, fr, now)
	j.expire(now.Add(time.Minute), 30*time.Second)
	if len(j.pending) != 0 || j.dropped != 1 {
		t.Fatalf("expire: pending=%d dropped=%d", len(j.pending), j.dropped)
	}
}

func TestWaker(t *testing.T) {
	j := newJoiner()
	now := time.Unix(100, 0)
	sender := []frame{{Fn: "tcp_sendmsg", Kernel: true}, {Fn: "SocketConnection.DoSendAsync"}}
	j.addWaker(wakerBit|9, []frame{{Fn: "futex_wake", Kernel: true}, {Fn: "pthread_cond_signal"}, {Fn: "RedisCartStore.GetCartAsync"}}, now)
	j.addStack(4, seriesKey{}, sender, now)
	h, _ := j.addDur(4, 1e6, wakerBit|9, 6379, now)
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
