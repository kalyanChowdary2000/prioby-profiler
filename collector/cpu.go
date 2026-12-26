package main

import (
	"bytes"
	"cmp"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"os"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	"github.com/cilium/ebpf"
	"github.com/cilium/ebpf/ringbuf"
	"github.com/google/pprof/profile"

	"go.opentelemetry.io/ebpf-profiler/libpf"
	"go.opentelemetry.io/ebpf-profiler/tracer"
)

//go:generate go tool bpf2go -target amd64,arm64 -cc clang cpu bpf/cpu.bpf.c -- -Ibpf -O2 -g

// cpuHz is the default of -cpu, and the stock agent's own rate.
const cpuHz = 19

// cpuFlag reads -cpu: auto, or samples per second on each CPU.
func cpuFlag(v string) (hz int, auto bool, err error) {
	if v == "auto" || v == "" { // empty: an unset variable in a compose file
		return cpuHz, true, nil
	}
	if hz, err = strconv.Atoi(v); err != nil || hz < 0 || hz > 1000 {
		return 0, false, fmt.Errorf("-cpu %q: want auto, or samples per second from 0 (off) to 1000", v)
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
	c.all.count = ""                                         // the value is the count
	c.period = int64(tracer.SamplePeriod(cmp.Or(hz, cpuHz))) // the tracer's own rate (main.go)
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

// unreadSample mirrors struct unread in bpf/cpu.bpf.c.
type unreadSample struct {
	PID, Parent uint32
	Comm        [16]byte
}

// countUnread is for the tracer's BeforeSample: it puts a program before the tracer's own, which drops the samples of a process that
// it has not read yet, and counts those. known: the tracer's map of the processes that it has read.
func (c *cpuSampler) countUnread(ctx context.Context, known *ebpf.Map) func(own *ebpf.Program) *ebpf.Program {
	return func(own *ebpf.Program) *ebpf.Program {
		o, rd, err := loadUnread(own, known)
		if err != nil {
			logf("the CPU time of processes that live for less than about 50 ms is not counted: %v", err)
			return own
		}
		context.AfterFunc(ctx, func() { _, _ = rd.Close(), o.Close() })
		if b, err := newBunNamer(o.Buns, o.BunSamples, o.Learn); err != nil {
			logf("the JavaScript functions of Bun have no names: %v", err)
		} else {
			bunNames.Store(b)
		}
		go func() { // it waits for each one: the process may end within a millisecond
			var rec ringbuf.Record
			for rd.ReadInto(&rec) == nil {
				var e unreadSample
				if _, err := binary.Decode(rec.RawSample, binary.NativeEndian, &e); err == nil {
					c.addUnread(e.PID, e.Parent, string(bytes.TrimRight(e.Comm[:], "\x00")))
				}
			}
		}()
		return o.Sample
	}
}

func loadUnread(own *ebpf.Program, known *ebpf.Map) (*cpuObjects, *ringbuf.Reader, error) {
	spec, err := loadCpu()
	if err != nil {
		return nil, nil, err
	}
	m := spec.Maps["pid_page_to_mapping_info"]
	m.MaxEntries, m.Flags = known.MaxEntries(), known.Flags()
	var o cpuObjects
	if err := errors.Join(fit(spec), spec.LoadAndAssign(&o, &ebpf.CollectionOptions{MapReplacements: map[string]*ebpf.Map{"pid_page_to_mapping_info": known}})); err != nil {
		return nil, nil, err
	}
	rd, err := ringbuf.NewReader(o.Unread)
	if err := errors.Join(err, o.Own.Put(uint32(0), own)); err != nil {
		_ = o.Close()
		return nil, nil, err
	}
	return &o, rd, nil
}

// addUnread counts a sample without a stack: at the flush it goes to the stacks of the same process, or to [not unwound].
func (c *cpuSampler) addUnread(pid, parent uint32, comm string) {
	if c.agent.Load() {
		return
	}
	procs.born(pid, parent, comm)
	if strings.HasPrefix(comm, runcComm) { // the process becomes the app, whose stacks these are not
		c.all.add(procs.of(pid), runcFrames, 1)
		return
	}
	c.all.addRest(seriesKey{PID: int64(pid)}, 1, 1)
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

// agg is where a sample goes; nil: nowhere. While the agent runs, only the threads that run Ruby, or C code that Ruby called, and Bun's
// JavaScript (bun).
func (c *cpuSampler) agg(t *libpf.Trace, bun bool) *agg {
	if !c.agent.Load() {
		return c.all
	}
	if bun {
		return c.ruby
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
	read := func(pid, file string) string {
		b, _ := os.ReadFile("/proc/" + pid + "/" + file)
		return string(b)
	}
	ps, _ := os.ReadDir("/proc") // not Glob: it also lists the directory of every process
	for _, p := range ps {
		if read(p.Name(), "comm") == "parca-agent\n" && maySample(read(p.Name(), "status"), read(p.Name(), "uid_map"), read("self", "uid_map")) {
			return true
		}
	}
	return false
}

// maySample: a process, by its files in /proc, has the right to sample every process, as an agent has. Any app can call itself
// parca-agent. One whose user IDs are not this process's (own) is in a user namespace, and has its rights only in there.
func maySample(status, uidMap, own string) bool {
	return uidMap == own && (hasCap(status, capPerfmon) || hasCap(status, capSysAdmin))
}
