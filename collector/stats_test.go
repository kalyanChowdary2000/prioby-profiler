package main

import "testing"

func TestFrameStats(t *testing.T) {
	s := newFrameStats()
	s.count("dotnet", true)
	s.count("dotnet", false)
	s.count("native", false)
	if got := s.summary(); got != "dotnet=2/1 native=1/1" {
		t.Fatalf("summary = %q", got)
	}
	if got := s.summary(); got != "none" {
		t.Fatalf("summary must reset, got %q", got)
	}
}
