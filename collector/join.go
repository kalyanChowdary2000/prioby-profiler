package main

import (
	"sync"
	"time"
)

// half is one side of a network round: the send-side stack from the tracer, or the
// duration from the ring buffer. Either side can arrive first.
type half struct {
	key    seriesKey
	frames []frame
	hasStk bool
	dur    uint64
	dport  uint16
	hasDur bool
	at     time.Time
}

// joiner pairs the two halves of each round by round id.
type joiner struct {
	mu      sync.Mutex
	pending map[uint64]*half
	dropped uint64 // halves that never found their partner
}

func newJoiner() *joiner { return &joiner{pending: map[uint64]*half{}} }

// addStack records the stack side; it returns the completed round if the duration
// already arrived.
func (j *joiner) addStack(id uint64, key seriesKey, frames []frame, now time.Time) (half, bool) {
	j.mu.Lock()
	defer j.mu.Unlock()
	if h, ok := j.pending[id]; ok && h.hasDur {
		delete(j.pending, id)
		h.key, h.frames, h.hasStk = key, frames, true
		return *h, true
	}
	j.pending[id] = &half{key: key, frames: frames, hasStk: true, at: now}
	return half{}, false
}

// addDur records the duration side; it returns the completed round if the stack
// already arrived.
func (j *joiner) addDur(id, dur uint64, dport uint16, now time.Time) (half, bool) {
	j.mu.Lock()
	defer j.mu.Unlock()
	if h, ok := j.pending[id]; ok && h.hasStk {
		delete(j.pending, id)
		h.dur, h.dport, h.hasDur = dur, dport, true
		return *h, true
	}
	j.pending[id] = &half{dur: dur, dport: dport, hasDur: true, at: now}
	return half{}, false
}

func (j *joiner) unjoined() uint64 {
	j.mu.Lock()
	defer j.mu.Unlock()
	return j.dropped
}

// expire forgets halves older than ttl (a lost trace, or a round still open).
func (j *joiner) expire(now time.Time, ttl time.Duration) {
	j.mu.Lock()
	defer j.mu.Unlock()
	for id, h := range j.pending {
		if now.Sub(h.at) > ttl {
			delete(j.pending, id)
			j.dropped++
		}
	}
}
