package main

import (
	"bytes"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"strings"
	"sync"
	"time"

	"github.com/cilium/ebpf"
	"github.com/cilium/ebpf/link"
	"github.com/cilium/ebpf/ringbuf"

	"go.opentelemetry.io/ebpf-profiler/times"
	"go.opentelemetry.io/ebpf-profiler/tracer"
)

//go:generate go tool bpf2go -target amd64,arm64 -cc clang in bpf/in.bpf.c -- -Ibpf -O2 -g -mcpu=v3

// inIdle: a request whose response has had no write for this long is taken as answered (sweep):
// the last request on an idle keep-alive connection would otherwise wait for the next one.
const inIdle = time.Second

// inProbe: incoming HTTP/1.x requests (bpf/in.bpf.c), profile prioby_in. The stack at the response
// line reaches the reporter through the tracer; the rest comes from the ring buffer, or from sweep.
type inProbe struct {
	*extProbe
	reqs  *ebpf.Map
	onReq func(id uint64, e netEvent, sweep bool)
}

func newInProbe(onReq func(id uint64, e netEvent, sweep bool)) *inProbe {
	p := &inProbe{extProbe: &extProbe{meta: typeMeta("request_time")}, onReq: onReq}
	p.attach = func(ref *tracer.CollectTrampolineRef) ([]io.Closer, error) {
		spec, err := loadIn()
		if err != nil {
			return nil, err
		}
		var o inObjects
		if err := errors.Join(fit(spec), spec.LoadAndAssign(&o, loadOpts(ref))); err != nil {
			return nil, fmt.Errorf("load in: %w", err)
		}
		cl := []io.Closer{&o}
		ringLost.add(o.Lost)
		skipped.add(o.RecvEnter, o.RecvPiece, o.SendEnter, o.PageEnter, o.StateChange, o.ListenEnter)
		if err := inStream.bind(o.Cfg); err != nil {
			return cl, fmt.Errorf("in sampling: %w", err)
		}
		if err := ref.InsertInto(o.Progs, 0); err != nil {
			return cl, err
		}
		if cl, err = attachListen(cl, "in", o.ListenEnter, o.Listeners); err != nil {
			return cl, err
		}
		if l, err := link.Kprobe("tcp_sendpage", o.PageEnter, nil); err == nil { // kernels before 6.5 have it
			cl = append(cl, l)
		}
		if cl, err = attachAll(cl, []callHook{{sym: "inet_sock_set_state", prg: o.StateChange, raw: true}, {sym: "tcp_rcv_space_adjust", prg: o.RecvPiece, raw: true},
			{sym: "tcp_sendmsg", prg: o.SendEnter}, {sym: "tcp_recvmsg", prg: o.RecvEnter}}, nil); err != nil {
			return cl, err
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
				p.onReq(e.Id, reqEvent(e), false)
			}
		})
		return cl, nil
	}
	return p
}

// decodeReq reads a record of struct http_req (in.bpf.c) by hand: binary.Read's reflection cost 1.6 µs
// a request. false: too short.
func decodeReq(b []byte, r *inHttpReq) bool {
	const lineAt = 48 // start@0 last@8 id@16 pid@24 port@28 status@30 fp@32 bursts@36 first@40 line@48
	if len(b) < lineAt+len(r.Line) {
		return false
	}
	le := binary.LittleEndian
	r.Start, r.Last, r.Id = le.Uint64(b), le.Uint64(b[8:]), le.Uint64(b[16:])
	r.Pid, r.Port, r.Status = le.Uint32(b[24:]), le.Uint16(b[28:]), le.Uint16(b[30:])
	r.Fp, r.Bursts, r.First = le.Uint32(b[32:]), le.Uint32(b[36:]), le.Uint64(b[40:])
	copy(r.Line[:], b[lineAt:])
	return true
}

// reqEvent: an ended request (in.bpf.c struct http_req) as the duration half of its join.
func reqEvent(r inHttpReq) netEvent {
	line := r.Line[:]
	if i := bytes.IndexByte(line, 0); i >= 0 {
		line = line[:i]
	}
	return netEvent{dur: r.Last - r.Start, pid: r.Pid, fp: r.Fp, start: times.KTime(r.Start).UnixNano(), dport: r.Port, status: r.Status, line: string(line)}
}

// sweep reports the requests whose response has had no write for inIdle (the connection is idle), all with a response if final,
// and returns the ids of those that are open or were reported; nil if the map could not be read.
func (p *inProbe) sweep(final bool) map[uint64]bool {
	now, open := uint64(times.GetKTime()), map[uint64]bool{}
	if err := readMap(p.reqs, func(_ uint64, v []inHttpReq) {
		r := v[0]
		if r.Status == 0 || r.Last == 0 { // no response yet, or a probe is writing it just now
			return
		}
		open[r.Id] = true
		if final || r.Last+uint64(inIdle) < now {
			p.onReq(r.Id, reqEvent(r), !final)
		}
	}); err != nil {
		logf("in: read the open requests: %v", err)
		return nil
	}
	return open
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
		if procGone(uint32(pid)) {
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
