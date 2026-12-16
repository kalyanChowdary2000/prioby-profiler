package main

import (
	"fmt"
	"sort"
	"strings"
	"sync"
)

// frameStats counts frames per frame type, and how many of them have no name.
// A runtime whose count drops to 0, or whose frames are all unnamed, has a broken
// unwinder (for example after a runtime upgrade): the collector stays healthy and quiet.
// Native frames are unnamed by design: the server names them from the build ID.
type frameStats struct {
	mu           sync.Mutex
	all, unnamed map[string]uint64
}

func newFrameStats() *frameStats {
	return &frameStats{all: map[string]uint64{}, unnamed: map[string]uint64{}}
}

// The library's GC placeholder frames carry a name but no function. Counting them as
// named hid the Ruby during_gc offset bug (every stack became "(garbage collection)").
var gcPlaceholders = map[string]bool{"(garbage collection)": true, "(running)": true, "(marking)": true, "(sweeping)": true, "(compacting)": true}

func (s *frameStats) count(ty, name string) {
	if gcPlaceholders[name] {
		ty += "-gc"
	}
	s.mu.Lock()
	s.all[ty]++
	if name == "" {
		s.unnamed[ty]++
	}
	s.mu.Unlock()
}

// summary gives "type=total/unnamed" for each type, sorted, and resets the counts.
func (s *frameStats) summary() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	parts := make([]string, 0, len(s.all))
	for ty, n := range s.all {
		parts = append(parts, fmt.Sprintf("%s=%d/%d", ty, n, s.unnamed[ty]))
	}
	sort.Strings(parts)
	s.all, s.unnamed = map[string]uint64{}, map[string]uint64{}
	if len(parts) == 0 {
		return "none"
	}
	return strings.Join(parts, " ")
}
