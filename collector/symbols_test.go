package main

import (
	"bytes"
	"cmp"
	"debug/elf"
	"encoding/binary"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"

	"go.opentelemetry.io/ebpf-profiler/libpf/pfelf"
)

const shopSrc = `namespace shop {
struct Cart { int n; int total(int x) const; };
__attribute__((always_inline)) inline int vat(int x) { return x * 19 / 100 + 7; }
__attribute__((noinline)) int Cart::total(int x) const {
  volatile int s = 0;
  for (int i = 0; i < x; i++)
    s += vat(i ^ n);
  return s;
}
}
extern "C" int checkout(shop::Cart *c) { return c->total(5) + 1; }
__asm__(".text\ncopy_words:\n nop\n nop\n nop\n nop\n");
`

// readSyms names all code of function sym in the ELF file at path: address offsets -> what they show, leaf first.
func readSyms(t *testing.T, path, sym string, step uint64) map[uint64][]line {
	t.Helper()
	e, err := elf.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer e.Close()
	syms, _ := e.Symbols()
	dyn, _ := e.DynamicSymbols()
	i := slices.IndexFunc(append(syms, dyn...), func(s elf.Symbol) bool { return s.Name == sym })
	if i < 0 {
		t.Fatalf("no symbol %s in %s", sym, path)
	}
	s := append(syms, dyn...)[i]
	var addrs []uint64
	for a := s.Value; a < s.Value+max(s.Size, step); a += step { // code in assembly has no size
		addrs = append(addrs, a)
	}
	ef, err := pfelf.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer ef.Close()
	sf := &symFile{name: "[" + filepath.Base(path) + "]", index: map[string]uint32{}}
	x := &fileIndex{}
	for range 2 { // the second time from the index
		for _, f := range x.read(ef, []uint64{addrs[0]}) { // one address of a function is enough for all its others
			sf.add(f)
		}
	}
	out := map[uint64][]line{}
	for _, a := range addrs {
		out[a-s.Value] = sf.lines(sf.find(a), a)
	}
	if n := sf.lines(sf.find(s.Value+s.Size+1<<20), 0); len(n) != 1 || n[0].fn != sf.name {
		t.Errorf("an address in no function shows %v", n)
	}
	return out
}

// C++: names demangled, and with debug info the inlined function, its caller's line and its own.
func TestSymbolsCpp(t *testing.T) {
	cc, err := exec.LookPath("clang")
	if err != nil {
		t.Skip("no clang")
	}
	dir := t.TempDir()
	src := filepath.Join(dir, "shop.cc")
	if err := os.WriteFile(src, []byte(shopSrc), 0o600); err != nil {
		t.Fatal(err)
	}
	for _, c := range []struct {
		name  string
		flags []string
		lines bool
	}{{"dwarf5", []string{"-gdwarf-5"}, true}, {"dwarf4", []string{"-gdwarf-4"}, true}, {"symbols", []string{"-g0"}, false}, {"stripped", []string{"-g0", "-Wl,-s"}, false}} {
		so := filepath.Join(dir, c.name+".so")
		if out, err := exec.Command(cc, append(c.flags, "-shared", "-fPIC", "-O2", "-nostdlib", "-x", "c++", src, "-o", so)...).CombinedOutput(); err != nil {
			t.Fatalf("%v\n%s", err, out)
		}
		inlined := 0
		for at, ls := range readSyms(t, so, "_ZNK4shop4Cart5totalEi", 4) {
			outer := ls[len(ls)-1]
			if outer.fn != "shop::Cart::total" || (outer.file != "?") != c.lines || (outer.n > 0) != c.lines {
				t.Fatalf("%s +%d: %v", c.name, at, ls)
			}
			if len(ls) == 2 && ls[0].fn == "shop::vat" && ls[0].n == 3 && ls[1].n == 7 && strings.HasSuffix(ls[0].file, "/shop.cc") && ls[1].file == ls[0].file {
				inlined++
			} else if len(ls) != 1 {
				t.Fatalf("%s +%d: %v", c.name, at, ls)
			}
		}
		if (inlined > 0) != c.lines {
			t.Errorf("%s: %d addresses in the inlined function", c.name, inlined)
		}
		if ls := readSyms(t, so, "checkout", 4)[0]; ls[0].fn != "checkout" {
			t.Errorf("%s: %v", c.name, ls)
		}
		if c.name != "stripped" {
			if ls := readSyms(t, so, "copy_words", 4)[0]; ls[0].fn != "copy_words" {
				t.Errorf("%s: %v", c.name, ls)
			}
		}
	}
}

// Two files linked by the compiler (link-time optimization): a function inlined from one file into the other has its
// name in the other file's debug info.
func TestSymbolsAcrossUnits(t *testing.T) {
	cc, err := exec.LookPath("clang")
	link, err2 := exec.LookPath("llvm-link")
	if err != nil || err2 != nil {
		t.Skip("no clang or llvm-link")
	}
	dir := t.TempDir()
	run := func(cmd string, args ...string) {
		t.Helper()
		c := exec.Command(cmd, args...)
		c.Dir = dir
		if out, err := c.CombinedOutput(); err != nil {
			t.Fatalf("%v\n%s", err, out)
		}
	}
	for name, src := range map[string]string{
		"vat.cc":  "namespace tax { __attribute__((always_inline)) int vat(int x) {\n  return x * 19 / 100 + 7; } }\n",
		"cart.cc": "namespace tax { int vat(int x); }\nint total(int n) {\n  volatile int s = 0;\n  for (int i = 0; i < n; i++)\n    s += tax::vat(i);\n  return s; }\n",
	} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(src), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	for _, v := range []string{"-gdwarf-4", "-gdwarf-5"} {
		run(cc, v, "-O2", "-fPIC", "-emit-llvm", "-c", "vat.cc", "cart.cc")
		run(link, "vat.bc", "cart.bc", "-o", "all.bc")
		run(cc, "-O2", "-fPIC", "-shared", "-nostdlib", "all.bc", "-o", "all.so")
		inlined := 0
		for at, ls := range readSyms(t, filepath.Join(dir, "all.so"), "_Z5totali", 4) {
			if len(ls) == 2 && ls[0].fn == "tax::vat" && strings.HasSuffix(ls[0].file, "/vat.cc") && ls[0].n == 2 && ls[1].fn == "total" && ls[1].n == 5 {
				inlined++
			} else if len(ls) != 1 || ls[0].fn != "total" || !strings.HasSuffix(ls[0].file, "/cart.cc") {
				t.Fatalf("%s +%d: %v", v, at, ls)
			}
		}
		if inlined == 0 {
			t.Errorf("%s: no address in the inlined function", v)
		}
	}
}

func TestSymbolNames(t *testing.T) {
	for in, want := range map[string]string{
		"tcp_sendmsg": "tcp_sendmsg", "parse.isra.0": "parse", "parse.constprop.0.cold": "parse", "parse.part.3": "parse",
		"_ZN4shop4Cart5totalEi.isra.0":                                 "shop::Cart::total",
		"_ZN7tm_rust12score_orders17hf12a6d0409938c96E":                "tm_rust::score_orders",
		"_ZN7tm_rust12score_orders17hf12a6d0409938c96E.llvm.123456789": "tm_rust::score_orders",
		"_RNvCs9ltgdHTiPiY_7tm_rust12score_orders":                     "tm_rust::score_orders",
		"_RINvNtCs9ltgdHTiPiY_4core3mem4swapNtCsa_3std6StringEB6_":     "core::mem::swap",
	} {
		if got := nameOf(in); got != want {
			t.Errorf("nameOf(%q) = %q, want %q", in, got, want)
		}
	}
	// aliases of one address: the plain public name; an address in two functions: the inner one; no function: the label before it
	var tab symTable
	var x fileIndex
	for i, y := range []struct {
		lo   uint64
		size uint32
		bind elf.SymBind
		name string
	}{{4, 40, elf.STB_GLOBAL, "outer"}, {8, 4, elf.STB_LOCAL, "__write_impl"}, {8, 4, elf.STB_WEAK, "write"}, {8, 4, elf.STB_GLOBAL, "__write"}, {8, 4, elf.STB_GLOBAL, "_write"}, {60, 0, elf.STB_LOCAL, "copy"}} {
		e := make([]byte, symSize)
		binary.LittleEndian.PutUint32(e, uint32(len(tab.strs)))
		e[4] = byte(y.bind) << 4
		tab.tab, tab.strs = append(tab.tab, e...), append(tab.strs, y.name+"\x00"...)
		x.syms = append(x.syms, symAt{y.lo, y.size, uint32(i)<<1 | 1})
	}
	tabs := [2]symTable{1: tab}
	slices.SortFunc(x.syms, func(a, b symAt) int { return cmp.Or(cmp.Compare(a.lo, b.lo), -aliasOrder(tabs, a, b)) })
	x.syms = slices.CompactFunc(x.syms, func(a, b symAt) bool { return a.lo == b.lo })
	for at, want := range map[uint64]string{3: "", 4: "outer", 8: "_write", 11: "_write", 12: "outer", 43: "outer", 44: "", 60: "copy", 4155: "copy", 4156: ""} {
		got := ""
		if y, ok := x.sym(at); ok {
			got = string(tab.name(y.num >> 1))
		}
		if got != want {
			t.Errorf("address %d: %q, want %q", at, got, want)
		}
	}
}

// Chromium has over two million symbols: a function at the end of such a table is named too.
func TestSymbolsOfLargeProgram(t *testing.T) {
	const names, n, tab = "\x00.shstrtab\x00.symtab\x00last\x00", 3 << 20, 4096
	f, err := os.Create(filepath.Join(t.TempDir(), "large"))
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	h := elf.Header64{Type: uint16(elf.ET_DYN), Version: 1, Phoff: 64, Shoff: 120, Ehsize: 64, Phentsize: 56, Phnum: 1, Shentsize: 64, Shnum: 3, Shstrndx: 1}
	copy(h.Ident[:], "\x7fELF\x02\x01\x01")
	for at, v := range map[int64]any{0: h, 64: elf.Prog64{Type: uint32(elf.PT_LOAD), Flags: 5, Filesz: tab, Memsz: tab}, 120: []elf.Section64{
		{}, {Name: 1, Type: uint32(elf.SHT_STRTAB), Off: 312, Size: uint64(len(names))},
		{Name: 11, Type: uint32(elf.SHT_SYMTAB), Link: 1, Off: tab, Size: n * symSize},
	}, 312: []byte(names), tab + (n-1)*symSize: elf.Sym64{Name: 19, Info: uint8(elf.STT_FUNC), Shndx: 1, Value: 0x100, Size: 16}} {
		if err := binary.Write(io.NewOffsetWriter(f, at), binary.LittleEndian, v); err != nil {
			t.Fatal(err)
		}
	}
	ef, err := pfelf.Open(f.Name())
	if err != nil {
		t.Fatal(err)
	}
	defer ef.Close()
	x, tabs := &fileIndex{}, [2]symTable{{}, symbolTable(ef, ".symtab")}
	x.symbols(ef, tabs)
	if y, ok := x.sym(0x108); !ok || string(tabs[1].name(y.num>>1)) != "last" {
		t.Errorf("the last of %d symbols is not found (%d functions)", n, len(x.syms))
	}
}

// A file whose debug info is one hole of 1 GB takes no disk space: it must not take that much memory here.
func TestDebugInfoOfAnySize(t *testing.T) {
	const names = "\x00.shstrtab\x00.debug_abbrev\x00"
	var b bytes.Buffer
	h := elf.Header64{Type: uint16(elf.ET_DYN), Version: 1, Phoff: 64, Shoff: 120, Ehsize: 64, Phentsize: 56, Phnum: 1, Shentsize: 64, Shnum: 3, Shstrndx: 1}
	copy(h.Ident[:], "\x7fELF\x02\x01\x01")
	for _, v := range []any{h, elf.Prog64{Type: uint32(elf.PT_LOAD), Flags: 5, Filesz: 4096, Memsz: 4096}, []elf.Section64{
		{}, {Name: 1, Type: uint32(elf.SHT_STRTAB), Off: 312, Size: uint64(len(names))},
		{Name: 11, Type: uint32(elf.SHT_PROGBITS), Off: 4096, Size: 1 << 30},
	}, []byte(names)} {
		if err := binary.Write(&b, binary.LittleEndian, v); err != nil {
			t.Fatal(err)
		}
	}
	path := filepath.Join(t.TempDir(), "hole.so")
	if err := cmp.Or(os.WriteFile(path, b.Bytes(), 0o755), os.Truncate(path, 4096+1<<30)); err != nil {
		t.Fatal(err)
	}
	ef, err := pfelf.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer ef.Close()
	if s := ef.Section(".debug_abbrev"); s == nil || s.Size != 1<<30 {
		t.Fatalf("the test's file has no such section: %v", s)
	}
	var before, after runtime.MemStats
	runtime.ReadMemStats(&before)
	(&fileIndex{}).read(ef, []uint64{0x100})
	runtime.ReadMemStats(&after)
	if n := (after.TotalAlloc - before.TotalAlloc) >> 20; n > 10 {
		t.Errorf("reading it took %d MB of memory", n)
	}
}

// The offsets in a Go program's headers can be anything too.
func TestGoProgramOfAnyContent(t *testing.T) {
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	b, err := os.ReadFile(exe)
	if err != nil {
		t.Fatal(err)
	}
	fns := []goProbeFn{{fn: "runtime.gopark"}}
	path := filepath.Join(t.TempDir(), "go")
	le := binary.LittleEndian
	for i := range int(le.Uint16(b[56:])) { // its program headers: offset and size in the file
		for _, field := range []uint64{8, 32} {
			for _, v := range []uint64{1 << 63, 1<<63 - 1, ^uint64(0)} {
				c := bytes.Clone(b)
				le.PutUint64(c[le.Uint64(b[32:])+uint64(i)*56+field:], v)
				if err := os.WriteFile(path, c, 0o755); err != nil {
					t.Fatal(err)
				}
				_, _ = readGoExe(path, fns)
			}
		}
	}
}
