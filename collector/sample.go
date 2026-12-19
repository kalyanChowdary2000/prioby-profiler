package main

import (
	"fmt"
	"math"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/cilium/ebpf"
)

// walksPerCPU: stack walks per second per CPU that each stream aims at.
// shortcut: a fixed budget; make it a flag if hosts need a different cost/detail trade.
const walksPerCPU = 2

// stream is one budgeted source of stack walks (bpf/sample.h): v is cfg[idx] of its probe's map, a
// shift (s for a coin, e for pps) that tick moves each second so the stream unwinds about its budget.
// Contract: declare it as a package variable with newStream; the probe's attach calls bind with its
// cfg map once loaded; call seen for each stack walk of the stream that reaches the collector; read
// each event's shift from the event itself (ids, values), never from v, which moves.
type stream struct {
	name           string
	cfg            *ebpf.Map
	idx, v, lo, hi uint32
	n              atomic.Uint64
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

// bind writes the start value into the probe's cfg map; from then on tick moves it.
func (s *stream) bind(m *ebpf.Map) error {
	streams.Lock()
	defer streams.Unlock()
	s.cfg = m
	return m.Put(s.idx, s.v)
}

func (s *stream) seen() { s.n.Add(1) }

// Budgets of the net and in probes (bpf/net.bpf.c, bpf/in.bpf.c): coins, cfg index = event kind >> 4.
var (
	netStreams = [3]*stream{newStream("net", 0, 6, 0, 20), newStream("connect", 1, 6, 0, 20), newStream("dns", 2, 6, 0, 20)}
	inStream   = newStream("in", 0, 6, 0, 20)
)

// tickStreams runs every second (main.go): each bound stream's shift follows its walk rate.
func tickStreams() {
	budget := float64(walksPerCPU * runtime.NumCPU())
	streams.Lock()
	defer streams.Unlock()
	for _, s := range streams.l {
		if s.cfg == nil {
			continue
		}
		if v := nextShift(s.v, float64(s.n.Swap(0)), budget, s.lo, s.hi); v != s.v && s.cfg.Put(s.idx, v) == nil {
			s.v = v
		}
	}
}

// ownGap: the host-wide gap between a stream's own walks (bpf/sock.h own_gap), so they take at most
// half its budget.
func ownGap() uint64 { return uint64(2*time.Second) / uint64(walksPerCPU*runtime.NumCPU()) }

// shifts: each bound stream's shift, by name (/metrics, /status).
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

// nextShift: one step up per doubling over budget (rate is walks per second), one down under a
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
