package main

import (
	"os"
	"testing"
)

func TestSymbolMatches(t *testing.T) {
	for _, c := range []struct {
		sym, name string
		want      bool
	}{
		{"main.scoreOrders", "main.scoreOrders", true},             // Go
		{"main.scoreOrders.deferwrap1", "main.scoreOrders", false}, // Go closure
		{"_RNvCsgaqmX6HDRaF_7tm_rust6handle", "handle", true},      // Rust v0 (tm-rust release build)
		{"_RNvCsgaqmX6HDRaF_7tm_rust10reply_json", "reply_json", true},
		{"_RNvCsgaqmX6HDRaF_7tm_rust10reply_json", "json", false},
		{"_RNvCsgaqmX6HDRaF_7tm_rust6handle.llvm.5709984615533104110", "handle", true},
		{"_ZN7tm_rust12score_orders17h0123456789abcdefE", "score_orders", true}, // Rust legacy
		{"_ZN7tm_rust12score_orders17h0123456789abcdefE", "orders", false},
		{"_RINvCs6PDbgKHWx1x_5tokio8block_onNCNvCsgaqmX6HDRaF_7tm_rust19list_products_async0EB17_", "list_products_async", false}, // generic
		{"score_orders", "score_orders", true},                                                                                    // C
	} {
		if got := symbolMatches(c.sym, c.name); got != c.want {
			t.Errorf("symbolMatches(%q, %q) = %v", c.sym, c.name, got)
		}
	}
}

func TestCallDeltas(t *testing.T) {
	a, b, c, d := callKey{1, 0}, callKey{1, 1}, callKey{2, 0}, callKey{3, 0}
	last := map[callKey]uint64{a: 10, b: 5, c: 100, d: 7}
	now := map[callKey]uint64{a: 15, b: 5, c: 3, {4, 0}: 2} // a grew, b no calls, c evicted and counted again, d gone, new key
	got := callDeltas(last, now)
	want := map[callKey]uint64{a: 5, c: 3, {4, 0}: 2}
	if len(got) != len(want) {
		t.Fatalf("got %v, want %v", got, want)
	}
	for k, v := range want {
		if got[k] != v {
			t.Errorf("%v: got %d, want %d", k, got[k], v)
		}
	}
	if len(callDeltas(nil, map[callKey]uint64{a: 0})) != 0 {
		t.Error("a zero count is not a call")
	}
}

func TestProcCacheKeepsExitedProcess(t *testing.T) {
	c := &procCache{m: map[uint32]seriesKey{}}
	self := uint32(os.Getpid())
	c.warm(self)
	if k := c.key(self); k.Comm == "" || k.PID != int64(self) {
		t.Fatalf("own process: %+v", k)
	}
	const gone = 1 << 30 // above pid_max: never a live process
	c.m[gone] = seriesKey{Comm: "worker", Container: "abc", PID: gone}
	if k := c.key(gone); k.Comm != "worker" || k.Container != "abc" {
		t.Fatalf("exited before the flush: %+v", k)
	}
	c.forget()
	if _, ok := c.m[gone]; ok {
		t.Fatal("kept after the flush")
	}
	if _, ok := c.m[self]; !ok {
		t.Fatal("a live process forgotten")
	}
}
