package main

import (
	"encoding/binary"
	"slices"
)

// Which functions an address in compiled code is of. The engine's compilers (DFG, FTL) put small functions into their callers, and note
// where only for a profiler of their own. What is always there: the call site that a frame stores before a call, and the exits, the
// checks that leave the compiled code; both name the functions they are in. So the branches to an exit and the stores of a call site
// are looked up in the machine code, and an address has the functions of the last one before it.

const addrBits = 1<<48 - 1 // without a signature (arm64)

// jsCode is one compiled block of a function.
type jsCode struct {
	block, jit uint64
	jsKey
}

type jsStack []jsKey // innermost first

type anchor struct {
	at uint64
	in jsStack
}

type compiled struct {
	span
	sites   []jsStack // by call-site number
	anchors []anchor  // by address
	loops   []span    // the shortest first
	early   bool      // read before the format of the exits was known
	size    int       // functions in all its stacks
}

// exitTable is how a build keeps its exits. Which it is, is found by its shape, once per process.
type exitTable int

const (
	exitsUnknown exitTable = iota // then only the frame's own function is named, and nothing is guessed
	exitRecords                   // of one size, which differs between versions
	exitStream                    // packed, since Bun 1.4.3
)

type exit struct {
	origin uint64 // the place in the program it is of
	at     uint64 // of its entrance, or near it
}

// originOf splits a CodeOrigin: the record of the inlined call that the place is in, 0 if it is the block's own.
func (p *jscProc) originOf(v uint64) uint64 {
	if v&1 != 0 {
		return p.u64(v &^ 7 & addrBits)
	}
	return v & (addrBits - 7)
}

// inlineCall reads the record of an inlined call: the function, and the origin of the call.
func (p *jscProc) inlineCall(at uint64) (k jsKey, caller uint64, ok bool) {
	w := p.words(at, 3)
	if len(w) < 3 || !slices.Contains(jsBlocks, p.classOf(w[1])) {
		return k, 0, false
	}
	return p.keyOf(p.u64(w[1] + p.owner)), w[2], true
}

// stackOf is the functions at an origin.
func (p *jscProc) stackOf(origin uint64, own jsKey, known map[uint64]jsStack) (s jsStack) {
	if s, ok := known[origin&^(0xffff<<48)]; ok && origin&1 == 0 {
		return s
	}
	for v := origin; len(s) < 40; {
		at := p.originOf(v)
		if at == 0 {
			s = append(s, own)
			if origin&1 == 0 {
				known[origin&^(0xffff<<48)] = s
			}
			return s
		}
		k, caller, ok := p.inlineCall(at)
		if !ok {
			return nil
		}
		s, v = append(s, k), caller
	}
	return nil
}

func (p *jscProc) goodOrigin(v uint64) bool {
	if v&1 != 0 {
		return v>>48 == 0 && v&^7 > pointerMin
	}
	at := v & (addrBits - 7)
	if at == 0 {
		return true
	}
	_, _, ok := p.inlineCall(at)
	return ok
}

// snapshot reads the compiled code jit of the function own.
func (p *jscProc) snapshot(jit uint64, own jsKey) *compiled {
	c := &compiled{}
	w := p.words(jit, 54)
	if len(w) < 54 {
		return c
	}
	kind, entry := byte(w[1]>>32), w[2]&addrBits
	if kind != 4 && kind != 5 { // DFG, FTL
		return c
	}
	ftl, q := kind == 5, w[3:]
	if c.span = p.extent(q, entry); c.hi == 0 {
		return c
	}
	code := make([]byte, c.hi-c.lo)
	if !p.read(c.lo, code) {
		c.span = span{}
		return c
	}
	known := map[uint64]jsStack{}
	origins := p.pool(q)
	for _, o := range origins {
		s := p.stackOf(o, own, known)
		c.sites, c.size = append(c.sites, s), c.size+len(s)
	}
	exits, form := []exit(nil), exitsUnknown
	if p.table != exitRecords {
		for _, e := range append([]uint64{entry}, q...) {
			if c.has(e & addrBits) {
				if exits = p.streamed(q, e&addrBits, ftl, c.span, code); exits != nil {
					form = exitStream
					break
				}
			}
		}
	}
	if exits == nil && p.table != exitStream {
		if exits = p.recorded(q, c.span); exits != nil {
			form = exitRecords
		}
	}
	if len(exits) > 3 && p.table == exitsUnknown {
		p.table = form // a build has one format: a short table alone could be chance
	}
	if p.table == exitsUnknown {
		c.sites, c.early = nil, true
		return c
	}
	var found []exit
	found, c.loops = scanCode64(code, c.lo, exitEntrances(exits, form, ftl, code, c.lo), origins)
	for _, j := range p.jumps(q, c.span) { // patched later: from, to
		for _, e := range exitEntrances(exits, form, ftl, code, c.lo) {
			if e.at == j.hi {
				found = append(found, exit{e.origin, j.lo})
			}
		}
	}
	slices.SortStableFunc(found, func(a, b exit) int { return int(int64(a.at - b.at)) })
	for _, e := range found {
		if s := p.stackOf(e.origin, own, known); s != nil {
			c.anchors, c.size = append(c.anchors, anchor{e.at, s}), c.size+len(s)
		}
	}
	slices.SortStableFunc(c.loops, func(a, b span) int { return int(int64((a.hi - a.lo) - (b.hi - b.lo))) })
	return c
}

// at is the functions at an address: of the last anchor before it, in the innermost loop around it that has one.
func (c *compiled) at(pc uint64) jsStack {
	if len(c.anchors) == 0 {
		return nil
	}
	upTo := func(at uint64) int { // how many anchors are at or before it
		n, _ := slices.BinarySearchFunc(c.anchors, at+1, func(a anchor, at uint64) int {
			if a.at < at {
				return -1
			}
			return 1
		})
		return n
	}
	last := upTo(pc)
	for _, l := range c.loops {
		if l.lo <= pc && pc <= l.hi {
			if from, to := upTo(l.lo-1), upTo(l.hi); from < to {
				return c.anchors[min(max(last-1, from), to-1)].in
			}
		}
	}
	return c.anchors[max(last-1, 0)].in
}

// extent finds where the machine code lies that begins at or before entry.
func (p *jscProc) extent(q []uint64, entry uint64) span {
	const most = 16 << 20
	for _, h := range q {
		if !pointer(h) || p.code.has(h) {
			continue
		}
		w := p.words(h, 8)
		if len(w) >= 2 { // Bun 1.3: references, size, start
			if at, n := w[1]&addrBits, w[0]>>32; p.code.has(at) && at <= entry && entry < at+n && n < most {
				return span{at, at + n}
			}
		}
		for i := 0; i+1 < len(w); i++ { // later: a node of a tree, then start and end
			if a, b := w[i]&addrBits, w[i+1]&addrBits; p.code.has(a) && p.code.has(b) && a <= entry && entry < b && b-a < most {
				return span{a, b}
			}
		}
	}
	return span{}
}

// pool finds the origins of the call sites.
func (p *jscProc) pool(q []uint64) []uint64 {
	for _, h := range q {
		if !pointer(h) {
			continue
		}
		v := p.words(h, 3) // references, the list, its length and room
		if len(v) < 3 || uint32(v[0]) == 0 || uint32(v[0]) >= 1000 || !pointer(v[1]) {
			continue
		}
		n, room := v[2]>>32, v[2]&0xffffffff
		if n == 0 || n > room || room > 200000 {
			continue
		}
		o := p.words(v[1], int(n))
		if len(o) == int(n) && o[0] == 0 && !slices.ContainsFunc(o[:min(n, 50)], func(v uint64) bool { return !p.goodOrigin(v) }) {
			return o
		}
	}
	return nil
}

// recorded reads exits kept as records of one size.
func (p *jscProc) recorded(q []uint64, code span) []exit {
	for i := 0; i+1 < len(q); i++ {
		if !pointer(q[i]) {
			continue
		}
		lists := [2]struct{ at, n uint64 }{{at: q[i]}, {q[i] + 8, uint64(p.u32(q[i]))}} // a list with its length beside it, or in front
		if room, n := q[i+1]&0xffffffff, q[i+1]>>32; room >= n {
			lists[0].n = n
		}
		for _, l := range lists {
			if l.n == 0 || l.n >= 100000 {
				continue
			}
			head := p.words(l.at, 12*int(min(l.n, 8)))
			for _, size := range []int{10, 7, 8, 9, 11, 12} {
				k := int(min(l.n, 8))
				if len(head) < size*k {
					continue
				}
				if f := p.recordField(head, size, k, code); f != 0 { // the first few fit: now all
					all := p.words(l.at, size*int(l.n))
					if len(all) < size*int(l.n) {
						continue
					}
					var out []exit
					for r := range slices.Chunk(all, size) {
						if !code.has(r[f] & addrBits) {
							break
						}
						out = append(out, exit{r[2], r[f] & addrBits})
					}
					if len(out) == int(l.n) {
						return out
					}
				}
			}
		}
	}
	return nil
}

// recordField is the word of each of k records that is an address in the code; 0: these are no exits.
func (p *jscProc) recordField(w []uint64, size, k int, code span) int {
	for f := size - 1; f > 4; f-- {
		ok := true
		for i := 0; i < k && ok; i++ {
			ok = code.has(w[i*size+f] & addrBits)
		}
		if !ok {
			continue
		}
		for i := range k {
			if r := w[i*size:]; r[2]&3 == 2 || !p.goodOrigin(r[1]) || !p.goodOrigin(r[2]) {
				return 0
			}
		}
		return f
	}
	return 0
}

// packed reads the numbers of a packed stream; bad once it has read past the end.
type packed struct {
	b   []byte
	bad bool
}

func (r *packed) byte() byte {
	if len(r.b) == 0 {
		r.bad = true
		return 0
	}
	c := r.b[0]
	r.b = r.b[1:]
	return c
}

func (r *packed) uint() (v uint64) {
	for s := 0; s < 64; s += 7 {
		c := r.byte()
		v |= uint64(c&127) << s
		if c&128 == 0 {
			return v
		}
	}
	return v
}

func (r *packed) int() int64 {
	var v int64
	for s := 0; s < 64; s += 7 {
		c := r.byte()
		v |= int64(c&127) << s
		if c&128 == 0 {
			if c&64 != 0 {
				v -= 1 << (s + 7)
			}
			return v
		}
	}
	return v
}

// place reads an origin: the same as before (0), at another place of the same function, or (2) of another.
func (r *packed) place(how uint64, bc *int64, call *uint64) {
	if how == 0 {
		return
	}
	if how == 2 {
		if len(r.b) < 8 {
			r.bad = true
			return
		}
		*call, r.b = binary.LittleEndian.Uint64(r.b), r.b[8:]
	}
	*bc += r.int()
}

// streamed reads exits kept as a packed stream, in groups of 16. DFG code enters them through a table at entry.
func (p *jscProc) streamed(q []uint64, entry uint64, ftl bool, in span, code []byte) []exit {
	for i := 0; i+4 <= len(q); i++ {
		n := int(uint32(q[i+3]))
		if q[i] < pointerMin || q[i] >= 1<<48 || q[i+1] < pointerMin || q[i+1] >= 1<<48 || q[i]&3 != 0 || q[i+1]&3 != 0 || n == 0 || n >= 100000 {
			continue
		}
		size, groups := p.u32(q[i]), int(p.u32(q[i+1]))
		if groups != (n+15)/16 || size == 0 || size >= 1<<24 {
			continue
		}
		b, starts := make([]byte, size), make([]byte, 4*groups)
		if !p.read(q[i]+4, b) || !p.read(q[i+1]+4, starts) {
			continue
		}
		if i+4 < len(q) {
			entry = cmpOr(q[i+4]&addrBits, entry, in)
		}
		if out := unpackExits(b, starts, n, entry, ftl, in, code); out != nil && !slices.ContainsFunc(out[:min(len(out), 20)], func(e exit) bool { return !p.goodOrigin(e.origin) }) {
			return out
		}
	}
	return nil
}

// cmpOr is a if it is in the code, else b.
func cmpOr(a, b uint64, in span) uint64 {
	if in.has(a) {
		return a
	}
	return b
}

func unpackExits(b, starts []byte, n int, entry uint64, ftl bool, in span, code []byte) (out []exit) {
	for g := 0; 4*g < len(starts); g++ {
		from := binary.LittleEndian.Uint32(starts[4*g:])
		if int(from) >= len(b) || g == 0 && from != 0 {
			return nil
		}
		r := &packed{b: b[from:]}
		var bc, at int64
		var call uint64
		for k := range min(16, n-16*g) {
			kind := r.byte()
			var fl uint64
			if ftl {
				fl = uint64(r.byte())
			} else {
				fl = r.uint()
			}
			r.place(fl&3, &bc, &call)
			bc2, call2 := bc, call
			r.place(fl>>2&3, &bc2, &call2)
			r.int()
			r.int()
			var a uint64
			if ftl {
				at += r.int()
				a = in.lo + uint64(at)
				if kind == 14 {
					r.uint()
				}
				for c := r.uint(); c > 0 && !r.bad; c-- {
					if k := r.byte(); k == 7 || k == 8 {
						r.byte()
					} else {
						r.int()
					}
				}
			} else {
				a = entry + exitStep*uint64(16*g+k)
				if fl&32 != 0 {
					r.byte()
					if fl&64 != 0 {
						r.int()
					}
				}
				if fl&128 != 0 {
					r.byte()
					bc3, call3 := bc2, call2
					r.place(fl>>8&3, &bc3, &call3)
					r.uint()
				}
				if fl&1024 != 0 {
					r.uint()
				}
				if kind == 14 {
					r.uint()
				}
			}
			if r.bad || !in.has(a) || ftl && !isCall(code[a-in.lo:]) {
				return nil
			}
			out = append(out, exit{call2 | uint64(bc2&0xffff)<<48, a})
		}
	}
	return out
}

// jumps finds the list of the places in the code that jump elsewhere since an exit was compiled: from lo, to hi.
func (p *jscProc) jumps(q []uint64, code span) (out []span) {
	for _, h := range q {
		if !pointer(h) {
			continue
		}
		n := p.u32(h)
		if n == 0 || n >= 20000 {
			continue
		}
		v := p.words(h+8, 2*int(n))
		if len(v) == 2*int(n) && !slices.ContainsFunc(v, func(a uint64) bool { return !code.has(a & addrBits) }) {
			for i := 0; i < len(v); i += 2 {
				out = append(out, span{v[i] & addrBits, v[i+1] & addrBits})
			}
			return out
		}
	}
	return nil
}

// exitEntrances are the addresses that the code branches to for its exits. A record names a jump a few instructions behind it.
func exitEntrances(exits []exit, form exitTable, ftl bool, code []byte, lo uint64) []exit {
	if form == exitStream {
		return exits
	}
	out := slices.Clone(exits)
	for i := range out {
		out[i].at = lo + uint64(entranceBefore(code, int(out[i].at-lo), ftl))
	}
	return out
}

// exitStep is the size of an entrance in the table of a DFG block.
const exitStep = 4
