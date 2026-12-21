package main

import (
	"bytes"
	"encoding/binary"
	"fmt"
	"io"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/cilium/ebpf"
	"github.com/cilium/ebpf/link"
	"github.com/cilium/ebpf/ringbuf"

	"go.opentelemetry.io/ebpf-profiler/times"
	"go.opentelemetry.io/ebpf-profiler/tracer"
)

//go:generate go tool bpf2go -target amd64,arm64 -cc clang in bpf/in.bpf.c -- -Ibpf -O2 -g

// inIdle: a request whose response has had no write for this long is taken as answered (sweep):
// the last request on an idle keep-alive connection would otherwise wait for the next one.
const inIdle = time.Second

// inProbe: incoming HTTP/1.x requests (bpf/in.bpf.c), profile prioby_in. The stack at the response
// line reaches the reporter through the tracer; the rest comes from the ring buffer, or from sweep.
type inProbe struct {
	*extProbe
	reqs  *ebpf.Map
	onReq func(id uint64, e netEvent)
}

func newInProbe(onReq func(id uint64, e netEvent)) *inProbe {
	p := &inProbe{extProbe: &extProbe{meta: typeMeta("request_time")}, onReq: onReq}
	p.attach = func(ref *tracer.CollectTrampolineRef) ([]io.Closer, error) {
		spec, err := loadIn()
		if err != nil {
			return nil, err
		}
		if err := spec.Variables["self_pid"].Set(uint32(os.Getpid())); err != nil {
			return nil, err
		}
		if err := spec.Variables["own_gap"].Set(ownGap()); err != nil {
			return nil, err
		}
		sizeMaps(spec)
		var o inObjects
		if err := spec.LoadAndAssign(&o, loadOpts(ref)); err != nil {
			return nil, fmt.Errorf("load in: %w", err)
		}
		cl := []io.Closer{&o}
		ringLost.add(o.Lost)
		if err := inStream.bind(o.Cfg); err != nil {
			return cl, fmt.Errorf("in sampling: %w", err)
		}
		if err := ref.InsertInto(o.Progs, 0); err != nil {
			return cl, err
		}
		l, err := link.Kprobe("inet_csk_listen_start", o.ListenEnter, nil)
		if err != nil {
			logf("in: listen probe: %v (servers started later are found within 10 s)", err)
		} else {
			cl = append(cl, l)
		}
		if err := listeners.add(o.Listeners, err == nil); err != nil {
			return cl, fmt.Errorf("listening ports: %w", err)
		}
		// Server threads wait for the next request inside tcp_recvmsg: room for 4,096 at once (waits.go).
		ret, err := link.Kretprobe("tcp_recvmsg", o.RecvExit, retOpts)
		if err != nil {
			return cl, fmt.Errorf("attach tcp_recvmsg return: %w", err)
		}
		cl = append(cl, ret)
		for _, a := range []struct {
			sym string
			prg *ebpf.Program
		}{{"tcp_recvmsg", o.RecvEnter}, {"tcp_sendmsg", o.SendEnter}, {"tcp_close", o.CloseEnter}} {
			l, err := link.Kprobe(a.sym, a.prg, nil)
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
		p.reqs = o.Reqs
		go readRing(rd, 50*time.Millisecond, "in ringbuf", func(b []byte) {
			var e inHttpReq
			if decodeReq(b, &e) {
				p.onReq(e.Id, reqEvent(e))
			}
		})
		return cl, nil
	}
	return p
}

// decodeReq reads a record of struct http_req (in.bpf.c) by hand: binary.Read's reflection cost 1.6 µs
// a request. false: too short.
func decodeReq(b []byte, r *inHttpReq) bool {
	const lineAt = 32 // start@0 last@8 id@16 pid@24 port@28 status@30 line@32
	if len(b) < lineAt+len(r.Line) {
		return false
	}
	le := binary.LittleEndian
	r.Start, r.Last, r.Id = le.Uint64(b), le.Uint64(b[8:]), le.Uint64(b[16:])
	r.Pid, r.Port, r.Status = le.Uint32(b[24:]), le.Uint16(b[28:]), le.Uint16(b[30:])
	copy(r.Line[:], b[lineAt:])
	return true
}

// reqEvent: an ended request (in.bpf.c struct http_req) as the duration half of its join.
func reqEvent(r inHttpReq) netEvent {
	line := r.Line[:]
	if i := bytes.IndexByte(line, 0); i >= 0 {
		line = line[:i]
	}
	return netEvent{dur: r.Last - r.Start, pid: r.Pid, start: times.KTime(r.Start).UnixNano(), dport: r.Port, status: r.Status, line: string(line)}
}

// sweep ends the requests whose response has had no write for inIdle (the connection is idle, or
// closed by a path tcp_close does not see). A request the probe ends at the same moment is sent
// twice: the second copy finds no stack and is counted again as not unwound.
// shortcut: that double count needs the probe to end it within the microseconds between the read
// and the delete below; dedupe by id in the joiner if it shows up.
func (p *inProbe) sweep() {
	if p.reqs == nil {
		return
	}
	now := uint64(times.GetKTime())
	var k uint64
	var r inHttpReq
	var done []uint64
	it := p.reqs.Iterate()
	for it.Next(&k, &r) {
		if r.Status != 0 && now-r.Last > uint64(inIdle) {
			p.onReq(r.Id, reqEvent(r))
			done = append(done, k)
		}
	}
	for _, k := range done {
		// shortcut: a request that starts on this connection between the read and the delete is lost (a
		// window of microseconds, on a connection idle for a second); compare-and-delete needs a BPF program.
		_ = p.reqs.Delete(k)
	}
}

// maxRoutes: distinct routes kept per process; later ones are "other".
const maxRoutes = 100

// routes caps the route label per process.
type routes struct {
	mu sync.Mutex
	by map[int64]map[string]bool
}

func newRoutes() *routes { return &routes{by: map[int64]map[string]bool{}} }

// of is the route label of a request line in process pid.
func (r *routes) of(pid int64, line string) string {
	rt := routeOf(line)
	r.mu.Lock()
	defer r.mu.Unlock()
	s := r.by[pid]
	if s == nil {
		s = map[string]bool{}
		r.by[pid] = s
	}
	if !s[rt] {
		if len(s) >= maxRoutes {
			return "other"
		}
		s[rt] = true
	}
	return rt
}

// forget drops the processes that have exited.
func (r *routes) forget() {
	r.mu.Lock()
	defer r.mu.Unlock()
	for pid := range r.by {
		if _, err := os.Stat(fmt.Sprintf("/proc/%d", pid)); err != nil {
			delete(r.by, pid)
		}
	}
}

// routeOf: "METHOD /path" from the start of a request line, the query dropped and every number,
// UUID and long hex segment replaced by :id. A path cut off by the probe's 128 bytes ends in "/…".
// Anything that is not a printable request line is "other".
func routeOf(line string) string {
	m, rest, ok := strings.Cut(line, " ")
	if !ok || rest == "" {
		return "other"
	}
	target, _, whole := strings.Cut(rest, " ")
	if i := strings.IndexAny(target, "?#"); i >= 0 {
		target, whole = target[:i], true
	}
	if target == "*" || target == "" { // OPTIONS *
		return m + " " + target
	}
	if i := strings.Index(target, "://"); i >= 0 { // absolute form (to a proxy): the path only
		target = target[i+3:]
		if j := strings.IndexByte(target, '/'); j >= 0 {
			target = target[j:]
		} else {
			target = "/"
		}
	}
	if target[0] != '/' {
		return "other"
	}
	for _, c := range target {
		if c <= ' ' || c > '~' {
			return "other"
		}
	}
	seg := strings.Split(target, "/")
	if !whole { // the last segment may be cut short
		seg[len(seg)-1] = "…"
	}
	for i, s := range seg {
		if isID(s) {
			seg[i] = ":id"
		}
	}
	return m + " " + strings.Join(seg, "/")
}

// isID: all digits, a UUID, hex of 16 digits or more, a generated token, an email address (anything with @),
// a JWT (eyJ…, three dot-separated parts), or 20 or more of [A-Za-z0-9_-] that are a token without the - and _
// (reset and magic-link tokens, session ids); a long slug of words (notification-preferences) stays.
func isID(s string) bool {
	if s == "" {
		return false
	}
	if strings.Contains(s, "@") || strings.HasPrefix(s, "eyJ") && strings.Count(s, ".") == 2 {
		return true
	}
	if len(s) >= 20 && strings.Trim(s, "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-") == "" &&
		token(strings.NewReplacer("-", "", "_", "").Replace(s)) {
		return true
	}
	digits, hex := true, true
	for _, c := range s {
		digits = digits && c >= '0' && c <= '9'
		hex = hex && (c >= '0' && c <= '9' || c >= 'a' && c <= 'f' || c >= 'A' && c <= 'F')
	}
	if digits || hex && len(s) >= 16 || token(s) {
		return true
	}
	if len(s) != 36 {
		return false
	}
	for i, c := range s {
		dash := i == 8 || i == 13 || i == 18 || i == 23
		if dash != (c == '-') || !dash && !(c >= '0' && c <= '9' || c >= 'a' && c <= 'f' || c >= 'A' && c <= 'F') {
			return false
		}
	}
	return true
}

// token: a generated id of letters and digits (66VCHSJNUP, x7k2m9q1): 8 or more of them, with an upper-case
// letter and a digit, or two digits; a word with one digit stays (oauth2callback).
func token(s string) bool {
	upper, lower, digits := 0, 0, 0
	for _, c := range s {
		switch {
		case c >= 'A' && c <= 'Z':
			upper++
		case c >= 'a' && c <= 'z':
			lower++
		case c >= '0' && c <= '9':
			digits++
		default:
			return false
		}
	}
	return len(s) >= 8 && upper+lower > 0 && (upper > 0 && digits > 0 || digits >= 2)
}

// statusClass: 200 -> "2xx".
func statusClass(s uint16) string { return fmt.Sprintf("%dxx", s/100) }
