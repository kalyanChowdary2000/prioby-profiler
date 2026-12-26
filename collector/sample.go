package main

import (
	"fmt"
	"math"
	"math/bits"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"

	"github.com/cilium/ebpf"
)

// walksPerCPU: stack walks per second per CPU that each stream aims at.
// shortcut: a fixed budget; make it a flag if hosts need a different cost/detail trade.
const walksPerCPU = 2

// stream is one budgeted source of stack walks (bpf/sample.h): v is cfg[idx] of its probe's map, which tick moves so
// that the stream unwinds about its budget: for waits the exponent e of pps, for calls the period in which each shape of
// call has its few walks (bpf/shape.h), 2^v ns.
// Contract: declare it as a package variable with newStream or newPeriod; the probe's attach calls bind with its
// cfg map once loaded; call seen for each stack walk of the stream that reaches the collector; read
// each event's shift from the event itself (ids, values), never from v, which moves.
type stream struct {
	name           string
	cfg            *ebpf.Map
	idx, v, lo, hi uint32
	n              atomic.Uint64
	period         bool
	secs           int // since v was last judged
}

var streams struct {
	sync.Mutex
	l []*stream
}

// newStream registers a stream; v is its start value, kept within [lo, hi].
func newStream(name string, idx, v, lo, hi uint32) *stream {
	s := &stream{name: name, idx: idx, v: v, lo: lo, hi: hi}
	streams.Lock()
	streams.l = append(streams.l, s)
	streams.Unlock()
	return s
}

const periodMax = 36 // 2^36 ns, 69 s

// newPeriod registers a stream of calls. bpf/shape.h has the same limits and start value; the four steps over periodMax make
// fewer walks per shape instead of a longer period.
func newPeriod(name string, idx uint32) *stream {
	s := newStream(name, idx, 33, 27, periodMax+4)
	s.period = true
	return s
}

// bind writes the start value into the probe's cfg map; from then on tick moves it.
func (s *stream) bind(m *ebpf.Map) error {
	streams.Lock()
	defer streams.Unlock()
	s.cfg = m
	return m.Put(s.idx, s.v)
}

func (s *stream) seen() { s.n.Add(1) }

// Budgets of the net and in probes (bpf/net.bpf.c, bpf/in.bpf.c); cfg index = a call's stream (idStream).
var (
	netStreams = [3]*stream{newPeriod("net", 0), newPeriod("connect", 1), newPeriod("dns", 2)}
	inStream   = newPeriod("in", 0)
)

// tickStreams runs every second (main.go): each bound stream's setting follows its walk rate.
func tickStreams() {
	budget := float64(walksPerCPU * runtime.NumCPU())
	streams.Lock()
	defer streams.Unlock()
	for _, s := range streams.l {
		if s.cfg == nil {
			continue
		}
		if v := s.next(budget); v != s.v && s.cfg.Put(s.idx, v) == nil {
			s.v = v
		}
	}
}

// next is the setting for the second to come, from the walks since the last one was judged. A period has most of its walks
// early, so it is judged when it is over, or as soon as it has had its budget.
func (s *stream) next(budget float64) uint32 {
	over := 1.0
	if s.period {
		s.secs++
		over = max(float64(s.secs), float64(uint64(1)<<min(s.v, periodMax))/1e9)
		if float64(s.secs) < over && float64(s.n.Load()) <= budget*over {
			return s.v
		}
		s.secs = 0
	}
	return nextShift(s.v, float64(s.n.Swap(0))/over, budget, s.lo, s.hi)
}

// shifts: each bound stream's setting, by name (/metrics, /status).
func shifts() map[string]uint32 {
	streams.Lock()
	defer streams.Unlock()
	m := map[string]uint32{}
	for _, s := range streams.l {
		if s.cfg != nil {
			m[s.name] = s.v
		}
	}
	return m
}

// streamShifts: "name=v" per bound stream, for the log.
func streamShifts() string {
	streams.Lock()
	defer streams.Unlock()
	var b []string
	for _, s := range streams.l {
		if s.cfg != nil {
			b = append(b, fmt.Sprintf("%s=%d", s.name, s.v))
		}
	}
	return strings.Join(b, " ")
}

// nextShift: one step (a doubling) up per doubling over budget (rate is walks per second), one down under a
// quarter of it (so a step down cannot overshoot), within [lo, hi].
func nextShift(v uint32, rate, budget float64, lo, hi uint32) uint32 {
	switch {
	case rate > budget:
		v += uint32(math.Ceil(math.Log2(rate / budget)))
	case rate < budget/4 && v > lo:
		v--
	}
	return min(max(v, lo), hi)
}

// coinClaim: what one event unwound with probability 2^-s stands for beyond itself (agg.addW).
func coinClaim(dur uint64, s uint) (claimNs, claimN float64) {
	k := float64(uint64(1)<<s - 1)
	return k * float64(dur), k
}

// ppsClaim: the same for an event unwound with probability min(1, dur/2^e) (sample.h pps).
func ppsClaim(dur uint64, e uint) (claimNs, claimN float64) {
	t := float64(uint64(1) << e)
	if dur == 0 || float64(dur) >= t {
		return 0, 0
	}
	return t - float64(dur), t/float64(dur) - 1
}

// lenOf is the class of such an event's length: a power of four, from 1 (len_of in bpf/waits.h). What has no stack is shared only
// among events of about its length: else a function with a few long waits would get a part of the time, and of the number, of
// another one's many short ones.
func lenOf(dur uint64) uint8 { return uint8(bits.Len64(dur|1)+1) / 2 }
