package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/cilium/ebpf"
	"github.com/cilium/ebpf/link"
	"github.com/cilium/ebpf/ringbuf"

	"go.opentelemetry.io/ebpf-profiler/reporter/samples"
	"go.opentelemetry.io/ebpf-profiler/tracer"
)

// Both arches; bpf/vmlinux.h picks the per-arch kernel types (bpf/arm64, bpf/x86).
//go:generate go tool bpf2go -target amd64,arm64 -cc clang fsync bpf/fsync.bpf.c -- -Ibpf -O2 -g

// extProbe is a tracer.Probe whose own kprobes tail-call the profiler's
// kprobe__external trampoline, so stacks are unwound (and runtime frames named)
// by the profiler's unwinders.
type extProbe struct {
	meta    *samples.TypeMetadata
	attach  func(ref *tracer.CollectTrampolineRef) ([]io.Closer, error)
	ref     *tracer.CollectTrampolineRef
	closers []io.Closer
}

func (p *extProbe) Load(_ context.Context, _ tracer.ProbeRegistrar, pc *tracer.ProbeContext) error {
	ref, err := pc.RegisterCollectTrampoline(p.meta, tracer.ProbeKProbe)
	if err != nil {
		return fmt.Errorf("register trampoline: %w", err)
	}
	p.ref = ref
	p.closers, err = p.attach(ref)
	return err
}

func (p *extProbe) Unload() error {
	var errs []error
	for i := len(p.closers) - 1; i >= 0; i-- {
		errs = append(errs, p.closers[i].Close())
	}
	if p.ref != nil {
		errs = append(errs, p.ref.Close())
	}
	return errors.Join(errs...)
}

func typeMeta(sampleType string) *samples.TypeMetadata {
	return &samples.TypeMetadata{
		SampleTypes:  []samples.SampleType{{Type: sampleType, Unit: "nanoseconds"}},
		ReportValues: true,
		AppendValues: samples.AppendFirstContextValue,
	}
}

func loadOpts(ref *tracer.CollectTrampolineRef) *ebpf.CollectionOptions {
	return &ebpf.CollectionOptions{MapReplacements: map[string]*ebpf.Map{"ext_probe_value": ref.CtxMap}}
}

// inflightMaps: the tables with one entry per thread or socket inside a call (LRU hash maps), and the listening ports.
var inflightMaps = map[string]bool{"fs_start": true, "lk_start": true, "handed": true, "io_start": true, "rsk": true,
	"asleep": true, "conns": true, "wakes": true, "reqs": true, "firsts": true, "calls": true, "shapes": true, "listeners": true}

// fit prepares a probe before it loads: which processes it sees (bpf/pid.h), and maps of the right size.
func fit(spec *ebpf.CollectionSpec) error {
	sizeMaps(spec)
	for n, v := range map[string]uint32{"self_pid": uint32(os.Getpid()), "pid_ns": pidNS()} {
		if err := spec.Variables[n].Set(v); err != nil {
			return err
		}
	}
	return nil
}

// callHook is a place where a program of net or in runs: at a kernel function's entry, or (raw) at a tracepoint. what: the part that is
// missing without it; "": nothing works.
type callHook struct {
	sym  string
	prg  *ebpf.Program
	raw  bool
	what string
}

func attachAll(cl []io.Closer, hs []callHook, off func(what string, err error)) ([]io.Closer, error) {
	for _, h := range hs {
		var l link.Link
		var err error
		if h.raw {
			l, err = link.AttachRawTracepoint(link.RawTracepointOptions{Name: h.sym, Program: h.prg})
		} else {
			l, err = link.Kprobe(h.sym, h.prg, nil)
		}
		switch {
		case err == nil:
			cl = append(cl, l)
		case h.what == "":
			return cl, fmt.Errorf("attach %s: %w", h.sym, err)
		default:
			off(h.what, fmt.Errorf("%s: %w", h.sym, err))
		}
	}
	return cl, nil
}

// attachListen starts the probe that sees servers start, and the listeners map's scans.
func attachListen(cl []io.Closer, probe string, prg *ebpf.Program, m *ebpf.Map) ([]io.Closer, error) {
	l, err := link.Kprobe("inet_csk_listen_start", prg, nil)
	if err != nil {
		logf("%s: listen probe: %v (servers started later are found within 10 s)", probe, err)
	} else {
		cl = append(cl, l)
	}
	if err := listeners.add(m, err == nil); err != nil {
		return cl, fmt.Errorf("listening ports: %w", err)
	}
	return cl, nil
}

// sizeMaps fits a probe's maps to this host before it loads (every loader calls it, so maps shared
// between collections stay the same size): the kernel sets nearly all of their memory aside at once, used or not.
// Connections, rings and in-flight tables grow with the CPUs: before kernel 6.16 an LRU map keeps up to 128 free
// entries aside per CPU, so a fixed size evicts live entries on a big host long before it is full. Per-CPU maps
// shrink with the CPUs: their memory is entries x CPUs.
func sizeMaps(spec *ebpf.CollectionSpec) {
	cpus, err := ebpf.PossibleCPU()
	if err != nil {
		return
	}
	for name, m := range spec.Maps {
		switch {
		case name == "rounds":
			m.MaxEntries = roundsEntries(m.MaxEntries, cpus)
		case m.Type == ebpf.LRUHash && inflightMaps[name]:
			m.MaxEntries = inflightEntries(m.MaxEntries, cpus)
		case name == "fast":
			m.MaxEntries = sumEntries(m.MaxEntries, cpus)
		case m.Type == ebpf.LRUCPUHash:
			m.MaxEntries = perCPUEntries(m.MaxEntries, m.ValueSize, cpus)
		case m.Type == ebpf.RingBuf:
			m.MaxEntries = ringBytes(m.MaxEntries, cpus)
		}
	}
	if spec.Programs["unix_recv_enter"] != nil && !unixRounds {
		spec.Maps["rsk"].MaxEntries = 1 // only the programs of -unix use it
	}
}

// inflightEntries: 256 entries per CPU (twice what the kernel may keep aside), at least n, at most 2^18.
func inflightEntries(n uint32, cpus int) uint32 {
	return max(n, min(256*uint32(cpus), 1<<18))
}

// roundsEntries: 8,192 client connections per CPU, at most n; above 256 CPUs as inflightEntries.
func roundsEntries(n uint32, cpus int) uint32 {
	return inflightEntries(min(n, 8192*uint32(cpus)), cpus)
}

// ringBytes: n, but at most 2 MiB up to 6 CPUs, which lost nothing at 380,000 calls a second on 6 (1 MiB did: readRing pauses).
func ringBytes(n uint32, cpus int) uint32 {
	if cpus <= 6 {
		return min(n, 2<<20)
	}
	return n
}

// perCPUEntries: at most n, and about 4 MiB of values in all, but never under 4,096 entries.
func perCPUEntries(n, valueSize uint32, cpus int) uint32 {
	per := (valueSize + 7) &^ 7 // the kernel rounds each CPU's value up to 8 bytes
	return min(n, max(4<<20/(per*uint32(max(cpus, 1))), 4096))
}

// sumEntries: the sums of waits (bpf/waits.h fast, 16 bytes for each CPU). A busy process has 5 to 10, one for each length of its
// waits, so they do not shrink with the CPUs; at most 64 MiB in all.
func sumEntries(n uint32, cpus int) uint32 {
	return min(inflightEntries(n, cpus), max(4<<20/uint32(max(cpus, 1)), 4096))
}

// counterMaps: the lost counters (bpf/sample.h) of the loaded probes, summed over maps and CPUs.
type counterMaps struct {
	sync.Mutex
	l []*ebpf.Map
}

// ringLost: events the ring buffers of net, in and grpc had no room for (prioby_ring_lost_total).
// waitsLost: waits whose start was gone at their return (bpf/waits.h start_gone, prioby_waits_lost_total).
var ringLost, waitsLost counterMaps

func (c *counterMaps) add(m *ebpf.Map) {
	if m == nil {
		return
	}
	c.Lock()
	defer c.Unlock()
	c.l = append(c.l, m)
}

func (c *counterMaps) sum() (n uint64) {
	c.Lock()
	defer c.Unlock()
	for _, m := range c.l {
		var per []uint64
		if m.Lookup(uint32(0), &per) == nil {
			for _, v := range per {
				n += v
			}
		}
	}
	return n
}

// ringBroken: a ring buffer cannot be read on. Its probe would be silent from then on: the collector ends, to start again.
var ringBroken = make(chan error, 1)

// ringPause is how often the rings are read, those of the stacks too. The names of Python, Ruby and Node.js functions are read from
// the process itself, and a job that was forked for a moment (RQ, Resque) is gone after 250 ms.
const ringPause = 50 * time.Millisecond

var began = time.Now()

// nextRead is the time until the rings are read next: all at the same moment. To wake up costs the collector more CPU than to read
// (Go wakes several threads each time). With moments of their own the three rings took 1.4% of a core on an idle host, not 0.6%.
func nextRead() time.Duration { return ringPause - time.Since(began)%ringPause }

// untilQuarter is the time in which a ring of size bytes is a quarter full when got bytes came in the time d. From half full on the
// probes leave the stacks out.
func untilQuarter(d time.Duration, got, size int) time.Duration {
	return d * time.Duration(size/4) / time.Duration(max(got, 1))
}

// readRing hands each record of rd to f (which must not keep it) until rd is closed. It reads what
// is there, then sleeps for nextRead, or less when the ring fills fast: the kernel wakes the reader (an irq_work on the app's CPU)
// only for the first record after the reader caught up, so most records skip that. A ring with a record that
// cannot be (ringBroken) is not read on: nothing after it would be right.
func readRing(rd *ringbuf.Reader, what string, f func([]byte)) {
	// A deadline in the past: never block, ReadInto says os.ErrDeadlineExceeded once empty. (Not
	// AvailableBytes: it reads the ring without the lock, and Close unmaps it.)
	rd.SetDeadline(time.Unix(1, 0))
	var rec ringbuf.Record
	last, got := time.Now(), 0
	for {
		err := rd.ReadInto(&rec)
		switch {
		case err == nil:
			got += 8 + len(rec.RawSample)
			f(rec.RawSample)
		case errors.Is(err, os.ErrDeadlineExceeded):
			now := time.Now()
			pause := min(nextRead(), untilQuarter(now.Sub(last), got, rd.BufferSize()))
			last, got = now, 0
			time.Sleep(pause)
		default:
			if !errors.Is(err, ringbuf.ErrClosed) {
				select {
				case ringBroken <- fmt.Errorf("%s: %w", what, err):
				default: // another one is
				}
			}
			return
		}
	}
}

// listeners: one /proc scan of the listening ports feeds the listeners map of each probe that has
// one (net, in). listen_enter adds a server at once unless its port is bound inside listen() (it
// sees port 0), so the scan repeats every minute while it is attached, every 10 s if it is not.
var listeners listenScan

type listenScan struct {
	mu    sync.Mutex
	once  sync.Once
	sinks []*listenSink
}

type listenSink struct {
	put    func(netLkey) error
	del    func(netLkey)
	have   func() []netLkey
	gone   map[netLkey]bool // in the map, but not found by the last scan
	kprobe bool             // inet_csk_listen_start attached
}

// add makes m hold the ports listening now, then those of every scan until m is closed.
func (s *listenScan) add(m *ebpf.Map, kprobe bool) error {
	k := &listenSink{kprobe: kprobe, put: func(k netLkey) error { return m.Put(k, uint8(1)) }, del: func(k netLkey) { _ = m.Delete(k) },
		have: func() (ks []netLkey) {
			_ = readMap(m, func(k netLkey, _ []uint8) { ks = append(ks, k) })
			return ks
		}}
	keys, _ := listening()
	if err := k.fill(keys); err != nil {
		return err
	}
	s.mu.Lock()
	s.sinks = append(s.sinks, k)
	s.mu.Unlock()
	s.once.Do(func() {
		go func() {
			for {
				time.Sleep(s.every())
				s.feed(listening())
			}
		}()
	})
	return nil
}

func (k *listenSink) fill(keys []netLkey) error {
	for _, key := range keys {
		if err := k.put(key); err != nil {
			return err
		}
	}
	return nil
}

// drop removes the ports that two scans in a row did not find in the namespaces they could read: a client may be given one
// next. After one scan alone the server may be newer than the scan.
func (k *listenSink) drop(keys []netLkey, read map[uint32]bool) {
	was := k.gone
	k.gone = map[netLkey]bool{}
	for _, key := range k.have() {
		switch {
		case !read[key.Netns] || slices.Contains(keys, key):
		case was[key]:
			k.del(key)
		default:
			k.gone[key] = true
		}
	}
}

// every: the time to the next scan.
func (s *listenScan) every() time.Duration {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, k := range s.sinks {
		if !k.kprobe {
			return 10 * time.Second
		}
	}
	return time.Minute
}

// feed makes every map hold keys, found in the namespaces read, and forgets the maps that fail (closed: probe unloaded).
func (s *listenScan) feed(keys []netLkey, read map[uint32]bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.sinks = slices.DeleteFunc(s.sinks, func(k *listenSink) bool { return k.fill(keys) != nil })
	for _, k := range s.sinks {
		k.drop(keys, read)
	}
}

// listening returns every listening TCP port, per network namespace, and the namespaces it could read: the
// /proc/<pid>/net files of one process in each.
func listening() (out []netLkey, done map[uint32]bool) {
	done = map[uint32]bool{}
	dirs, _ := filepath.Glob("/proc/[0-9]*")
	for _, d := range dirs {
		l, err := os.Readlink(d + "/ns/net") // net:[4026531840]
		if err != nil {
			continue
		}
		ns, err := strconv.ParseUint(strings.TrimSuffix(strings.TrimPrefix(l, "net:["), "]"), 10, 32)
		if err != nil || done[uint32(ns)] {
			continue
		}
		for _, f := range []string{"/net/tcp", "/net/tcp6"} {
			b, err := os.ReadFile(d + f)
			if err == nil {
				done[uint32(ns)] = true
			}
			for _, port := range listenPorts(string(b)) {
				out = append(out, netLkey{Netns: uint32(ns), Port: port})
			}
		}
	}
	return out, done
}

// listenPorts returns the local ports of the sockets in LISTEN state (0A) in a /proc/net/tcp file.
func listenPorts(text string) []uint16 {
	var out []uint16
	for _, line := range strings.Split(text, "\n") {
		f := strings.Fields(line) // sl local_address rem_address st ...
		if len(f) < 4 || f[3] != "0A" {
			continue
		}
		i := strings.LastIndexByte(f[1], ':')
		if p, err := strconv.ParseUint(f[1][i+1:], 16, 16); err == nil && i > 0 {
			out = append(out, uint16(p))
		}
	}
	return out
}

func logf(format string, a ...any) {
	fmt.Fprintf(os.Stderr, time.Now().Format("15:04:05 ")+format+"\n", a...)
}
