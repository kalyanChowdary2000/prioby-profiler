package main

import (
	"bytes"
	"cmp"
	"debug/dwarf"
	"debug/elf"
	"encoding/binary"
	"maps"
	"math"
	"path"
	"regexp"
	"runtime/debug"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/ianlancetaylor/demangle"

	"go.opentelemetry.io/ebpf-profiler/libpf"
	"go.opentelemetry.io/ebpf-profiler/libpf/pfelf"
	"go.opentelemetry.io/ebpf-profiler/process"
	"go.opentelemetry.io/ebpf-profiler/reporter"
)

// line is one function of a flame graph: its name, source file and line there.
type line struct {
	fn, file string
	n        int64
}

// noFile is the source file of a native function without debug info, as Parca's server writes it.
const noFile = "?"

// symbols names native frames (C, C++, Rust, a runtime's own code), which the tracer gives as an address in a
// file. see opens the file through a process that maps it, when the first address in a function not known yet
// arrives; resolve reads it at the flush, for all of them: names from the symbol table and, from debug info
// where the file has it, lines and the functions the compiler inlined. What is where in a file is read once
// (fileIndex), and a file is never kept open: that would keep the container's file system in use.
type symbols struct {
	mu    sync.Mutex
	known map[place][]line // nil: wanted, named at the next resolve
	older map[place][]line // what known was before it was full: what a stack still uses goes back
	files map[libpf.FrameMappingFile]*symFile
	small map[libpf.FrameMappingFile]*smallFile
}

// place is an address in a file. Not the frame: kept as a key it takes four times as much memory.
type place struct {
	file libpf.FrameMappingFile
	at   uint64
}

var syms = newSymbols()

func newSymbols() *symbols {
	return &symbols{known: map[place][]line{}, files: map[libpf.FrameMappingFile]*symFile{}, small: map[libpf.FrameMappingFile]*smallFile{}}
}

const (
	maxKnown  = 50_000           // named addresses in known, some 6 MB; as many in older
	maxSyms   = 4 << 20          // symbols read per table; Chromium has two million
	maxFuncs  = 2 << 20          // functions among them that are indexed, 16 bytes each; Chromium has 0.8 million
	maxName   = 4096             // bytes of a symbol's name; a longer one is no compiler's
	maxAbbrev = 64 << 20         // bytes of .debug_abbrev, which is copied; Chromium's has some MB
	maxTable  = 2 << 20          // bytes of it that one unit has; read, they take 20 times as much memory
	maxCode   = 2 << 20          // address ranges kept of a file's units, and of its functions
	maxRows   = 100_000          // line table rows of a function
	smallSyms = 10_000           // symbols of a small file
	maxSmall  = 4 << 20          // bytes kept of all small files; then the one not used for longest is forgotten
	symTime   = 2 * time.Second  // debug info read per file and flush; the functions left keep the symbol table's name
	indexKept = 10 * time.Minute // an index not used for this long is dropped
)

// symFile is one executable or library: its functions seen so far, and the frames waiting for theirs.
type symFile struct {
	name  string            // "[libc.so.6]": what an address no symbol covers shows
	strs  []string          // function names and source files, by the numbers below
	index map[string]uint32 // of strs
	funcs []*symFunc        // by lo
	bare  bool              // no symbol table for its own functions, no debug info: funcs has all there are
	want  []uint64          // addresses
	ef    *pfelf.File       // open while want is not empty
	retry time.Time         // it could not be opened: not before this again
	idx   *fileIndex        // resolve's
	used  time.Time         // when idx was
}

// symFunc is one function; its addresses are offsets from lo.
type symFunc struct {
	lo, hi uint64
	name   uint32
	inl    []inlined // with debug info: the calls inlined in it, a call before those inside it
	rows   []row     // with debug info: the lines of its code, by address
}

type inlined struct {
	lo, hi, name uint32
	file, line   uint32 // where the caller calls it
}

type row struct{ at, file, line uint32 }

// smallFile has the functions of a small file and their names.
type smallFile struct {
	idx   fileIndex // the num of a symAt: where its name starts in names
	names []byte
	used  time.Time
}

// ReportExecutable copies the names of a small file when the tracer reads it for the first process that maps it: a program
// that runs for some milliseconds is gone when see wants to open its files.
func (s *symbols) ReportExecutable(m *reporter.ExecutableMetadata) {
	x := &smallFile{used: time.Now()}
	err := pfelf.Guard(func() error {
		f, err := m.Process.OpenMappingFile(m.Mapping)
		if err != nil {
			return err
		}
		ef, err := pfelf.NewFileFromFS(f)
		if err != nil {
			return err
		}
		defer ef.Close()
		tabs := [2]symTable{symbolTable(ef, ".dynsym"), symbolTable(ef, ".symtab")}
		if len(tabs[0].tab)+len(tabs[1].tab) > smallSyms*symSize {
			return nil
		}
		x.idx.symbols(ef, tabs)
		for i, y := range x.idx.syms {
			if len(x.names) > maxSmall/4 {
				x.idx.syms = x.idx.syms[:i]
				break
			}
			x.idx.syms[i].num = uint32(len(x.names))
			x.names = append(append(x.names, tabs[y.num&1].name(y.num>>1)...), 0)
		}
		x.names = bytes.Clone(x.names)
		return nil
	})
	if err != nil || len(x.idx.syms) == 0 {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.small[m.MappingFile] = x
	for {
		size, oldest := 0, m.MappingFile
		for id, x := range s.small {
			size += 200 + 16*len(x.idx.syms) + len(x.names)
			if x.used.Before(s.small[oldest].used) {
				oldest = id
			}
		}
		if size <= maxSmall {
			return
		}
		delete(s.small, oldest)
	}
}

// name of the function at address at; "": none, or not a small file.
func (x *smallFile) name(at uint64) string {
	if x == nil {
		return ""
	}
	y, ok := x.idx.sym(at)
	if !ok {
		return ""
	}
	x.used = time.Now()
	name, _, _ := bytes.Cut(x.names[y.num:], []byte{0})
	return nameOf(string(name))
}

// see takes note of a stack's native frames, while the process that runs them is there to open their files.
func (s *symbols) see(pid libpf.PID, fs []frame) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, f := range fs {
		v := f.Value()
		if v.Type != libpf.NativeFrame || !v.Mapping.Valid() {
			continue
		}
		m := v.Mapping.Value()
		at := place{m.File, uint64(v.AddressOrLineno)}
		if _, ok := s.known[at]; ok {
			continue
		}
		if ls := s.older[at]; ls != nil {
			s.known[at] = ls
			continue
		}
		sf := s.files[m.File]
		if sf == nil {
			sf = &symFile{name: "[" + m.File.Value().FileName.String() + "]", index: map[string]uint32{}}
			s.files[m.File] = sf
		}
		if fn := sf.find(at.at); fn != nil || sf.bare {
			s.known[at] = sf.lines(fn, at.at)
			continue
		}
		if sf.ef == nil && time.Now().After(sf.retry) {
			if sf.ef = openMapped(pid, m); sf.ef == nil {
				sf.retry = time.Now().Add(10 * time.Second)
			}
		}
		if sf.ef != nil {
			sf.want = append(sf.want, at.at)
			s.known[at] = nil
		} else if name := s.small[m.File].name(at.at); name != "" { // the process is gone
			s.known[at] = []line{{name, noFile, 0}} // shortcut: no lines and inlined functions, until known is full: small files with debug info are rare
		}
	}
}

// openMapped opens the file of mapping m of process pid, also a deleted or replaced one. nil: the process is gone.
func openMapped(pid libpf.PID, m libpf.FrameMappingData) (ef *pfelf.File) {
	file := m.File.Value()
	pr := process.New(pid, pid)
	_, _ = pr.IterateMappings(func(rm process.RawMapping) bool {
		if rm.FileOffset != m.FileOffset || path.Base(rm.Path) != file.FileName.String() {
			return true
		}
		if id, err := pr.CalculateMappingFileID(&rm); err != nil || id != file.FileID { // another file of that name
			return true
		}
		if f, err := pr.OpenMappingFile(&rm); err == nil {
			_ = pfelf.Guard(func() (err error) { ef, err = pfelf.NewFileFromFS(f); return err })
		}
		return ef == nil
	})
	return ef
}

// resolve names the frames seen since the last call, and closes their files.
func (s *symbols) resolve() {
	type job struct {
		file libpf.FrameMappingFile
		sf   *symFile
		ef   *pfelf.File
		want []uint64
	}
	var jobs []job
	s.mu.Lock()
	for file, sf := range s.files {
		if sf.ef != nil {
			slices.Sort(sf.want)
			jobs = append(jobs, job{file, sf, sf.ef, slices.Compact(sf.want)})
			sf.ef, sf.want = nil, nil
		}
	}
	s.mu.Unlock()
	for _, j := range jobs {
		if j.sf.idx == nil {
			j.sf.idx = &fileIndex{}
		}
		j.sf.used = time.Now()
		fns := j.sf.idx.read(j.ef, j.want) // not under the lock: it can take a second, and stacks keep coming
		_ = j.ef.Close()
		s.mu.Lock()
		j.sf.bare = j.sf.idx.bare
		for _, fn := range fns {
			j.sf.add(fn)
		}
		for _, at := range j.want {
			s.known[place{j.file, at}] = j.sf.lines(j.sf.find(at), at)
		}
		s.mu.Unlock()
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, sf := range s.files {
		if time.Since(sf.used) > indexKept {
			sf.idx = nil
		}
	}
	if len(s.known) > maxKnown {
		s.older, s.known = s.known, map[place][]line{}
		maps.DeleteFunc(s.files, func(_ libpf.FrameMappingFile, sf *symFile) bool { return sf.ef == nil && sf.idx == nil })
	}
}

// lines is what frame f shows, leaf first: its function, or the functions inlined at its address and the one they are in.
func (s *symbols) lines(f frame) []line {
	v := f.Value()
	fn, file := v.FunctionName.String(), v.SourceFile.String()
	switch {
	case v.Type == libpf.KernelFrame:
		if fn == "" {
			fn = "[kernel]"
		}
		return []line{{fn, "vmlinux", 0}}
	case fn != "":
		return []line{{fn, file, int64(v.SourceLine)}}
	case v.Type != libpf.NativeFrame: // a runtime's function whose name could not be read
		return []line{{"[" + v.Type.String() + "]", noFile, 0}}
	case !v.Mapping.Valid():
		return []line{{"[unknown]", noFile, 0}}
	}
	at := place{v.Mapping.Value().File, uint64(v.AddressOrLineno)}
	s.mu.Lock()
	defer s.mu.Unlock()
	if ls := s.known[at]; ls != nil {
		return ls
	}
	if ls := s.older[at]; ls != nil {
		return ls
	}
	return []line{{"[" + at.file.Value().FileName.String() + "]", noFile, 0}}
}

func (sf *symFile) num(s string) uint32 {
	n, ok := sf.index[s]
	if !ok {
		n = uint32(len(sf.strs))
		sf.strs = append(sf.strs, s)
		sf.index[s] = n
	}
	return n
}

// find is the known function that holds address at: the one that starts last, as a symbol can lie inside another.
func (sf *symFile) find(at uint64) *symFunc {
	i := before(sf.funcs, at, func(f *symFunc) uint64 { return f.lo })
	for n := 0; i > 0 && n < 8; n++ {
		if i--; at < sf.funcs[i].hi {
			return sf.funcs[i]
		}
	}
	return nil
}

func (sf *symFile) lines(fn *symFunc, at uint64) []line {
	if fn == nil {
		return []line{{sf.name, noFile, 0}}
	}
	off := uint32(at - fn.lo)
	out := []line{{fn: sf.strs[fn.name]}}
	for _, n := range fn.inl { // a call that holds the address lies inside the last one that did
		if n.lo <= off && off < n.hi {
			out[len(out)-1].file, out[len(out)-1].n = sf.strs[n.file], int64(n.line)
			out = append(out, line{fn: sf.strs[n.name]})
		}
	}
	leaf := &out[len(out)-1]
	leaf.file = noFile
	i, found := slices.BinarySearchFunc(fn.rows, off, func(r row, at uint32) int { return cmp.Compare(r.at, at) })
	if !found {
		i--
	}
	if i >= 0 && i < len(fn.rows) {
		leaf.file, leaf.n = sf.strs[fn.rows[i].file], int64(fn.rows[i].line)
	}
	slices.Reverse(out)
	return out
}

// foundFunc is a function as read from a file, its strings not numbered yet.
type foundFunc struct {
	lo, hi uint64
	name   string
	inl    []foundInl
	rows   []foundRow
}

type foundInl struct {
	lo, hi     uint64
	name, file string
	line       int
}

type foundRow struct {
	at   uint64
	file string
	line int
}

func (sf *symFile) add(f foundFunc) {
	fn := &symFunc{lo: f.lo, hi: f.hi, name: sf.num(f.name)}
	for _, n := range f.inl {
		fn.inl = append(fn.inl, inlined{uint32(n.lo - f.lo), uint32(n.hi - f.lo), sf.num(n.name), sf.num(n.file), uint32(n.line)})
	}
	for _, r := range f.rows {
		fn.rows = append(fn.rows, row{uint32(r.at - f.lo), sf.num(r.file), uint32(r.line)})
	}
	i, found := slices.BinarySearchFunc(sf.funcs, fn.lo, func(f *symFunc, lo uint64) int { return cmp.Compare(f.lo, lo) })
	if found {
		sf.funcs[i] = fn
	} else {
		sf.funcs = slices.Insert(sf.funcs, i, fn)
	}
}

// fileIndex says where a file keeps its functions. It is read once; the names and lines stay in the file.
type fileIndex struct {
	done, bare bool
	syms       []symAt    // the functions of its symbol tables, by address
	units      []unitAt   // the units of its debug info, as they lie in .debug_info
	code       []unitCode // their code, by address
	funcs      []funcAt   // the functions of the units read so far (unitAt.read), by address
}

type symAt struct {
	lo   uint64
	size uint32 // 0: a label
	num  uint32 // its number in its table << 1 | the table (symTables)
}

type unitAt struct {
	off, end uint64
	read     bool
}

type unitCode struct {
	lo, hi uint64
	unit   int
}

type funcAt struct {
	lo, hi uint64
	unit   int
	off    dwarf.Offset // in the unit
}

// before is the number of entries of l, sorted by the address start gives, that start at or before at.
func before[T any](l []T, at uint64, start func(T) uint64) int {
	i, _ := slices.BinarySearchFunc(l, at, func(e T, at uint64) int {
		if start(e) > at {
			return 1
		}
		return -1
	})
	return i
}

// read finds the functions that hold addrs (sorted). The file comes from a container, so it can be anything:
// what cannot be read, or changes while it is read, leaves its addresses without a name and never stops prioby.
func (x *fileIndex) read(ef *pfelf.File, addrs []uint64) (out []foundFunc) {
	defer debug.SetPanicOnFault(debug.SetPanicOnFault(true)) // a mapped file that is cut short faults
	defer func() {
		if e := recover(); e != nil {
			logf("symbols: a file could not be read: %v", e)
		}
	}()
	first := !x.done
	x.done = true
	tabs := [2]symTable{symbolTable(ef, ".dynsym"), symbolTable(ef, ".symtab")}
	w := newDwarfReader(ef, x)
	if first {
		x.symbols(ef, tabs)
		w.index()
		x.bare = len(tabs[1].tab) == 0 && len(x.code) == 0 && len(x.syms) <= 10_000
	}
	if x.bare {
		for _, y := range x.syms {
			out = append(out, foundFunc{lo: y.lo, hi: y.lo + uint64(y.size), name: nameOf(string(tabs[y.num&1].name(y.num >> 1)))})
		}
		return out
	}
	for _, a := range addrs {
		if y, ok := x.sym(a); ok && (len(out) == 0 || out[len(out)-1].lo != y.lo) {
			out = append(out, foundFunc{lo: y.lo, hi: y.lo + uint64(y.size), name: nameOf(string(tabs[y.num&1].name(y.num >> 1)))})
		}
	}
	return append(out, w.funcs(addrs)...) // each replaces the table's (symFile.add)
}

// clones are the marks a compiler adds to a part or a copy of a function: names that change from build to build.
var clones = regexp.MustCompile(`(?:\.(?:isra|constprop|part|cold|lto_priv|llvm)(?:\.\d+)*)+$`)

// nameOf is a symbol's name as Parca's server shows it: C++ and Rust names demangled, without parameters.
func nameOf(symbol string) string {
	if len(symbol) > maxName { // not worth the demangler's time
		return symbol[:80]
	}
	name := demangle.Filter(clones.ReplaceAllString(symbol, ""), demangle.NoParams, demangle.NoTemplateParams)
	return strings.ReplaceAll(strings.ReplaceAll(name, "::<>", ""), "<>", "") // what is left of Rust's type parameters
}

// symTable is a symbol table and its names, in the mapped file.
type symTable struct{ tab, strs []byte }

const symSize = 24 // Elf64_Sym: name 0-3, info 4, section 6-7, value 8-15, size 16-23

func symbolTable(ef *pfelf.File, name string) symTable {
	sec := ef.Section(name)
	if sec == nil || int(sec.Link) >= len(ef.Sections) {
		return symTable{}
	}
	tab, err := sec.Data(64 << 20)
	strs, err2 := ef.Sections[sec.Link].Data(64 << 20)
	if err != nil || err2 != nil {
		return symTable{}
	}
	return symTable{tab[:min(len(tab)/symSize, maxSyms)*symSize], strs}
}

// name of symbol n; nil: none, or a mark for where code or data starts ($x, $d).
func (t symTable) name(n uint32) []byte {
	at := int(binary.LittleEndian.Uint32(t.tab[n*symSize:]))
	if at >= len(t.strs) || t.strs[at] == 0 || t.strs[at] == '$' || t.strs[at] == '.' {
		return nil
	}
	name := t.strs[at:min(at+maxName+1, len(t.strs))]
	if n := bytes.IndexByte(name, 0); n >= 0 {
		name = name[:n]
	}
	return name
}

// symbols lists the functions of both tables by address, with one name each. The full table (.symtab) gives labels
// too, where no function is: code written in assembly often has neither type nor size (the JVM's memory copies).
func (x *fileIndex) symbols(ef *pfelf.File, tabs [2]symTable) {
	le := binary.LittleEndian
	all := make([]symAt, 0, min((len(tabs[0].tab)+len(tabs[1].tab))/symSize, maxFuncs))
	for t, tab := range tabs {
		for n := uint32(0); int(n) < len(tab.tab)/symSize && len(all) < maxFuncs; n++ {
			y := tab.tab[n*symSize:]
			lo, size, sec, ty := le.Uint64(y[8:]), le.Uint64(y[16:]), int(le.Uint16(y[6:])), elf.ST_TYPE(y[4])
			if lo == 0 || sec == 0 || size > math.MaxUint32 || ty != elf.STT_FUNC && ty != elf.STT_NOTYPE {
				continue
			}
			if ty == elf.STT_NOTYPE {
				size = 0
			}
			if size == 0 && (t == 0 || sec >= len(ef.Sections) || ef.Sections[sec].Flags&elf.SHF_EXECINSTR == 0) || tab.name(n) == nil {
				continue
			}
			all = append(all, symAt{lo, uint32(size), n<<1 | uint32(t)})
		}
	}
	slices.SortFunc(all, func(a, b symAt) int {
		if a.lo != b.lo {
			return cmp.Compare(a.lo, b.lo)
		}
		return -aliasOrder(tabs, a, b)
	})
	var end uint64  // of the functions so far
	kept := all[:0] // what is kept of all moves to its front
	for i, y := range all {
		if i > 0 && all[i-1].lo == y.lo || y.size == 0 && y.lo < end {
			continue
		}
		end = max(end, y.lo+uint64(y.size))
		kept = append(kept, y)
	}
	x.syms = slices.Clone(kept)
}

// aliasOrder chooses among the names of one address, as perf and Parca's server do: a function before a label, then a
// global name, the one with fewer underscores in front, the longer one.
func aliasOrder(tabs [2]symTable, a, b symAt) int {
	rank := func(y symAt) int {
		bind := elf.ST_BIND(tabs[y.num&1].tab[(y.num>>1)*symSize+4])
		return slices.Index([]elf.SymBind{elf.STB_WEAK, elf.STB_LOCAL, elf.STB_GLOBAL}, bind)
	}
	under := func(b []byte) int { return len(b) - len(bytes.TrimLeft(b, "_")) }
	an, bn := tabs[a.num&1].name(a.num>>1), tabs[b.num&1].name(b.num>>1)
	return cmp.Or(cmp.Compare(min(a.size, 1), min(b.size, 1)), cmp.Compare(rank(a), rank(b)), cmp.Compare(under(bn), under(an)),
		cmp.Compare(len(an), len(bn)), bytes.Compare(an, bn))
}

// sym is the function that holds address at: the one that starts last, as a symbol can lie inside another. In no
// function: the label just before it.
func (x *fileIndex) sym(at uint64) (symAt, bool) {
	i := before(x.syms, at, func(y symAt) uint64 { return y.lo })
	for n := i - 1; n >= max(i-8, 0); n-- {
		if y := x.syms[n]; at-y.lo < uint64(y.size) {
			return y, true
		}
	}
	if i > 0 {
		if y := x.syms[i-1]; y.size == 0 && at-y.lo < 4096 {
			y.size = uint32(at + 1 - y.lo)
			return y, true
		}
	}
	return symAt{}, false
}

// dwarfReader reads one file's debug info, a unit at a time: dwarf.New reads the abbreviations of all it is given,
// which takes a tenth of a second and more for a large program. Compressed debug info (cgo programs) is not read.
type dwarfReader struct {
	x       *fileIndex
	sec     map[string][]byte
	patched map[uint64]bool // the abbreviation tables localRefs has changed
	open    map[int]*dwarf.Data
	names   map[[2]uint64]string // by unit and offset in it
	end     time.Time
	n       uint
}

func newDwarfReader(ef *pfelf.File, x *fileIndex) *dwarfReader {
	w := &dwarfReader{x: x, sec: map[string][]byte{}, patched: map[uint64]bool{}, open: map[int]*dwarf.Data{}, names: map[[2]uint64]string{}, end: time.Now().Add(symTime)}
	for _, n := range []string{"info", "abbrev", "line", "ranges", "str", "addr", "line_str", "str_offsets", "rnglists"} {
		if s := ef.Section(".debug_" + n); s != nil {
			w.sec[n], _ = s.Data(0)
		}
	}
	if len(w.sec["abbrev"]) > maxAbbrev { // a hole in the file costs its owner nothing, and a copy of it as much memory as it says
		w.sec = map[string][]byte{}
	}
	w.sec["abbrev"] = bytes.Clone(w.sec["abbrev"]) // localRefs writes to it
	return w
}

// index lists the units and the addresses of their code.
func (w *dwarfReader) index() {
	info := w.sec["info"]
	for off := uint64(0); off+12 < uint64(len(info)) && w.time(); {
		n, head := uint64(binary.LittleEndian.Uint32(info[off:])), uint64(4)
		if n == math.MaxUint32 { // 64-bit DWARF
			n, head = binary.LittleEndian.Uint64(info[off+4:]), 12
		}
		end := off + head + n
		if n == 0 || end < off || end > uint64(len(info)) {
			return
		}
		u := len(w.x.units)
		w.x.units = append(w.x.units, unitAt{off: off, end: end})
		if d := w.unitData(u); d != nil {
			if cu, err := d.Reader().Next(); err == nil && cu != nil {
				ranges, _ := d.Ranges(cu)
				for _, r := range ranges {
					if r[0] > 0 && r[0] < r[1] && len(w.x.code) < maxCode { // one list can be named by every unit
						w.x.code = append(w.x.code, unitCode{r[0], r[1], u})
					}
				}
			}
			delete(w.open, u)
		}
		off = end
	}
	slices.SortFunc(w.x.code, func(a, b unitCode) int { return cmp.Compare(a.lo, b.lo) })
	w.x.units, w.x.code = slices.Clip(w.x.units), slices.Clip(w.x.code)
}

// unitData is unit u as if the file had no other; nil: it cannot be read.
func (w *dwarfReader) unitData(u int) *dwarf.Data {
	if d, ok := w.open[u]; ok {
		return d
	}
	at := w.x.units[u]
	if at.end > uint64(len(w.sec["info"])) {
		return nil
	}
	info := w.sec["info"][at.off:at.end]
	d, err := dwarf.New(w.localRefs(info), nil, nil, info, w.sec["line"], nil, w.sec["ranges"], w.sec["str"])
	if err != nil {
		d = nil
	} else {
		for _, n := range []string{"addr", "line_str", "str_offsets", "rnglists"} { // DWARF 5
			if b := w.sec[n]; b != nil {
				_ = d.AddSection(".debug_"+n, b)
			}
		}
	}
	w.open[u] = d
	return d
}

// localRefs changes the type of the references a unit makes into other units (link-time optimization makes them),
// in our copy of its abbreviations, to a plain number of the same size: dwarf.New would take them for offsets in the unit.
// It returns the abbreviations up to the end of the unit's.
func (w *dwarfReader) localRefs(info []byte) []byte {
	const refAddr, data4, data8, implicitConst = 0x10, 0x06, 0x07, 0x21
	le, head, size, as := binary.LittleEndian, 4, 4, byte(data4)
	if le.Uint32(info) == math.MaxUint32 {
		head, size, as = 12, 8, data8
	}
	if len(info) < head+12 {
		return nil
	}
	vers, at := le.Uint16(info[head:]), head+2
	if vers >= 5 {
		at += 2 // the unit's type and address size
	} else if vers == 2 {
		as = data8 // an address
	}
	off := uint64(le.Uint32(info[at:]))
	if size == 8 {
		off = le.Uint64(info[at:])
	}
	if off >= uint64(len(w.sec["abbrev"])) {
		return nil
	}
	abbrev := w.sec["abbrev"][:min(off+maxTable, uint64(len(w.sec["abbrev"])))]
	if w.patched[off] {
		return abbrev
	}
	w.patched[off] = true
	b := abbrev[off:]
	next := func() uint64 {
		v, n := binary.Uvarint(b)
		if n <= 0 {
			b = nil
			return 0
		}
		b = b[n:]
		return v
	}
	for next() != 0 { // a declaration: its number, tag, whether it has children, then pairs of attribute and type
		next()
		b = b[min(1, len(b)):]
		for {
			attr, at := next(), b
			form := next()
			if form == refAddr {
				at[0] = as
			} else if form == implicitConst {
				next()
			}
			if attr == 0 && form == 0 {
				break
			}
		}
	}
	return abbrev
}

// funcs reads the functions that hold addrs (sorted), with their lines and the calls inlined in them.
func (w *dwarfReader) funcs(addrs []uint64) (out []foundFunc) {
	for _, a := range addrs {
		if i := before(w.x.code, a, func(c unitCode) uint64 { return c.lo }) - 1; i >= 0 && a < w.x.code[i].hi && !w.x.units[w.x.code[i].unit].read && w.time() {
			w.x.units[w.x.code[i].unit].read = true
			w.list(w.x.code[i].unit)
		}
	}
	slices.SortFunc(w.x.funcs, func(a, b funcAt) int { return cmp.Compare(a.lo, b.lo) })
	in := map[int][]funcAt{} // by unit
	for _, a := range addrs {
		if i := before(w.x.funcs, a, func(f funcAt) uint64 { return f.lo }) - 1; i >= 0 && a < w.x.funcs[i].hi {
			if f, l := w.x.funcs[i], in[w.x.funcs[i].unit]; len(l) == 0 || l[len(l)-1] != f {
				in[f.unit] = append(l, f)
			}
		}
	}
	for u, fs := range in {
		if d := w.unitData(u); d != nil && w.time() {
			out = append(out, w.unit(u, d, fs)...)
		}
	}
	return out
}

// time: there is some left (symTime).
func (w *dwarfReader) time() bool { return time.Now().Before(w.end) }

// next is r.Next until the time is up; nil: the end.
func (w *dwarfReader) next(r *dwarf.Reader) *dwarf.Entry {
	if w.n++; w.n%1024 == 0 && !w.time() {
		return nil
	}
	e, err := r.Next()
	if err != nil {
		return nil
	}
	return e
}

// skip moves r past the children of e, which r has just read. Not r.SkipChildren: it calls itself for each level, and
// a file made to have millions of levels would end the process.
func (w *dwarfReader) skip(r *dwarf.Reader, e *dwarf.Entry) {
	depth := 0
	for {
		if e.Tag == 0 {
			depth--
		} else if next, ok := e.Val(dwarf.AttrSibling).(dwarf.Offset); ok && e.Children && next > e.Offset {
			r.Seek(next)
		} else if e.Children {
			depth++
		}
		if depth <= 0 {
			return
		}
		if e = w.next(r); e == nil {
			return
		}
	}
}

// list adds the functions of unit u to the index.
func (w *dwarfReader) list(u int) {
	d := w.unitData(u)
	if d == nil {
		return
	}
	r := d.Reader()
	if cu, err := r.Next(); err != nil || cu == nil || !cu.Children {
		return
	}
	for depth := 1; depth > 0; {
		e := w.next(r)
		if e == nil {
			break
		}
		switch e.Tag {
		case 0:
			depth--
		case dwarf.TagNamespace, dwarf.TagModule, dwarf.TagStructType, dwarf.TagClassType, dwarf.TagUnionType, dwarf.TagEnumerationType:
			if e.Children {
				depth++
			}
		case dwarf.TagSubprogram:
			ranges, _ := d.Ranges(e) // a function split into a hot and a cold part has two
			for _, p := range ranges {
				if p[0] > 0 && p[0] < p[1] && p[1]-p[0] < 1<<31 && len(w.x.funcs) < maxCode {
					w.x.funcs = append(w.x.funcs, funcAt{p[0], p[1], u, e.Offset})
				}
			}
			w.skip(r, e)
		default:
			w.skip(r, e)
		}
	}
}

// unit reads the functions fs of unit u.
func (w *dwarfReader) unit(u int, d *dwarf.Data, fs []funcAt) (out []foundFunc) {
	r := d.Reader()
	cu, err := r.Next()
	if err != nil || cu == nil {
		return nil
	}
	lr, err := d.LineReader(cu)
	if err != nil || lr == nil {
		return nil
	}
	files := lr.Files()
	for _, at := range fs {
		r.Seek(at.off)
		e := w.next(r)
		if e == nil {
			break
		}
		f := foundFunc{lo: at.lo, hi: at.hi, name: w.name(u, e)}
		for _, n := range w.inlined(u, d, r, e, files) {
			if f.lo <= n.lo && n.hi <= f.hi {
				f.inl = append(f.inl, n)
			}
		}
		out = append(out, f)
	}
	w.rows(lr, out)
	return out
}

// inlined lists the calls inlined in subprogram e, whose children r stands before: a call before those inside it.
func (w *dwarfReader) inlined(u int, d *dwarf.Data, r *dwarf.Reader, e *dwarf.Entry, files []*dwarf.LineFile) (out []foundInl) {
	if !e.Children {
		return nil
	}
	for depth := 1; depth > 0 && len(out) < 50_000; {
		c := w.next(r)
		if c == nil {
			break
		}
		switch c.Tag {
		case 0:
			depth--
		case dwarf.TagInlinedSubroutine:
			file, line := noFile, 0
			if n, ok := c.Val(dwarf.AttrCallFile).(int64); ok && n >= 0 && int(n) < len(files) && files[n] != nil {
				file = files[n].Name
			}
			if n, ok := c.Val(dwarf.AttrCallLine).(int64); ok {
				line = int(n)
			}
			ranges, _ := d.Ranges(c)
			for _, p := range ranges[:min(len(ranges), 1000)] {
				out = append(out, foundInl{p[0], p[1], w.name(u, c), file, line})
			}
			if c.Children {
				depth++
			}
		case dwarf.TagLexDwarfBlock:
			if c.Children {
				depth++
			}
		default:
			w.skip(r, c)
		}
	}
	return out
}

// name is the name of the function e (of unit u) is or is a copy of: its linker name, which has its class or module,
// else (C) the plain one.
func (w *dwarfReader) name(u int, e *dwarf.Entry) string {
	key := [2]uint64{uint64(u), uint64(e.Offset)}
	if n, ok := w.names[key]; ok {
		return n
	}
	name, plain := "", ""
	for i := 0; e != nil && i < 4; i++ {
		if s, ok := e.Val(dwarf.AttrLinkageName).(string); ok {
			name = nameOf(s)
			break
		}
		if s, ok := e.Val(dwarf.AttrName).(string); ok && plain == "" {
			plain = s
		}
		of := e.Val(dwarf.AttrAbstractOrigin)
		if of == nil {
			of = e.Val(dwarf.AttrSpecification)
		}
		var at dwarf.Offset
		switch o := of.(type) {
		case dwarf.Offset:
			at = o
		case int64: // in another unit (localRefs)
			if u = before(w.x.units, uint64(o), func(v unitAt) uint64 { return v.off }) - 1; u >= 0 && uint64(o) < w.x.units[u].end {
				at = dwarf.Offset(uint64(o) - w.x.units[u].off)
			}
		}
		if e = nil; at != 0 {
			if d := w.unitData(u); d != nil {
				r := d.Reader()
				r.Seek(at)
				e, _ = r.Next()
			}
		}
	}
	if name = cmp.Or(name, plain, "?"); len(name) > 4096 {
		name = name[:80]
	}
	w.names[key] = name
	return name
}

// rows gives fns the line table rows of their code.
func (w *dwarfReader) rows(lr *dwarf.LineReader, fns []foundFunc) {
	if len(fns) == 0 {
		return
	}
	slices.SortFunc(fns, func(a, b foundFunc) int { return cmp.Compare(a.lo, b.lo) })
	var e dwarf.LineEntry
	for lr.Next(&e) == nil {
		if w.n++; w.n%1024 == 0 && !w.time() {
			for i := range fns { // some of its lines would be taken for all
				fns[i].rows = nil
			}
			return
		}
		if e.EndSequence || e.Line == 0 || e.File == nil {
			continue
		}
		i, found := slices.BinarySearchFunc(fns, e.Address, func(f foundFunc, at uint64) int { return cmp.Compare(f.lo, at) })
		if !found {
			i--
		}
		if i < 0 || e.Address >= fns[i].hi {
			continue
		}
		rs := fns[i].rows
		switch n := len(rs); {
		case n > 0 && rs[n-1].at == e.Address: // several rows for one address: the last is its line
			rs[n-1].file, rs[n-1].line = e.File.Name, e.Line
		case n > 0 && (n >= maxRows || rs[n-1].at > e.Address || rs[n-1].line == e.Line && rs[n-1].file == e.File.Name):
		default:
			fns[i].rows = append(rs, foundRow{e.Address, e.File.Name, e.Line})
		}
	}
}
