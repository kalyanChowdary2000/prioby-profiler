package main

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"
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
		exit, err := link.Kretprobe("vfs_fsync_range", o.FsyncExit, nil)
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

func netProbe(onDur func(id uint64, e netEvent)) *extProbe {
	p := &extProbe{meta: typeMeta("net_wait")}
	p.attach = func(ref *tracer.CollectTrampolineRef) ([]io.Closer, error) {
		spec, err := loadNet()
		if err != nil {
			return nil, err
		}
		if err := spec.Variables["self_pid"].Set(uint32(os.Getpid())); err != nil {
			return nil, err
		}
		var o netObjects
		if err := spec.LoadAndAssign(&o, loadOpts(ref)); err != nil {
			return nil, fmt.Errorf("load net: %w", err)
		}
		cl := []io.Closer{&o}
		for _, s := range netStreams {
			if err := s.bind(o.Cfg); err != nil {
				return cl, fmt.Errorf("net sampling: %w", err)
			}
		}
		if err := ref.InsertInto(o.Progs, 0); err != nil {
			return cl, err
		}
		// Servers listening now, before the first send is seen; then every 10 s for ports bound inside
		// listen() (listen_enter sees port 0) and in case listen_enter cannot attach.
		if err := scanListeners(o.Listeners); err != nil {
			return cl, fmt.Errorf("listening ports: %w", err)
		}
		go func() {
			for range time.Tick(10 * time.Second) {
				if scanListeners(o.Listeners) != nil {
					return // map closed: probe unloaded
				}
			}
		}()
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
		if l, err := link.Kprobe("inet_csk_listen_start", o.ListenEnter, nil); err != nil {
			logf("net: listen probe: %v (servers started later are found within 10 s)", err)
		} else {
			cl = append(cl, l)
		}
		for _, a := range []struct {
			sym string
			ret bool
			prg *ebpf.Program
		}{{"tcp_sendmsg", false, o.SendEnter}, {"tcp_recvmsg", false, o.RecvEnter}, {"tcp_recvmsg", true, o.RecvExit}, {"tcp_close", false, o.CloseEnter}} {
			var l link.Link
			if a.ret {
				l, err = link.Kretprobe(a.sym, a.prg, nil)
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
				l, err = link.Kretprobe(a.sym, a.prg, nil)
			} else {
				l, err = link.Kprobe(a.sym, a.prg, nil)
			}
			if err != nil {
				logf("net: %s probe: %v (%s not timed)", a.sym, err, a.what)
				continue
			}
			cl = append(cl, l)
		}
		rd, err := ringbuf.NewReader(o.Events)
		if err != nil {
			return cl, err
		}
		cl = append(cl, rd)
		go func() {
			for {
				rec, err := rd.Read()
				if err != nil {
					if !errors.Is(err, ringbuf.ErrClosed) {
						logf("ringbuf: %v", err)
					}
					return
				}
				b := rec.RawSample // struct event: id u64, dur u64, pid u32, dport u16, kind u16, wid u64, start u64
				if len(b) < 40 {
					continue
				}
				onDur(binary.LittleEndian.Uint64(b[0:]), netEvent{
					dur: binary.LittleEndian.Uint64(b[8:]), pid: binary.LittleEndian.Uint32(b[16:]), wid: binary.LittleEndian.Uint64(b[24:]),
					dport: binary.LittleEndian.Uint16(b[20:]), kind: binary.LittleEndian.Uint16(b[22:]),
					start: times.KTime(binary.LittleEndian.Uint64(b[32:])).UnixNano(),
				})
			}
		}()
		return cl, nil
	}
	return p
}

// scanListeners puts every listening TCP port into the probe's map, per network namespace: the
// /proc/<pid>/net files of one process in each namespace.
func scanListeners(m *ebpf.Map) error {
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
				if err := m.Put(netLkey{Netns: uint32(ns), Port: port}, uint8(1)); err != nil {
					return err
				}
			}
		}
	}
	return nil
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
