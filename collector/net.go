package main

import (
	"cmp"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"net/url"
	"slices"
	"strconv"
	"sync"
	"time"

	"github.com/cilium/ebpf"
	"github.com/cilium/ebpf/link"
	"github.com/cilium/ebpf/ringbuf"

	"go.opentelemetry.io/ebpf-profiler/times"
	"go.opentelemetry.io/ebpf-profiler/tracer"
)

//go:generate go tool bpf2go -target amd64,arm64 -cc clang net bpf/net.bpf.c -- -Ibpf -O2 -g -mcpu=v3

// unixRounds (-unix): netProbe also times calls on Unix stream sockets.
var unixRounds bool

// handoffThreads: thread names (comm, at most 15 bytes) of client-library writer threads, whose
// sends are charged to the thread that woke them. DefaultSocketMa: Pipelines.Sockets.Unofficial's
// shared SocketManager, which StackExchange.Redis (.NET) writes from.
// shortcut: a fixed list, measured on StackExchange.Redis 2.7.27 only; add a library's writer
// thread here once tested. A generic rule would charge GIL hand-offs and Go thread wake-ups to
// unrelated stacks.
var handoffThreads = []string{"DefaultSocketMa"}

// netProbe: outgoing calls (bpf/net.bpf.c). The stack at a call's start reaches the reporter through the tracer; the rest comes from
// the ring buffer when the call ends, or from sweep. onDur gets it either way.
type netProbe struct {
	*extProbe
	maps  netMaps
	onDur func(id uint64, e netEvent, sweep bool)
	off   func(what string, err error) // a part that did not attach
	wake  sync.Once
}

func newNetProbe(server string, onDur func(id uint64, e netEvent, sweep bool), off func(what string, err error)) *netProbe {
	p := &netProbe{extProbe: &extProbe{meta: typeMeta("net_wait")}, onDur: onDur, off: off}
	p.attach = func(ref *tracer.CollectTrampolineRef) ([]io.Closer, error) {
		spec, err := loadNet()
		if err != nil {
			return nil, err
		}
		var o struct {
			netMaps
			Listen     *ebpf.Program `ebpf:"listen_enter"`
			Send       *ebpf.Program `ebpf:"send_enter"`
			RecvPiece  *ebpf.Program `ebpf:"recv_piece"`
			State      *ebpf.Program `ebpf:"state_change"`
			Connect    *ebpf.Program `ebpf:"connect_enter"`
			UDPSend    *ebpf.Program `ebpf:"udp_send_enter"`
			UDPReceive *ebpf.Program `ebpf:"udp_recv"`
			UDPClose   *ebpf.Program `ebpf:"udp_close"`
		}
		if err := errors.Join(fit(spec), spec.LoadAndAssign(&o, loadOpts(ref))); err != nil {
			return nil, fmt.Errorf("load net: %w", err)
		}
		cl := []io.Closer{&o.netMaps, o.Listen, o.Send, o.RecvPiece, o.State, o.Connect, o.UDPSend, o.UDPReceive, o.UDPClose}
		ringLost.add(o.Lost)
		skipped.add(o.Listen, o.Send, o.RecvPiece, o.State, o.Connect, o.UDPSend, o.UDPReceive, o.UDPClose)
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
		if cl, err = attachListen(cl, "net", o.Listen, o.Listeners); err != nil {
			return cl, err
		}
		if cl, err = attachAll(cl, []callHook{
			{sym: "tcp_rcv_space_adjust", prg: o.RecvPiece, raw: true}, {sym: "inet_sock_set_state", prg: o.State, raw: true}, {sym: "tcp_sendmsg", prg: o.Send},
			{"tcp_v4_connect", o.Connect, false, "TCP connects are not timed"}, {"tcp_v6_connect", o.Connect, false, "TCP connects over IPv6 are not timed"},
			{"skb_consume_udp", o.UDPReceive, false, "DNS lookups are not timed right"}, {"sk_common_release", o.UDPClose, false, "DNS lookups are not timed right"},
			{"udp_sendmsg", o.UDPSend, false, "DNS lookups are not timed"}, {"udpv6_sendmsg", o.UDPSend, false, "DNS lookups over IPv6 are not timed"},
		}, off); err != nil {
			return cl, err
		}
		p.maps = o.netMaps
		if unixRounds {
			if ul, err := p.attachUnix(); err != nil {
				p.off("calls on Unix sockets are not timed", err)
			} else {
				cl = append(cl, ul...)
			}
		}
		rd, err := ringbuf.NewReader(o.Events)
		if err != nil {
			return cl, err
		}
		cl = append(cl, rd)
		go readRing(rd, "net ringbuf", func(b []byte) {
			if len(b) < 48 { // struct event: id u64, dur u64, pid u32, dport u16, kind u16, wid u64, start u64, fp u32
				return
			}
			le := binary.LittleEndian
			p.onDur(le.Uint64(b), netEvent{dur: le.Uint64(b[8:]), pid: le.Uint32(b[16:]), dport: le.Uint16(b[20:]), kind: le.Uint16(b[22:]),
				wid: le.Uint64(b[24:]), start: times.KTime(le.Uint64(b[32:])).UnixNano(), fp: le.Uint32(b[40:])}, false)
		})
		return cl, nil
	}
	return p
}

// load loads more programs of bpf/net.bpf.c, into the struct to, with the maps of the ones already running.
func (p *netProbe) load(to any) error {
	spec, err := loadNet()
	if err != nil {
		return err
	}
	m := &p.maps
	return errors.Join(fit(spec), spec.LoadAndAssign(to, &ebpf.CollectionOptions{MapReplacements: map[string]*ebpf.Map{
		"rounds": m.Rounds, "events": m.Events, "counter": m.Counter, "wakes": m.Wakes, "handoff": m.Handoff, "cfg": m.Cfg, "progs": m.Progs,
		"ext_probe_value": m.ExtProbeValue, "shapes": m.Shapes, "head": m.Head, "next": m.Next, "stmts": m.Stmts, "stmt_key": m.StmtKey, "untimed": m.Untimed, "lost": m.Lost,
		"buns": m.Buns, "bun_threads": m.BunThreads, "bun_posted": m.BunPosted, "bun_entries": m.BunEntries, "bun_hits": m.BunHits}}))
}

// followHandoffs attaches, once, the probe that finds who woke a hand-off thread, when comm is the first one seen to send: it runs
// on every futex wake of the host.
func (p *netProbe) followHandoffs(comm string) {
	if !slices.Contains(handoffThreads, comm) {
		return
	}
	p.wake.Do(func() {
		var o struct {
			Wake *ebpf.Program `ebpf:"wake_enter"`
		}
		err := p.load(&o)
		if err == nil {
			var l link.Link
			if l, err = link.Kprobe("futex_wake_mark", o.Wake, nil); err == nil {
				p.closers = append(p.closers, o.Wake, l)
				logf("net: calls of client-library writer threads are charged to the threads that wake them")
				return
			}
		}
		p.off("calls sent by a client library's writer thread are shown under that thread, not under their caller", fmt.Errorf("futex_wake_mark (kernel 5.16+): %w", err))
	})
}

func (p *netProbe) attachUnix() ([]io.Closer, error) {
	var o struct {
		Send     *ebpf.Program `ebpf:"unix_send_enter"`
		Recv     *ebpf.Program `ebpf:"unix_recv_enter"`
		RecvExit *ebpf.Program `ebpf:"unix_recv_exit"`
		Close    *ebpf.Program `ebpf:"unix_close_enter"`
	}
	if err := p.load(&o); err != nil {
		return nil, err
	}
	skipped.add(o.Send, o.Recv, o.RecvExit, o.Close)
	cl := []io.Closer{o.Send, o.Recv, o.RecvExit, o.Close}
	for _, h := range []struct {
		sym string
		at  func(string, *ebpf.Program) (link.Link, error)
		prg *ebpf.Program
	}{{"unix_stream_recvmsg", kretprobe, o.RecvExit}, {"unix_stream_recvmsg", kprobe, o.Recv}, {"unix_release", kprobe, o.Close}, {"unix_stream_sendmsg", kprobe, o.Send}} {
		l, err := h.at(h.sym, h.prg)
		if err != nil {
			for _, c := range slices.Backward(cl) {
				c.Close()
			}
			return nil, fmt.Errorf("attach %s: %w", h.sym, err)
		}
		cl = append(cl, l)
	}
	logf("net: Unix stream sockets timed (proto=unix)")
	return cl, nil
}

func kprobe(sym string, prg *ebpf.Program) (link.Link, error) { return link.Kprobe(sym, prg, nil) }

// netIdle: a call whose reply has had no more bytes for this long is taken as ended (sweep): the last one on a pooled connection
// would otherwise wait for the next. Over PAUSE_NS (net.bpf.c), so what comes later is judged as after a pause there too.
const netIdle = 5 * time.Second

// subscription: after so many pauses in a reply its call is known to have ended at the first (shape.h SUBSCRIPTION).
const subscription = 4

// connectMax: no connect waits longer (the kernel gives up after about 130 s); older entries failed before they sent a SYN.
const connectMax = 3 * time.Minute

// sweep reports the calls whose reply is complete as far as one can tell, all with a reply if final, and returns the ids of those
// that are open or were reported, with their wakers'; nil if the maps could not be read.
func (p *netProbe) sweep(final bool) map[uint64]bool {
	now, open := uint64(times.GetKTime()), map[uint64]bool{}
	err := readMap(p.maps.Rounds, func(_ uint64, v []netRound) {
		r := v[0]
		if r.Start == 0 || r.Skip != 0 {
			return
		}
		open[r.Id], open[r.Wid] = true, true
		if r.Replied != 0 && (final || r.At+uint64(netIdle) < now || r.Bursts >= subscription) && r.End >= r.Start {
			p.onDur(r.Id, netEvent{dur: r.End - r.Start, pid: r.Pid, dport: r.Dport, kind: r.Kind, wid: r.Wid, start: times.KTime(r.Start).UnixNano(), fp: r.Fp}, !final)
		}
	})
	if err == nil {
		err = readMap(p.maps.Conns, func(_ uint64, v []netRound) {
			if v[0].Start+uint64(connectMax) > now {
				open[v[0].Id] = true
			}
		})
	}
	if err != nil {
		logf("net: read the open calls: %v", err)
		return nil
	}
	return open
}

// untimedConn: connections of one process to one port that are not timed (net.bpf.c untimed), for /status.
type untimedConn struct {
	Comm        string `json:"comm"`
	Container   string `json:"containerId,omitempty"`
	PID         int64  `json:"pid"`
	Port        uint16 `json:"port"`
	Why         string `json:"why"`
	Connections uint64 `json:"connections"`
}

var untimedWhy = map[uint16]string{1: "http2", 2: "opened-before", 3: "messages", 4: "one-way", 6: "overlap"} // net.bpf.c UNTIMED_

// untimed lists them, most connections first; those of processes that have exited are dropped.
func (p *netProbe) untimed() []untimedConn {
	out := []untimedConn{}
	if p == nil {
		return out
	}
	_ = readMap(p.maps.Untimed, func(k netUntimedKey, n []uint64) {
		if s := procs.of(k.Pid); s.Comm != "" {
			out = append(out, untimedConn{s.Comm, s.Container, s.PID, k.Port, untimedWhy[k.Why], n[0]})
		}
	})
	slices.SortFunc(out, func(a, b untimedConn) int {
		return cmp.Or(cmp.Compare(b.Connections, a.Connections), cmp.Compare(a.PID, b.PID), cmp.Compare(a.Port, b.Port))
	})
	return out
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
