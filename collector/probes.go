package main

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"net/url"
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
	"go.opentelemetry.io/ebpf-profiler/times"
	"go.opentelemetry.io/ebpf-profiler/tracer"
)

// Both arches; bpf/vmlinux.h picks the per-arch kernel types (bpf/arm64, bpf/x86).
//go:generate go tool bpf2go -target amd64,arm64 -cc clang fsync bpf/fsync.bpf.c -- -Ibpf -O2 -g
//go:generate go tool bpf2go -target amd64,arm64 -cc clang net bpf/net.bpf.c -- -Ibpf -O2 -g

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

// fsyncProbe: the stack and duration of every fsync-family call (vfs_fsync_range
// serves fsync, fdatasync and msync).
func fsyncProbe() *extProbe {
	p := &extProbe{meta: typeMeta("fsync_wait")}
	p.attach = func(ref *tracer.CollectTrampolineRef) ([]io.Closer, error) {
		spec, err := loadFsync()
		if err != nil {
			return nil, err
		}
		if err := spec.Variables["self_pid"].Set(uint32(os.Getpid())); err != nil {
			return nil, err
		}
		var o fsyncObjects
		if err := spec.LoadAndAssign(&o, loadOpts(ref)); err != nil {
			return nil, fmt.Errorf("load fsync: %w", err)
		}
		cl := []io.Closer{&o}
		if err := ref.InsertInto(o.Progs, 0); err != nil {
			return cl, err
		}
		enter, err := link.Kprobe("vfs_fsync_range", o.FsyncEnter, nil)
		if err != nil {
			return cl, err
		}
		cl = append(cl, enter)
		exit, err := kretprobe("vfs_fsync_range", o.FsyncExit)
		if err != nil {
			return cl, err
		}
		return append(cl, exit), nil
	}
	return p
}

// netProbe: outgoing TCP rounds. The stack side reaches the reporter through the
// tracer; the duration side comes from the ring buffer; onDur gets each duration.
// handoffThreads: thread names (comm, at most 15 bytes) of client-library writer threads, whose
// sends are charged to the thread that woke them. DefaultSocketMa: Pipelines.Sockets.Unofficial's
// shared SocketManager, which StackExchange.Redis (.NET) writes from.
// shortcut: a fixed list, measured on StackExchange.Redis 2.7.27 only; add a library's writer
// thread here once tested. A generic rule would charge GIL hand-offs and Go thread wake-ups to
// unrelated stacks.
var handoffThreads = []string{"DefaultSocketMa"}

func netProbe(onDur func(id uint64, e netEvent), server string) *extProbe {
	p := &extProbe{meta: typeMeta("net_wait")}
	p.attach = func(ref *tracer.CollectTrampolineRef) ([]io.Closer, error) {
		spec, err := loadNet()
		if err != nil {
			return nil, err
		}
		if err := spec.Variables["self_pid"].Set(uint32(os.Getpid())); err != nil {
			return nil, err
		}
		if err := spec.Variables["own_gap"].Set(ownGap()); err != nil {
			return nil, err
		}
		var o netObjects
		if err := spec.LoadAndAssign(&o, loadOpts(ref)); err != nil {
			return nil, fmt.Errorf("load net: %w", err)
		}
		cl := []io.Closer{&o}
		addLost(o.Lost)
		go func() { // the server's addresses can change (a container restarted): again every minute, until unloaded
			for putDests(o.Parca, server) == nil {
				time.Sleep(time.Minute)
			}
		}()
		for _, s := range netStreams {
			if err := s.bind(o.Cfg); err != nil {
				return cl, fmt.Errorf("net sampling: %w", err)
			}
		}
		if err := ref.InsertInto(o.Progs, 0); err != nil {
			return cl, err
		}
		for _, n := range handoffThreads {
			var c [16]byte
			copy(c[:15], n)
			if err := o.Handoff.Put(c, uint8(1)); err != nil {
				return cl, fmt.Errorf("hand-off threads: %w", err)
			}
		}
		if l, err := link.Kprobe("futex_wake_mark", o.WakeEnter, nil); err != nil { // kernel 5.16+
			logf("net: hand-off probe: %v (sends of client-library writer threads are charged to the writer)", err)
		} else {
			cl = append(cl, l)
		}
		l, err := link.Kprobe("inet_csk_listen_start", o.ListenEnter, nil)
		if err != nil {
			logf("net: listen probe: %v (servers started later are found within 10 s)", err)
		} else {
			cl = append(cl, l)
		}
		if err := listeners.add(o.Listeners, err == nil); err != nil {
			return cl, fmt.Errorf("listening ports: %w", err)
		}
		for _, a := range []struct {
			sym string
			ret bool
			prg *ebpf.Program
		}{{"tcp_sendmsg", false, o.SendEnter}, {"tcp_recvmsg", false, o.RecvEnter}, {"tcp_recvmsg", true, o.RecvExit}, {"tcp_close", false, o.CloseEnter}} {
			var l link.Link
			if a.ret {
				l, err = kretprobe(a.sym, a.prg)
			} else {
				l, err = link.Kprobe(a.sym, a.prg, nil)
			}
			if err != nil {
				return cl, fmt.Errorf("attach %s: %w", a.sym, err)
			}
			cl = append(cl, l)
		}
		// Optional: without one, prioby runs and that kind is not timed.
		for _, a := range []struct {
			sym  string
			ret  bool
			prg  *ebpf.Program
			what string
		}{
			{"tcp_v4_connect", false, o.ConnectEnter, "TCP connect"}, {"tcp_v6_connect", false, o.ConnectEnter, "TCP connect over IPv6"},
			{"tcp_set_state", false, o.StateEnter, "TCP connect"},
			{"udp_sendmsg", false, o.UdpSendEnter, "DNS"}, {"udpv6_sendmsg", false, o.UdpSendEnter, "DNS over IPv6"},
			{"udp_recvmsg", false, o.RecvEnter, "DNS"}, {"udp_recvmsg", true, o.RecvExit, "DNS"},
			{"udpv6_recvmsg", false, o.RecvEnter, "DNS over IPv6"}, {"udpv6_recvmsg", true, o.RecvExit, "DNS over IPv6"},
			{"sk_common_release", false, o.CloseEnter, "DNS"},
		} {
			var l link.Link
			if a.ret {
				l, err = kretprobe(a.sym, a.prg)
			} else {
				l, err = link.Kprobe(a.sym, a.prg, nil)
			}
			if err != nil {
				logf("net: %s probe: %v (%s not timed)", a.sym, err, a.what)
				continue
			}
			cl = append(cl, l)
		}
		if unixRounds {
			cl = append(cl, attachUnix(&o)...)
		}
		rd, err := ringbuf.NewReader(o.Events)
		if err != nil {
			return cl, err
		}
		cl = append(cl, rd)
		go readRing(rd, 50*time.Millisecond, "net ringbuf", func(b []byte) {
			if len(b) < 40 { // struct event: id u64, dur u64, pid u32, dport u16, kind u16, wid u64, start u64
				return
			}
			onDur(binary.LittleEndian.Uint64(b[0:]), netEvent{
				dur: binary.LittleEndian.Uint64(b[8:]), pid: binary.LittleEndian.Uint32(b[16:]), wid: binary.LittleEndian.Uint64(b[24:]),
				dport: binary.LittleEndian.Uint16(b[20:]), kind: binary.LittleEndian.Uint16(b[22:]),
				start: times.KTime(binary.LittleEndian.Uint64(b[32:])).UnixNano(),
			})
		})
		return cl, nil
	}
	return p
}

// parcaDests: the Parca server's addresses and port, as keys of net.bpf.c's parca map (rounds to it
// are not timed: an SDK's uploads are not the app's waits). nil if its name does not resolve now.
func parcaDests(server string) []netDest {
	u, err := url.Parse(server)
	if err != nil {
		return nil
	}
	port, err := strconv.ParseUint(u.Port(), 10, 16)
	if err != nil {
		port = 80
		if u.Scheme == "https" {
			port = 443
		}
	}
	ips, _ := net.LookupIP(u.Hostname())
	var out []netDest
	for _, ip := range ips {
		d := netDest{Port: uint16(port)}
		copy(d.Addr[:], ip.To16()) // IPv4 as ::ffff:a.b.c.d, as the probe reads it
		out = append(out, d)
	}
	return out
}

// putDests fills m with parcaDests; an error means m is closed.
func putDests(m *ebpf.Map, server string) error {
	if m.FD() < 0 { // unloaded (closed): the caller's loop ends even when the name resolves to nothing
		return errors.New("map closed")
	}
	for _, d := range parcaDests(server) {
		if err := m.Put(d, uint8(1)); err != nil {
			return err
		}
	}
	return nil
}

// lostMaps: the lost counters (bpf/sample.h) of the loaded probes with a ring buffer.
var lostMaps struct {
	sync.Mutex
	l []*ebpf.Map
}

func addLost(m *ebpf.Map) {
	lostMaps.Lock()
	defer lostMaps.Unlock()
	lostMaps.l = append(lostMaps.l, m)
}

// ringLost: the events those ring buffers had no room for, summed over the CPUs.
func ringLost() (n uint64) {
	lostMaps.Lock()
	defer lostMaps.Unlock()
	for _, m := range lostMaps.l {
		var per []uint64
		if m.Lookup(uint32(0), &per) == nil {
			for _, v := range per {
				n += v
			}
		}
	}
	return n
}

// readRing hands each record of rd to f (which must not keep it) until rd is closed. It reads what
// is there, then sleeps for pause: the kernel wakes the reader (an irq_work on the app's CPU) only
// for the first record after the reader caught up, so most records skip that.
func readRing(rd *ringbuf.Reader, pause time.Duration, what string, f func([]byte)) {
	// A deadline in the past: never block, ReadInto says os.ErrDeadlineExceeded once empty. (Not
	// AvailableBytes: it reads the ring without the lock, and Close unmaps it.)
	rd.SetDeadline(time.Unix(1, 0))
	var rec ringbuf.Record
	for {
		err := rd.ReadInto(&rec)
		switch {
		case err == nil:
			f(rec.RawSample)
		case errors.Is(err, os.ErrDeadlineExceeded):
			time.Sleep(pause)
		default:
			if !errors.Is(err, ringbuf.ErrClosed) {
				logf("%s: %v", what, err)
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
	sinks []listenSink
}

type listenSink struct {
	put    func(netLkey) error
	kprobe bool // inet_csk_listen_start attached
}

// add fills m with the ports listening now, then from every scan until m is closed.
func (s *listenScan) add(m *ebpf.Map, kprobe bool) error {
	k := listenSink{func(k netLkey) error { return m.Put(k, uint8(1)) }, kprobe}
	if err := k.fill(listening()); err != nil {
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

func (k listenSink) fill(keys []netLkey) error {
	for _, key := range keys {
		if err := k.put(key); err != nil {
			return err
		}
	}
	return nil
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

// feed puts keys into every map and forgets the maps that fail (closed: probe unloaded).
func (s *listenScan) feed(keys []netLkey) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.sinks = slices.DeleteFunc(s.sinks, func(k listenSink) bool { return k.fill(keys) != nil })
}

// listening returns every listening TCP port, per network namespace: the /proc/<pid>/net files of
// one process in each namespace.
func listening() []netLkey {
	var out []netLkey
	done := map[uint32]bool{}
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
		done[uint32(ns)] = true
		for _, f := range []string{"/net/tcp", "/net/tcp6"} {
			b, _ := os.ReadFile(d + f)
			for _, port := range listenPorts(string(b)) {
				out = append(out, netLkey{Netns: uint32(ns), Port: port})
			}
		}
	}
	return out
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
