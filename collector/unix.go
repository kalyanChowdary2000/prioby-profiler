package main

import (
	"io"
	"os"

	"github.com/cilium/ebpf"
	"github.com/cilium/ebpf/link"
)

//go:generate go tool bpf2go -target amd64,arm64 -cc clang unix bpf/unix.bpf.c -- -Ibpf -O2 -g

// unixRounds (-unix): netProbe also times rounds on Unix stream sockets (bpf/unix.bpf.c).
var unixRounds bool

// kindUnix: a round on a Unix stream socket (unix.bpf.c K_UNIX); label proto="unix", no dport.
const kindUnix = 0x40

// attachUnix loads unix.bpf.c's programs with net's maps and attaches them. Optional: on a failure it
// logs and returns what it attached, and TCP rounds go on.
func attachUnix(o *netObjects) []io.Closer {
	spec, err := loadUnix()
	if err == nil {
		err = spec.Variables["self_pid"].Set(uint32(os.Getpid()))
	}
	if err == nil {
		err = spec.Variables["own_gap"].Set(ownGap())
	}
	if err == nil {
		sizeMaps(spec) // as net's, whose maps replace these
	}
	var u struct {
		Send     *ebpf.Program `ebpf:"unix_send_enter"`
		Recv     *ebpf.Program `ebpf:"unix_recv_enter"`
		RecvExit *ebpf.Program `ebpf:"recv_exit"`
		Close    *ebpf.Program `ebpf:"unix_close_enter"`
	}
	if err == nil {
		err = spec.LoadAndAssign(&u, &ebpf.CollectionOptions{MapReplacements: map[string]*ebpf.Map{
			"rounds": o.Rounds, "rsk": o.Rsk, "events": o.Events, "counter": o.Counter, "wakes": o.Wakes,
			"cfg": o.Cfg, "progs": o.Progs, "ext_probe_value": o.ExtProbeValue,
			"own": o.Own, "own_any": o.OwnAny, "parca": o.Parca, "lost": o.Lost, // one budget, Parca filter and drop count with TCP
		}})
	}
	if err != nil {
		logf("net: Unix sockets not timed: load: %v", err)
		return nil
	}
	cl := []io.Closer{u.Send, u.Recv, u.RecvExit, u.Close}
	for _, a := range []struct {
		sym string
		ret bool
		prg *ebpf.Program
	}{{"unix_stream_sendmsg", false, u.Send}, {"unix_stream_recvmsg", false, u.Recv}, {"unix_stream_recvmsg", true, u.RecvExit}, {"unix_release", false, u.Close}} {
		var l link.Link
		if a.ret {
			l, err = kretprobe(a.sym, a.prg)
		} else {
			l, err = link.Kprobe(a.sym, a.prg, nil)
		}
		if err != nil {
			logf("net: Unix sockets not timed: attach %s: %v", a.sym, err)
			for i := len(cl) - 1; i >= 0; i-- {
				cl[i].Close()
			}
			return nil
		}
		cl = append(cl, l)
	}
	logf("net: Unix stream sockets timed (proto=unix)")
	return cl
}
