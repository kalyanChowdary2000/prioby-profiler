package main

import (
	"cmp"
	"debug/elf"
	"encoding/binary"
	"os"
	"os/exec"
	"path/filepath"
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
