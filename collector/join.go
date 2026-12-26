package main

import (
	"sync"
	"time"

	"go.opentelemetry.io/ebpf-profiler/libpf"
)

// half is one side of a call: the stack that started it, from the tracer, or the rest, from the
// ring buffer or a sweep. Either side can arrive first.
type half struct {
	id     uint64
	key    seriesKey
	frames []frame
	hasStk bool
	netEvent
	hasDur bool
	at     time.Time
	missed int // sweeps in a row that did not find the call open
}

// netEvent is the duration side of a call (net.bpf.c struct event, in.bpf.c struct http_req).
type netEvent struct {
	dur   uint64
	pid   uint32
	fp    uint32 // the call's shape (bpf/shape.h)
	s     uint   // its coin: it was unwound with probability 2^-s (idShift)
	wid   uint64 // stack id of the thread that woke a hand-off thread before this call; 0 if none
	start int64  // unix ns
	dport uint16
	kind  uint16 // what was timed and how it ended without a reply (kindLabels)
	// prioby_in (in.bpf.c): the response's status code and the request line's first bytes; dport is the listening port
	status uint16
	line   string
}

// Stack ids of net.bpf.c and in.bpf.c (bpf/shape.h): cpu bits 48-63, wakerBit, noStackBit, the
// coin's s in bits 40-45, the stream in bits 38-39, a counter in bits 0-37.
const (
	wakerBit   = 1 << 47 // the stack id of a thread that woke a hand-off thread (net.bpf.c WAKER_BIT)
	noStackBit = 1 << 46 // not unwound (ID_NOSTACK): only the duration side exists, never joined
)

func idShift(id uint64) uint { return uint(id >> 40 & 63) }

func idStream(id uint64) int { return int(id >> 38 & 3) }

// handedOff is the marker frame between a waker's stack and the hand-off thread's.
var handedOff = marker("[handed off to another thread]")

// joiner pairs the two sides of each call by its id, and keeps wakers' stacks by id.
type joiner struct {
	mu      sync.Mutex
	pending map[uint64]*half
	wakers  map[uint64]*half
	early   map[uint64]*half // calls a sweep reported before their end, with the duration they had
	ended   map[uint64]bool  // the calls whose end came while a sweep runs; nil: none runs
	dropped uint64           // halves that never found their partner (a duration is still counted: settle)
}

func newJoiner() *joiner {
	return &joiner{pending: map[uint64]*half{}, wakers: map[uint64]*half{}, early: map[uint64]*half{}}
}

// fresh tells how much of a call's duration is not counted yet: all of it (first), or what came after a sweep reported it.
func (j *joiner) fresh(id, dur uint64, sweep bool) (ns uint64, first bool) {
	j.mu.Lock()
	defer j.mu.Unlock()
	was := j.early[id]
	if sweep {
		if was != nil || j.ended[id] {
			return 0, false
		}
		j.early[id] = &half{netEvent: netEvent{dur: dur}, at: time.Now()}
		return dur, true
	}
	if j.ended != nil {
		j.ended[id] = true
	}
	if was == nil {
		return dur, true
	}
	delete(j.early, id)
	return dur - min(dur, was.dur), false
}

// addWaker records a waker's stack; a call that names it takes it in withWaker.
func (j *joiner) addWaker(id uint64, frames []frame, now time.Time) {
	j.mu.Lock()
	defer j.mu.Unlock()
	j.wakers[id] = &half{frames: frames, at: now}
}

// withWaker returns the call's stack under its waker's: the waker's user frames (leaf first:
// they sit above the marker, nearer the root), so the function that queued the request is on
// the path. ok is false when the call names a waker whose stack did not arrive.
func (j *joiner) withWaker(h half) (fs []frame, ok bool) {
	if h.wid == 0 {
		return h.frames, true
	}
	j.mu.Lock()
	w := j.wakers[h.wid]
	delete(j.wakers, h.wid)
	j.mu.Unlock()
	if w == nil {
		return h.frames, false
	}
	fs = append(append(make([]frame, 0, len(h.frames)+1+len(w.frames)), h.frames...), handedOff)
	for _, f := range w.frames {
		if f.Value().Type != libpf.KernelFrame { // the futex wake itself
			fs = append(fs, f)
		}
	}
	return fs, true
}

// addStack records the stack side; it returns the whole call if the duration
// already arrived.
func (j *joiner) addStack(id uint64, key seriesKey, frames []frame, now time.Time) (half, bool) {
	return j.add(id, now, func(h *half) { h.key, h.frames, h.hasStk = key, frames, true })
}

// addDur records the duration side; it returns the whole call if the stack
// already arrived.
func (j *joiner) addDur(id uint64, e netEvent, now time.Time) (half, bool) {
	return j.add(id, now, func(h *half) { h.netEvent, h.hasDur = e, true })
}

func (j *joiner) add(id uint64, now time.Time, set func(*half)) (half, bool) {
	j.mu.Lock()
	defer j.mu.Unlock()
	h := j.pending[id]
	if h == nil {
		h = &half{id: id, at: now}
		j.pending[id] = h
	}
	set(h)
	if !h.hasStk || !h.hasDur {
		return half{}, false
	}
	delete(j.pending, id)
	return *h, true
}

func (j *joiner) unjoined() uint64 {
	j.mu.Lock()
	defer j.mu.Unlock()
	return j.dropped
}

// stackWait: a duration whose stack has not come by then is counted without it.
const stackWait = 5 * time.Second

// settle runs a sweep, which reports the calls that fell silent and returns the ids of the open ones (nil: not known), and then
// forgets what no call needs any more. It returns the durations that wait for a stack in vain, for the caller to count as not
// unwound; with final all that wait.
func (j *joiner) settle(now time.Time, final bool, sweep func(final bool) map[uint64]bool) (durs []netEvent) {
	j.mu.Lock()
	j.ended = map[uint64]bool{}
	j.mu.Unlock()
	open := sweep(final)
	j.mu.Lock()
	defer j.mu.Unlock()
	j.ended = nil
	over := func(id uint64, h *half) bool { // its last event may still be on the way when the first sweep misses it
		if open == nil {
			return now.Sub(h.at) > 2*time.Minute
		}
		h.missed++
		if open[id] {
			h.missed = 0
		}
		return h.missed > 1
	}
	for _, m := range []map[uint64]*half{j.wakers, j.early} {
		for id, h := range m {
			if over(id, h) {
				delete(m, id)
			}
		}
	}
	for id, h := range j.pending {
		switch {
		case h.hasDur && (final || now.Sub(h.at) > stackWait):
			durs = append(durs, h.netEvent)
		case h.hasDur || !over(id, h):
			continue
		}
		delete(j.pending, id)
		j.dropped++
	}
	return durs
}
