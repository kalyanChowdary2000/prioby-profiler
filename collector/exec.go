package main

import (
	"context"
	"encoding/binary"
	"os"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/cilium/ebpf/link"
	"github.com/cilium/ebpf/ringbuf"

	"go.opentelemetry.io/ebpf-profiler/libpf"
)

//go:generate go tool bpf2go -target amd64,arm64 -cc clang exec bpf/exec.bpf.c -- -Ibpf -O2 -g

// Each program is read this long after its start: its libraries are mapped by then, and most of what a host starts again and
// again (health checks) is over. A read takes about a millisecond, so there is a limit to them, too. One that still runs is read
// once more: with little CPU its dynamic loader can still be at work at the first read (thread-safe PHP is not found then).
const (
	readAfter   = 20 * time.Millisecond
	readAgain   = 3 * time.Second
	readsPerSec = 50
)

// readStarts has the profiler read the programs that start (read), not only at their first stack, which is lost then: a program
// that runs for less than a second often has no other. (To watch what programs map would cost several times more: the kernel
// reports each thread that starts or ends along with it.) ran gets those that still run at the second look.
func readStarts(ctx context.Context, read func(pid libpf.PID, first bool), ran func(pids []string)) error {
	spec, err := loadExec()
	if err != nil {
		return err
	}
	if err := fit(spec); err != nil {
		return err
	}
	var o execObjects
	if err := spec.LoadAndAssign(&o, nil); err != nil {
		return err
	}
	l, err := link.AttachRawTracepoint(link.RawTracepointOptions{Name: "sched_process_exec", Program: o.Exec})
	if err != nil {
		_ = o.Close()
		return err
	}
	rd, err := ringbuf.NewReader(o.Started)
	if err != nil {
		_, _ = l.Close(), o.Close()
		return err
	}
	context.AfterFunc(ctx, func() { _, _, _ = rd.Close(), l.Close(), o.Close() })
	started := make(chan uint32, 1024) // far more than are read (readsPerSec)
	go func() {
		defer close(started)
		var rec ringbuf.Record
		for rd.ReadInto(&rec) == nil {
			p := binary.NativeEndian.Uint32(rec.RawSample)
			go endProbes(p)
			select {
			case started <- p:
			default:
			}
		}
	}()
	go func() {
		waiting := func(but []uint32) (pids []uint32) { // what has started by now
			for range len(started) {
				if p := <-started; !slices.Contains(but, p) && !slices.Contains(pids, p) {
					pids = append(pids, p)
				}
			}
			return pids
		}
		var reads budget
		var next []uint32
		for {
			if len(next) == 0 {
				p, ok := <-started
				if !ok {
					return
				}
				next = append(waiting([]uint32{p}), p)
			}
			pids := next
			time.Sleep(readAfter)
			if ctx.Err() != nil {
				return
			}
			next = waiting(pids) // a shell script that ends in exec: this look sees the program
			var again []uint32
			for _, p := range pids {
				if reads.left(time.Now().Unix()) && worthReading(strconv.Itoa(int(p))) {
					reads.n++
					read(libpf.PID(p), true)
					again = append(again, p)
				}
			}
			time.AfterFunc(readAgain, func() {
				var run []string
				for _, p := range again {
					if pid := strconv.Itoa(int(p)); ctx.Err() == nil && worthReading(pid) {
						read(libpf.PID(p), false)
						run = append(run, pid)
					}
				}
				if len(run) > 0 {
					ran(run)
				}
			})
		}
	}()
	return nil
}

// starts counts the programs in containers that started and still ran at the second look (prioby_start): when an app was
// deployed or restarted, for the page's Compare. A program that starts itself anew under the same PID (bun --watch) counts
// too; what an app forks does not, and most health checks are over by then.
type starts struct{ *agg }

func newStarts() starts {
	a := newAgg("prioby_start", "starts", "count")
	a.count = "" // the value is the count
	return starts{a}
}

func (s starts) add(pids []string) {
	for _, p := range pids {
		pid, _ := strconv.ParseUint(p, 10, 32)
		if k := procKey(uint32(pid)); k.Container != "" && k.Comm != "" {
			s.agg.add(k, []frame{marker("started")}, 1)
		}
	}
}

// budget is what was read of the readsPerSec in the second sec.
type budget struct {
	sec int64
	n   int
}

func (b *budget) left(now int64) bool {
	if now != b.sec {
		*b = budget{sec: now}
	}
	return b.n < readsPerSec
}

// worthReading: the program still runs and is an app's, as far as its name says.
func worthReading(pid string) bool {
	exe, err := os.Readlink("/proc/" + pid + "/exe")
	return err == nil && !infraExe(exe) && !isRunc(pid)
}

// isRunc: pid is runc before it becomes the program of a container, or of a health check or docker exec in it. It can run from a
// copy in memory or a mount of its own, which infraExe does not know, but it gives itself a name.
func isRunc(pid string) bool {
	comm, _ := os.ReadFile("/proc/" + pid + "/comm")
	return strings.HasPrefix(string(comm), runcComm)
}
