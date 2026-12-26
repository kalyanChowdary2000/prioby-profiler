package main

import (
	"encoding/binary"
	"fmt"
	"io"
	"maps"
	"os"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf16"
	"unique"

	"golang.org/x/sys/unix"

	"go.opentelemetry.io/ebpf-profiler/libpf"
)

// The names of JavaScript functions, read from the memory of a Bun process. Bun's engine is JavaScriptCore; its programs have no
// symbols, and where a field lies differs between versions. So nothing is assumed: each object of the engine names its class, and
// find looks up at which offset the objects of one class point to those of another. What it finds is checked against the source text.

type span struct{ lo, hi uint64 }

func (s span) has(at uint64) bool { return s.lo <= at && at < s.hi }

// jscMem reads the memory of a process. Every read is bounded: what is there is the app's, and may be anything.
type jscMem struct {
	pid  int
	exe  span // the program with its data
	code span // the functions compiled at run time
}

const pointerMin = 1 << 20

func pointer(v uint64) bool { return v > pointerMin && v < 1<<48 && v&7 == 0 }

// read fills b from the address at, or says no.
func (m *jscMem) read(at uint64, b []byte) bool {
	if len(b) == 0 {
		return true
	}
	n, err := unix.ProcessVMReadv(m.pid, []unix.Iovec{{Base: &b[0], Len: uint64(len(b))}}, []unix.RemoteIovec{{Base: uintptr(at), Len: len(b)}}, 0)
	return err == nil && n == len(b)
}

func (m *jscMem) u64(at uint64) uint64 {
	var b [8]byte
	m.read(at, b[:])
	return binary.LittleEndian.Uint64(b[:])
}

func (m *jscMem) u32(at uint64) uint32 {
	var b [4]byte
	m.read(at, b[:])
	return binary.LittleEndian.Uint32(b[:])
}

// words reads n words, or as many as the page has when the next one is not there.
func (m *jscMem) words(at uint64, n int) []uint64 {
	b := make([]byte, 8*n)
	if !m.read(at, b) {
		if b = b[:min(len(b), int(4096-at%4096)&^7)]; !m.read(at, b) {
			return nil
		}
	}
	w := make([]uint64, len(b)/8)
	for i := range w {
		w[i] = binary.LittleEndian.Uint64(b[8*i:])
	}
	return w
}

// jsText is a string of the engine (WTF::StringImpl), left where it is.
type jsText struct {
	at   uint64 // its characters
	n    int
	wide bool // two bytes each
}

// text reads the head of the string at p: references, length, characters, flags (4: one byte per character).
func (m *jscMem) text(p uint64) (t jsText, ok bool) {
	var b [20]byte
	if !pointer(p) || !m.read(p, b[:]) {
		return t, false
	}
	le := binary.LittleEndian
	t = jsText{at: le.Uint64(b[8:]), n: int(le.Uint32(b[4:])), wide: le.Uint32(b[16:])&4 == 0}
	return t, le.Uint32(b[:]) != 0 && t.n < 1<<28 && t.at > pointerMin && t.at < 1<<48
}

// cut reads the characters from lo to hi of t.
func (m *jscMem) cut(t jsText, lo, hi int) string {
	lo, hi = max(lo, 0), min(hi, t.n)
	if lo >= hi {
		return ""
	}
	if !t.wide {
		b := make([]byte, hi-lo)
		if !m.read(t.at+uint64(lo), b) {
			return ""
		}
		var s strings.Builder
		for s.Grow(len(b)); len(b) > 0; b = b[1:] { // Latin-1
			s.WriteRune(rune(b[0]))
		}
		return s.String()
	}
	b := make([]byte, 2*(hi-lo))
	if !m.read(t.at+2*uint64(lo), b) {
		return ""
	}
	u := make([]uint16, hi-lo)
	for i := range u {
		u[i] = binary.LittleEndian.Uint16(b[2*i:])
	}
	return string(utf16.Decode(u))
}

// short reads the string at p if it is one of at most limit characters.
func (m *jscMem) short(p uint64, limit int) string {
	if t, ok := m.text(p); ok && t.n <= limit {
		return m.cut(t, 0, t.n)
	}
	return ""
}

// The engine's classes that lead to a function's name.
var (
	jsExecutables = []string{"FunctionExecutable", "ModuleProgramExecutable", "ProgramExecutable", "EvalExecutable"}
	jsBlocks      = []string{"FunctionCodeBlock", "ModuleProgramCodeBlock", "ProgramCodeBlock", "EvalCodeBlock"}
	jsClass       = regexp.MustCompile(`^[A-Z]\w+$`)
	jsPath        = regexp.MustCompile(`^(/|file:)[\x20-\x7e]+$`)
	jsName        = regexp.MustCompile(`^[#\p{L}$_][\p{L}\p{Nd}$_ .]*$`)
)

// jscOffsets are where one build of the engine keeps its fields, in bytes.
type jscOffsets struct {
	classInfo uint64   // in a Structure: its class
	block     uint32   // the cell type of a CodeBlock
	owner     uint64   // CodeBlock: executable
	jit       uint64   // CodeBlock: compiled code
	source    uint64   // executable: provider, start and end of the text
	unlinked  uint64   // executable: what holds the name
	generator uint32   // the cell type of what an async function goes on with, not an async generator's; 0: not seen yet
	names     []uint64 // there, the last one with a string counts
	body, url uint64   // provider: its text, its path
}

// jscProc is the engine of one process.
type jscProc struct {
	jscMem
	jscOffsets
	base  uint64            // of the structure IDs
	class map[uint32]string // by structure ID
	fns   map[jsKey]*jsFunc
	files map[jsText]*jsFile
	lines int // in files
	snaps map[jsCode]*compiled
	kept  int       // in snaps
	table exitTable // the format of the exit tables, once one was found
}

// jsKey is one function: addresses alone are used again by the garbage collector.
type jsKey struct {
	exec, provider uint64
	start, end     uint32
}

type jsFunc struct {
	f        frame
	unlinked uint64 // the object with its name, to see whether it is still the same function
	at       time.Time
}

// classOf is the class of the cell at p, "" if it is none.
func (p *jscProc) classOf(at uint64) string {
	if !pointer(at) {
		return ""
	}
	id := p.u32(at)
	if id == 0 {
		return ""
	}
	n, ok := p.class[id]
	if !ok {
		n = p.className(p.base, p.classInfo, id)
		if len(p.class) > 20000 {
			clear(p.class)
		}
		p.class[id] = n
	}
	return n
}

func (p *jscProc) className(base, ci uint64, id uint32) string {
	at := p.u64(base + uint64(id) + ci)
	if !p.exe.has(at) {
		return ""
	}
	if w := p.words(at, 2); len(w) == 2 && p.exe.has(w[0]) && w[1] > 2 && w[1] < 60 {
		b := make([]byte, w[1])
		if p.read(w[0], b) {
			if n := strings.TrimSuffix(string(b), "\x00"); jsClass.MatchString(n) {
				return n
			}
		}
	}
	return ""
}

// findBase finds what the structure IDs of the process count from, and where a Structure keeps its class: with the right two the most
// of cells, which are likely objects of the engine, have a class. The base is among the engine's settings.
func (p *jscProc) findBase(settings span, cells []uint64) (n int) {
	ids := map[uint32]int{}
	for _, c := range cells {
		if id := p.u32(c); id != 0 && len(ids) < 40 {
			ids[id]++
		}
	}
	cis := []uint64{p.classInfo}
	if p.classInfo == 0 {
		cis = nil
		for ci := uint64(0x18); ci < 0xa0; ci += 8 {
			cis = append(cis, ci)
		}
	}
	bases := map[uint64]bool{0: true}
	for at := settings.lo; at < settings.hi; at += 4096 {
		for _, v := range p.words(at, 512) {
			if v > 1<<32 && v < 1<<48 && v&0xfff == 0 {
				bases[v] = true
			}
		}
	}
	for base := range bases {
		for _, ci := range cis {
			ok := 0
			for id, k := range ids {
				if p.className(base, ci, id) != "" {
					ok += k
				}
			}
			if ok > n {
				n, p.base, p.classInfo = ok, base, ci
			}
		}
	}
	p.class = map[uint32]string{}
	return n
}

// vote is the offset that got the most votes, and how many.
func vote(n map[uint64]int) (at uint64, most int) {
	for o, k := range n {
		if k > most || k == most && o < at {
			at, most = o, k
		}
	}
	return at, most
}

// slot is the offset at which most of cells hold an object of one of the classes want.
func (p *jscProc) slot(cells []uint64, size int, want ...string) (uint64, bool) {
	n := map[uint64]int{}
	for _, c := range cells {
		for i, v := range p.words(c, size/8) {
			if slices.Contains(want, p.classOf(v)) {
				n[8*uint64(i)]++
			}
		}
	}
	at, most := vote(n)
	return at, most > 0
}

// near adds to some cells others of their kind: the engine keeps them side by side, so a few functions seen at work lead to many.
func (p *jscProc) near(cells []uint64) []uint64 {
	const block = 16 << 10
	all := map[uint64]bool{}
	for _, c := range cells {
		all[c] = true
	}
	for _, c := range cells {
		id, lo := p.u32(c), c&^(block-1)
		for i, w := range p.words(lo, block/8) {
			if id != 0 && uint32(w) == id && len(all) < 80 {
				all[lo+8*uint64(i)] = true
			}
		}
	}
	return slices.Collect(maps.Keys(all))
}

// find finds the offsets of the engine, from the likely CodeBlocks and function objects of sampled frames. The base is known (findBase).
func (p *jscProc) find(blocks, funcs []uint64) error {
	blocks = slices.DeleteFunc(blocks, func(b uint64) bool { return !slices.Contains(jsBlocks, p.classOf(b)) })
	funcs = slices.DeleteFunc(funcs, func(f uint64) bool { return p.classOf(f) != "Function" })
	if len(blocks) < 5 || len(funcs) < 5 {
		return fmt.Errorf("%d functions seen", min(len(blocks), len(funcs)))
	}
	var ok bool
	if p.owner, ok = p.slot(blocks, 0xe0, jsExecutables...); !ok {
		return fmt.Errorf("no executable in a CodeBlock")
	}
	var b [1]byte
	p.read(blocks[0]+5, b[:])
	jits, execs := map[uint64]int{}, map[uint64]bool{}
	for _, c := range blocks {
		if e := p.u64(c + p.owner); p.classOf(e) == "FunctionExecutable" {
			execs[e] = true
		}
		for i, v := range p.words(c, 0xe0/8) { // a JITCode: a class of the program, references, its type
			if w := []uint64(nil); pointer(v) {
				if w = p.words(v, 2); len(w) == 2 && p.exe.has(w[0]) && uint32(w[1]) > 0 && uint32(w[1]) < 10000 && byte(w[1]>>32) > 0 && byte(w[1]>>32) <= 12 {
					jits[8*uint64(i)]++
				}
			}
		}
	}
	p.block = uint32(b[0])
	p.jit, _ = vote(jits)
	if len(execs) < 5 || p.block == 0 || p.jit == 0 {
		return fmt.Errorf("%d functions with a source", len(execs))
	}
	var es []uint64
	for e := range execs {
		es = append(es, e)
	}
	if p.unlinked, ok = p.slot(es, 0x80, "UnlinkedFunctionExecutable"); !ok {
		return fmt.Errorf("no name record in a function")
	}
	at := map[uint64]int{}
	for _, e := range es { // a pointer to an object with virtual functions, start and end
		w := p.words(e, 16)
		for i := 1; i+1 < len(w); i++ {
			if start, end := uint32(w[i+1]), uint32(w[i+1]>>32); pointer(w[i]) && start < end && end < 1<<30 {
				if t := p.u64(w[i]); p.exe.has(t) && p.exe.has(p.u64(t)) {
					at[8*uint64(i)]++
				}
			}
		}
	}
	if p.source, _ = vote(at); p.source == 0 {
		return fmt.Errorf("no source in a function")
	}
	// the provider: its URL is a path, its text a string long enough for every function. Functions of the engine itself have no path, and
	// may keep their text elsewhere.
	path := func(at uint64) bool {
		t, ok := p.text(at)
		return ok && t.n > 1 && t.n < 4096 && jsPath.MatchString(p.cut(t, 0, t.n))
	}
	urls, ends := map[uint64]int{}, map[uint64]int{}
	for _, e := range es {
		k := p.keyOf(e)
		if ends[k.provider]++; ends[k.provider] > 1 {
			continue
		}
		for i, v := range p.words(k.provider, 0x180/8) {
			if path(v) {
				urls[8*uint64(i)]++
			}
		}
	}
	p.url, _ = vote(urls)
	es = slices.DeleteFunc(es, func(e uint64) bool { return !path(p.u64(p.keyOf(e).provider + p.url)) })
	if p.url == 0 || len(es) < 3 {
		return fmt.Errorf("%d functions of a file", len(es))
	}
	clear(ends)
	for _, e := range es {
		k := p.keyOf(e)
		ends[k.provider] = max(ends[k.provider], int(k.end))
	}
	texts := map[uint64]int{}
	for prov, end := range ends {
		for i, v := range p.words(prov, 0x180/8) {
			if t, ok := p.text(v); ok && t.n >= end && p.cut(t, t.n-1, t.n) != "" {
				texts[8*uint64(i)]++
			}
		}
	}
	// the name stands in the text right before the function begins, which tells the text from other long strings too
	best := 0
	for _, slot := range slices.Sorted(maps.Keys(texts)) {
		n := map[uint64]int{}
		for _, e := range es {
			k := p.keyOf(e)
			t, _ := p.text(p.u64(k.provider + slot))
			before := p.cut(t, int(k.start)-60, int(k.start))
			for i, v := range p.words(p.u64(e+p.unlinked), 0x80/8) {
				if s := p.short(v, 200); s != "" && jsName.MatchString(s) && regexp.MustCompile(`(^|[^\w$])`+regexp.QuoteMeta(s)+`[\s=:(]*(async\s*)?$`).MatchString(before) {
					n[8*uint64(i)]++
				}
			}
		}
		_, most := vote(n)
		if most <= best {
			continue
		}
		best, p.body, p.names = most, slot, nil
		for o, k := range n {
			if k >= max(2, most/5) {
				p.names = append(p.names, o)
			}
		}
		slices.Sort(p.names)
	}
	if len(p.names) == 0 {
		return fmt.Errorf("no name found in the text before its function")
	}
	return nil
}

// keyOf reads which function an executable is.
func (p *jscProc) keyOf(exec uint64) (k jsKey) {
	var b [16]byte
	p.read(exec+p.source, b[:])
	le := binary.LittleEndian
	return jsKey{exec, le.Uint64(b[:]), le.Uint32(b[8:]), le.Uint32(b[12:])}
}

// funcOf is the frame of a function, nil when it is gone. A name is read again after a while: when the garbage collector has given its
// memory to another function with a text just as long, nothing else tells.
func (p *jscProc) funcOf(k jsKey, now time.Time) *jsFunc {
	fn, ok := p.fns[k]
	if ok && now.Sub(fn.at) < 10*time.Second {
		return fn
	}
	un := p.u64(k.exec + p.unlinked)
	if p.keyOf(k.exec) != k {
		return fn // gone; what it was when it was seen before is still right
	}
	if ok && fn.unlinked == un {
		fn.at = now
		return fn
	}
	class := p.classOf(k.exec)
	if !slices.Contains(jsExecutables, class) {
		return nil
	}
	url := p.short(p.u64(k.provider+p.url), 4096)
	path := strings.TrimPrefix(url, "file://")
	path, _, _ = strings.Cut(path, "?")
	t, _ := p.text(p.u64(k.provider + p.body))
	f := libpf.Frame{SourceFile: libpf.Intern(noFile)}
	if path != "" {
		f.SourceFile = libpf.Intern(path)
		f.SourceLine = libpf.SourceLineno(p.lineOf(t, path, int(k.start)-headLen(p.cut(t, int(k.start)-400, int(k.start)+1))))
	}
	name := ""
	if class != "FunctionExecutable" {
		name = "(module)"
	}
	for _, o := range slices.Backward(p.names) {
		if name == "" {
			name = p.short(p.u64(un+o), 200)
		}
	}
	if name == "" {
		if name = nameBefore(p.cut(t, int(k.start)-400, int(k.start))); name == "<anonymous>" {
			if in := around(p.cut(t, int(k.start)-1<<16, int(k.start))); in != "" {
				name = "inside " + in
			}
		}
	}
	f.FunctionName = libpf.Intern(name)
	fn = &jsFunc{f: unique.Make(f), unlinked: un, at: now}
	if len(p.fns) > 20000 { // shortcut: all are forgotten at once, and read again as they run
		clear(p.fns)
	}
	p.fns[k] = fn
	return fn
}

var bodyHead = regexp.MustCompile(`(?:(\((?:[^()]|\([^()]*\))*\)|[\w$]+)\s*=>\s*.|(\((?:[^()]|\([^()]*\))*\))\s*\{)$`)

// headLen: the inside of an async function is a function of its own, which begins after the parameters. In front of it, with its first
// character, is text; the result is how far back the parameters begin, whose line is the one with the name.
func headLen(text string) (n int) {
	m := bodyHead.FindStringIndex(text)
	if m == nil {
		return 0
	}
	return len(utf16.Encode([]rune(text[m[0]:]))) - 1
}

var (
	arrowHead = regexp.MustCompile(`(\((?:[^()]|\([^()]*\))*\)|[\w$]+)\s*=>\s*$`)
	funcHead  = regexp.MustCompile(`\s*(async\s*)?(function\s*\*?\s*)?$`)
	givenTo   = regexp.MustCompile(`([#\w$]+)\s*[=:]\s*$`)
	calleeOf  = regexp.MustCompile(`((?:[\w$]+\??\.)*[\w$]+)\s*$`)
	firstPath = regexp.MustCompile("^\\s*[\"'`](/[^\"'`]{0,60})[\"'`]\\s*,")
)

// nameBefore names a function that the engine has no name for, from the text in front of it: what it is given to, or the call that it is
// an argument of.
func nameBefore(text string) string {
	if strings.HasSuffix(strings.TrimRight(text, " "), "=>") { // the inside of an async arrow function
		text = arrowHead.ReplaceAllString(text, "")
	}
	text = funcHead.ReplaceAllString(text, "")
	if m := givenTo.FindStringSubmatch(text); m != nil {
		return m[1]
	}
	depth := 0
	for i := len(text) - 1; i >= 0; i-- {
		switch text[i] {
		case ')', ']', '}':
			depth++
		case '(', '[', '{':
			if depth--; depth >= 0 {
				continue
			}
			m := calleeOf.FindStringSubmatch(text[:i])
			if text[i] != '(' || m == nil || m[1] == "return" || m[1] == "await" {
				return "<anonymous>"
			}
			if to := firstPath.FindStringSubmatch(text[i+1:]); to != nil {
				return m[1] + `("` + to[1] + `", ...)`
			}
			return m[1] + "(...)"
		}
	}
	return "<anonymous>"
}

var (
	funcLine   = regexp.MustCompile(`^(?:export |default |async )*function\s*\*?\s*([\w$]+)\s*\(.*\{$`)
	givenLine  = regexp.MustCompile(`^(?:export |const |let |var |static )*([#\w$]+)\s*[=:]\s*(?:async\s*)?(?:function\b.*|(?:\(.*\)|[\w$]+)\s*=>\s*)\{$`)
	methodLine = regexp.MustCompile(`^(?:static |async |get |set |\*\s*)*([#\w$]+)\s*\(.*\)\s*\{$`)
)

// around is the function with a name that the end of text is in, "" if there is none: of the lines above that are indented less, the
// first one that begins a function. The engine is given what Bun prints, which is always indented by its blocks.
func around(text string) string {
	lines := strings.Split(text, "\n")
	in := 1 << 30
	for i, l := range slices.Backward(lines) {
		body := strings.TrimLeft(l, " \t")
		n := len(l) - len(body)
		if body == "" && i < len(lines)-1 || n >= in {
			continue
		}
		in = n
		if i == len(lines)-1 {
			continue // its own
		}
		body = strings.TrimRight(body, " \r")
		for _, re := range []*regexp.Regexp{funcLine, givenLine, methodLine} {
			m := re.FindStringSubmatch(body)
			if m == nil || re == methodLine && (strings.Contains(body, "=>") || strings.Contains(body, "function") || slices.Contains([]string{"if", "for", "while", "switch", "catch", "with"}, m[1])) {
				continue
			}
			return m[1]
		}
	}
	return ""
}

// lineOf is the line of the place off of the text t, in the source file at path.
func (p *jscProc) lineOf(t jsText, path string, off int) int {
	f, ok := p.files[t]
	if !ok {
		f = p.readFile(t, path)
		if p.lines += len(f.at); len(p.files) > 2000 || p.lines > 1<<22 {
			clear(p.files)
			p.lines = len(f.at)
		}
		p.files[t] = f
	}
	return f.line(off)
}

const jsFileMax = 1 << 19 // longer ones are bundles: their text is searched for line ends only

func (p *jscProc) readFile(t jsText, path string) *jsFile {
	if t.n > 1<<24 {
		return &jsFile{}
	}
	running := p.cut(t, 0, t.n)
	src, err := readIn(p.pid, path, jsFileMax)
	switch {
	case err != nil && strings.HasPrefix(path, "/$bunfs/"), strings.HasPrefix(running, "// @bun"), src == running:
		return linesOf(running) // Bun runs it as it is
	case err != nil || t.n > jsFileMax:
		return &jsFile{}
	}
	return align(running, src)
}

// readIn reads the file at path as process pid sees it, if it is a regular one of at most limit bytes.
func readIn(pid int, path string, limit int64) (string, error) {
	root, err := unix.Open("/proc/"+strconv.Itoa(pid)+"/root", unix.O_PATH|unix.O_DIRECTORY|unix.O_CLOEXEC, 0)
	if err != nil {
		return "", err
	}
	defer unix.Close(root)
	fd, err := unix.Openat2(root, path, &unix.OpenHow{Flags: unix.O_PATH | unix.O_CLOEXEC, Resolve: unix.RESOLVE_IN_ROOT | unix.RESOLVE_NO_MAGICLINKS})
	if err != nil {
		return "", err
	}
	at := os.NewFile(uintptr(fd), path)
	defer at.Close()
	if st, err := at.Stat(); err != nil || !st.Mode().IsRegular() || st.Size() > limit { // not a pipe, which would never answer
		return "", fmt.Errorf("%s: no file to read: %w", path, err)
	}
	f, err := os.Open(fdPath(at))
	if err != nil {
		return "", err
	}
	defer f.Close()
	b, err := io.ReadAll(io.LimitReader(f, limit))
	return string(b), err
}
