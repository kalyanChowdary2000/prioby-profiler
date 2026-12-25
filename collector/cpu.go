package main

import (
	"fmt"
	"os"
	"strconv"
	"sync/atomic"
	"time"

	"github.com/google/pprof/profile"

	"go.opentelemetry.io/ebpf-profiler/libpf"
)

// cpuHz is the default of -cpu, and the stock agent's own rate.
const cpuHz = 19

// cpuFlag reads -cpu: auto, or samples per second on each CPU.
func cpuFlag(v string) (hz int, auto bool, err error) {
	if v == "auto" || v == "" { // empty: an unset variable in a compose file
		return cpuHz, true, nil
	}
	if hz, err = strconv.Atoi(v); err != nil || hz < 0 || hz > 999 {
		return 0, false, fmt.Errorf("-cpu %q: want auto, or samples per second from 0 (off) to 999", v)
	}
	return hz, false, nil
}

// cpuSampler samples the CPU of every process: one stack per CPU and period, idle CPUs none, written as the type the stock
// Parca agent writes, parca_agent, so that one of the two is enough for a host. With auto it takes none while that agent runs.
type cpuSampler struct {
	all    *agg
	ruby   *agg  // while the agent runs (-ruby-cpu): the Ruby threads', as prioby_cpu; nil: none
	period int64 // ns
	hz     int   // 0: only ruby
	auto   bool
	agent  atomic.Bool  // the stock agent has the CPU samples
	attach func() error // the perf events; nil once done
}

func newCPUSampler(hz int, auto, ruby bool, attach func() error) *cpuSampler {
	c := &cpuSampler{all: newAgg("parca_agent", "samples", "count"), hz: hz, auto: auto, attach: attach}
	c.all.count = ""                                      // the value is the count
	c.period = int64(time.Second) / int64(max(hz, cpuHz)) // the tracer's own rate (main.go)
	if ruby {
		c.ruby = newAgg("prioby_cpu", "samples", "count")
	}
	return c
}

// check starts or stops taking samples, as a stock agent runs on this host or not. Samples taken before the agent came stay.
func (c *cpuSampler) check(agent bool) error {
	yield := c.hz == 0 || c.auto && agent
	if was := c.agent.Swap(yield); was != yield || c.attach != nil {
		switch {
		case c.hz == 0:
		case yield:
			logf("CPU samples: left to the stock parca-agent that runs on this host (-cpu auto)")
		default:
			logf("CPU samples: %d a second on each CPU", c.hz)
		}
	}
	if c.attach == nil || yield && c.ruby == nil {
		return nil
	}
	err := c.attach()
	c.attach = nil
	return err
}

// state is who samples the CPU of this host: prioby, parca-agent or nobody (off).
func (c *cpuSampler) state() string {
	switch {
	case c == nil || c.hz == 0:
		return "off"
	case c.agent.Load():
		return "parca-agent"
	}
	return "prioby"
}

// agg is where a sample goes; nil: nowhere. While the agent runs, only the threads that run Ruby, or C code that Ruby called.
func (c *cpuSampler) agg(t *libpf.Trace) *agg {
	if !c.agent.Load() {
		return c.all
	}
	if c.ruby != nil {
		for _, h := range t.Frames {
			if h.Value().Type == libpf.RubyFrame {
				return c.ruby
			}
		}
	}
	return nil
}

func (c *cpuSampler) flush(start time.Time, dur time.Duration) []series {
	ss := c.all.flush(start, dur)
	if c.ruby != nil {
		rs := c.ruby.flush(start, dur)
		for _, s := range rs { // the Bun SDK's types, samples/count and cpu/nanoseconds, so the page and compare read both alike
			s.prof.SampleType[1] = &profile.ValueType{Type: "cpu", Unit: "nanoseconds"}
			for _, x := range s.prof.Sample {
				x.Value[1] = x.Value[0] * c.period
			}
		}
		ss = append(ss, rs...)
	}
	for _, s := range ss {
		s.prof.PeriodType, s.prof.Period = &profile.ValueType{Type: "cpu", Unit: "nanoseconds"}, c.period
	}
	return ss
}

// agentRuns: a stock Parca agent runs on this host.
func agentRuns() bool {
	ps, _ := os.ReadDir("/proc") // not Glob: it also lists the directory of every process
	for _, p := range ps {
		if b, _ := os.ReadFile("/proc/" + p.Name() + "/comm"); string(b) == "parca-agent\n" {
			return true
		}
	}
	return false
}
