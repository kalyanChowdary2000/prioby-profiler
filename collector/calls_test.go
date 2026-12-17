package main

import "testing"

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
