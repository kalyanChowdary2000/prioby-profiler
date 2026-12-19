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
	netEvent
	hasDur bool
	at     time.Time
}

// netEvent is the duration side of a call (net.bpf.c struct event).
type netEvent struct {
	dur   uint64
	pid   uint32
	s     uint   // its coin: it was unwound with probability 2^-s (idShift)
	wid   uint64 // stack id of the thread that woke a hand-off thread before this round; 0 if none
	start int64  // unix ns
	dport uint16
	kind  uint16 // what was timed and how it ended without a reply (kindLabels)
	// prioby_in (in.bpf.c): the response's status code and the request line's first bytes; dport is the listening port
	status uint16
	line   string
}

// Stack ids of net.bpf.c and in.bpf.c (bpf/sample.h): cpu bits 48-63, wakerBit, noStackBit, the
// coin's s in bits 40-45, a counter in bits 0-39.
const (
	wakerBit   = 1 << 47 // the stack id of a thread that woke a hand-off thread (net.bpf.c WAKER_BIT)
	noStackBit = 1 << 46 // not unwound (ID_NOSTACK): only the duration side exists, never joined
)

func idShift(id uint64) uint { return uint(id >> 40 & 63) }

// handedOff is the marker frame between a waker's stack and the hand-off thread's.
const handedOff = "[handed off to another thread]"

type stackAt struct {
	frames []frame
	at     time.Time
}

// joiner pairs the two halves of each round by round id, and keeps wakers' stacks by id.
type joiner struct {
	mu      sync.Mutex
	pending map[uint64]*half
	wakers  map[uint64]stackAt
	joined  map[uint64]time.Time // ids already joined: a second duration with one (the in probe's sweep and close both sending) is dropped
	dropped uint64               // halves that never found their partner (a duration is still counted: expire)
}

func newJoiner() *joiner {
	return &joiner{pending: map[uint64]*half{}, wakers: map[uint64]stackAt{}, joined: map[uint64]time.Time{}}
}

// addWaker records a waker's stack; a round that names it takes it in withWaker.
func (j *joiner) addWaker(id uint64, frames []frame, now time.Time) {
	j.mu.Lock()
	defer j.mu.Unlock()
	j.wakers[id] = stackAt{frames, now}
}

// withWaker returns the round's stack under its waker's: the waker's user frames (leaf first:
// they sit above the marker, nearer the root), so the function that queued the request is on
// the path. ok is false when the round names a waker whose stack did not arrive.
func (j *joiner) withWaker(h half) (fs []frame, ok bool) {
	if h.wid == 0 {
		return h.frames, true
	}
	j.mu.Lock()
	w, found := j.wakers[h.wid]
	delete(j.wakers, h.wid)
	j.mu.Unlock()
	if !found {
		return h.frames, false
	}
	fs = append(append(make([]frame, 0, len(h.frames)+1+len(w.frames)), h.frames...), frame{Fn: handedOff})
	for _, f := range w.frames {
		if !f.Kernel { // the futex wake itself
			fs = append(fs, f)
		}
	}
	return fs, true
}

// addStack records the stack side; it returns the completed round if the duration
// already arrived.
func (j *joiner) addStack(id uint64, key seriesKey, frames []frame, now time.Time) (half, bool) {
	j.mu.Lock()
	defer j.mu.Unlock()
	if h, ok := j.pending[id]; ok && h.hasDur {
		delete(j.pending, id)
		j.joined[id] = now
		h.key, h.frames, h.hasStk = key, frames, true
		return *h, true
	}
	j.pending[id] = &half{key: key, frames: frames, hasStk: true, at: now}
	return half{}, false
}

// addDur records the duration side; it returns the completed round if the stack
// already arrived.
func (j *joiner) addDur(id uint64, e netEvent, now time.Time) (half, bool) {
	j.mu.Lock()
	defer j.mu.Unlock()
	if _, dup := j.joined[id]; dup {
		return half{}, false
	}
	if h, ok := j.pending[id]; ok && h.hasStk {
		delete(j.pending, id)
		j.joined[id] = now
		h.netEvent, h.hasDur = e, true
		return *h, true
	}
	if h, ok := j.pending[id]; ok && h.hasDur {
		return half{}, false // the same duration twice before its stack: keep the first
	}
	j.pending[id] = &half{netEvent: e, hasDur: true, at: now}
	return half{}, false
}

func (j *joiner) unjoined() uint64 {
	j.mu.Lock()
	defer j.mu.Unlock()
	return j.dropped
}

// expire forgets halves older than ttl (a lost trace, or a round still open), and wakers'
// stacks no round took (a wake with no send after it; not a drop). It returns the durations among
// those halves, for the caller to count as not unwound: only a stack's half carries no time.
func (j *joiner) expire(now time.Time, ttl time.Duration) (durs []netEvent) {
	j.mu.Lock()
	defer j.mu.Unlock()
	for id, w := range j.wakers {
		if now.Sub(w.at) > ttl {
			delete(j.wakers, id)
		}
	}
	for id, at := range j.joined {
		if now.Sub(at) > ttl {
			delete(j.joined, id)
		}
	}
	for id, h := range j.pending {
		if now.Sub(h.at) > ttl {
			delete(j.pending, id)
			j.dropped++
			if h.hasDur {
				durs = append(durs, h.netEvent)
			}
		}
	}
	return durs
}
