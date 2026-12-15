package main

import (
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/cilium/ebpf"
	"github.com/cilium/ebpf/link"
	"github.com/cilium/ebpf/ringbuf"

	"go.opentelemetry.io/ebpf-profiler/reporter/samples"
	"go.opentelemetry.io/ebpf-profiler/tracer"
)

// shortcut: arm64 only (vmlinux.h is dumped from the lab kernel); for amd64 add a per-arch vmlinux.h.
//go:generate go tool bpf2go -target arm64 -cc clang fsync bpf/fsync.bpf.c -- -Ibpf -O2 -g
//go:generate go tool bpf2go -target arm64 -cc clang net bpf/net.bpf.c -- -Ibpf -O2 -g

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
func netProbe(onDur func(id, dur uint64, dport uint16)) *extProbe {
	p := &extProbe{meta: typeMeta("net_wait")}
	p.attach = func(ref *tracer.CollectTrampolineRef) ([]io.Closer, error) {
		spec, err := loadNet()
		if err != nil {
			return nil, err
		}
		lo, hi := ephemeralRange()
		for name, v := range map[string]any{"eph_lo": lo, "eph_hi": hi, "self_pid": uint32(os.Getpid())} {
			if err := spec.Variables[name].Set(v); err != nil {
				return nil, fmt.Errorf("set %s: %w", name, err)
			}
		}
		var o netObjects
		if err := spec.LoadAndAssign(&o, loadOpts(ref)); err != nil {
			return nil, fmt.Errorf("load net: %w", err)
		}
		cl := []io.Closer{&o}
		if err := ref.InsertInto(o.Progs, 0); err != nil {
			return cl, err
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
				b := rec.RawSample // struct event: id u64, dur u64, pid u32, dport u16, pad u16
				if len(b) < 22 {
					continue
				}
				onDur(binary.LittleEndian.Uint64(b[0:]), binary.LittleEndian.Uint64(b[8:]), binary.LittleEndian.Uint16(b[20:]))
			}
		}()
		return cl, nil
	}
	return p
}

func ephemeralRange() (uint16, uint16) {
	b, err := os.ReadFile("/proc/sys/net/ipv4/ip_local_port_range")
	if err == nil {
		if f := strings.Fields(string(b)); len(f) == 2 {
			lo, e1 := strconv.Atoi(f[0])
			hi, e2 := strconv.Atoi(f[1])
			if e1 == nil && e2 == nil {
				return uint16(lo), uint16(hi)
			}
		}
	}
	return 32768, 60999 // Linux default
}

func logf(format string, a ...any) {
	fmt.Fprintf(os.Stderr, time.Now().Format("15:04:05 ")+format+"\n", a...)
}
