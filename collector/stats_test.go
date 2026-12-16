package main

import "testing"

func TestFrameStats(t *testing.T) {
	s := newFrameStats()
	s.count("dotnet", "Shop.ScoreOrders")
	s.count("dotnet", "")
	s.count("native", "")
	s.count("ruby", "(garbage collection)")
	s.count("ruby", "(running)")
	s.count("ruby", "save_receipt_sync")
	if got := s.summary(); got != "dotnet=2/1 native=1/1 ruby-gc=2/0 ruby=1/0" {
		t.Fatalf("summary = %q", got)
	}
	if got := s.summary(); got != "none" {
		t.Fatalf("summary must reset, got %q", got)
	}
}
