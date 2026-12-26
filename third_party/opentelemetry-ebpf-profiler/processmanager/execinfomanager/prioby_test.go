package execinfomanager // Prioby's own tests: what it changed in this package, so that the next import of upstream keeps it.

import (
	"bytes"
	"debug/elf"
	"encoding/binary"
	"errors"
	"math/rand"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"go.opentelemetry.io/ebpf-profiler/host"
	"go.opentelemetry.io/ebpf-profiler/interpreter/interpreterconfig"
	"go.opentelemetry.io/ebpf-profiler/libpf/pfelf"
	"go.opentelemetry.io/ebpf-profiler/nativeunwind/elfunwindinfo"
	sdtypes "go.opentelemetry.io/ebpf-profiler/nativeunwind/stackdeltatypes"
	pmebpf "go.opentelemetry.io/ebpf-profiler/processmanager/ebpfapi"
	"go.opentelemetry.io/ebpf-profiler/support"
	"go.opentelemetry.io/ebpf-profiler/util"
)

// noMaps takes what would go to the kernel. A method that it lacks is a nil pointer.
type noMaps struct{ pmebpf.EbpfHandler }

func (noMaps) UpdateUnwindInfo(uint16, sdtypes.UnwindInfo) error { return nil }
func (noMaps) UpdateExeIDToStackDeltas(host.FileID, []pmebpf.StackDeltaEBPF) (uint16, error) {
	return 8, nil
}
func (noMaps) UpdateStackDeltaPages(host.FileID, []uint16, uint16, uint64) error { return nil }
func (noMaps) UpdateInterpreterOffsets(uint16, host.FileID, []util.Range) error  { return nil }
func (noMaps) UpdateProgArray(string, uint32, string) error                      { return nil }
func (noMaps) CoredumpTest() bool                                                { return false }

func newManager(t *testing.T) *ExecutableInfoManager {
	conf := interpreterconfig.AllInterpreters()
	conf.CUDA.Disabled = true
	mgr, err := NewExecutableInfoManager(elfunwindinfo.NewStackDeltaProvider(), noMaps{}, conf)
	require.NoError(t, err)
	return mgr
}

func refTo(path, name string) *pfelf.Reference {
	return pfelf.NewReferenceWithOpenFunc("/usr/lib/"+name, os.DirFS("/nowhere"), func() (*pfelf.File, error) { return pfelf.Open(path) })
}

// seeds are a library, an interpreter and a Go program. PRIOBY_SEEDS: more files, separated by commas.
func seeds(t *testing.T) []string {
	exe, err := os.Executable()
	require.NoError(t, err)
	dir := "../../nativeunwind/elfunwindinfo/testdata/"
	out := []string{exe, dir + "test.so", dir + "schrodinger-libpython3.8.so.1.0"}
	if s := os.Getenv("PRIOBY_SEEDS"); s != "" {
		out = append(out, strings.Split(s, ",")...)
	}
	return out
}

// A container's file can hold anything: whatever is changed in a normal one, the profiler goes on, and soon.
func TestHostileFiles(t *testing.T) {
	run := time.Second
	if d, err := time.ParseDuration(os.Getenv("PRIOBY_FUZZ")); err == nil {
		run = d
	}
	mgr, id := newManager(t), host.FileID(0)
	le := binary.LittleEndian
	for _, seed := range seeds(t) {
		b, err := os.ReadFile(seed)
		require.NoError(t, err)
		f, err := elf.NewFile(bytes.NewReader(b))
		require.NoError(t, err)
		// Where most of the offsets, sizes and counts are.
		var parts [][2]int
		parts = append(parts, [2]int{24, 64}, [2]int{int(le.Uint64(b[32:])), 56 * len(f.Progs)}, [2]int{int(le.Uint64(b[40:])), 64 * len(f.Sections)})
		for _, s := range f.Sections {
			switch s.Name {
			case ".gopclntab", ".go.buildinfo", ".dynamic", ".gnu.hash", ".hash", ".eh_frame", ".eh_frame_hdr", ".note.gnu.build-id", ".note.go.buildid", ".dynsym", ".go.module":
				parts = append(parts, [2]int{int(s.Offset), min(int(s.Size), 4096)})
			}
		}
		r := rand.New(rand.NewSource(1))
		path := filepath.Join(t.TempDir(), "x")
		require.NoError(t, os.WriteFile(path, b, 0o755))
		w, err := os.OpenFile(path, os.O_RDWR, 0)
		require.NoError(t, err)
		n, odd := 0, map[string]int{}
		for end := time.Now().Add(run); time.Now().Before(end); n++ {
			var ats []int64
			for range 1 + r.Intn(4) {
				p := parts[r.Intn(len(parts))]
				at := int64(p[0]+r.Intn(max(p[1], 1))) &^ 7
				if at+8 > int64(len(b)) {
					continue
				}
				v := le.Uint64(b[at:])
				switch r.Intn(6) {
				case 0:
					v ^= 1 << r.Intn(64)
				case 1:
					v = 1 << 63
				case 2:
					v = uint64(r.Int63())
				case 3:
					v = 1 << r.Intn(63)
				case 4:
					v = ^uint64(0)
				case 5:
					v = v&^0xffffffff | uint64(r.Uint32())
				}
				_, err = w.WriteAt(le.AppendUint64(nil, v), at)
				require.NoError(t, err)
				ats = append(ats, at)
			}
			id++
			ref, start := refTo(path, filepath.Base(seed)), time.Now()
			_, err := mgr.AddOrIncRef(id, ref)
			ref.Close()
			if err != nil && strings.Contains(err.Error(), "unreadable") {
				odd[err.Error()]++
			}
			if d := time.Since(start); d > 5*time.Second {
				t.Errorf("%s changed at %v: took %v", seed, ats, d)
			}
			for _, at := range ats {
				_, err = w.WriteAt(b[at:at+8], at)
				require.NoError(t, err)
			}
		}
		w.Close()
		t.Logf("%s: %d files; caught: %v", filepath.Base(seed), n, odd)
	}
}

// A file that is cut short after it was opened, as "cp new.so old.so" does to a library in use, is a fault when it is read.
func TestFileCutShort(t *testing.T) {
	mgr := newManager(t)
	for i, seed := range seeds(t) {
		b, err := os.ReadFile(seed)
		require.NoError(t, err)
		path := filepath.Join(t.TempDir(), "x")
		require.NoError(t, os.WriteFile(path, b, 0o755))
		ref := refTo(path, "libc.so.6")
		_, err = ref.GetELF()
		require.NoError(t, err)
		require.NoError(t, os.Truncate(path, 0))
		_, err = mgr.AddOrIncRef(host.FileID(1000+i), ref)
		require.ErrorContains(t, err, "unreadable")
		ref.Close()
	}
}

// elfWith is an ELF file whose one section has the given name and starts at 0x200. size can be more than data has: a hole.
func elfWith(machine elf.Machine, name string, data []byte, size uint64) []byte {
	const off = 0x200
	names := "\x00" + name + "\x00.shstrtab\x00"
	h := elf.Header64{Type: uint16(elf.ET_DYN), Machine: uint16(machine), Version: 1, Phoff: 64, Shoff: 0xc0, Ehsize: 64, Phentsize: 56, Phnum: 1, Shentsize: 64, Shnum: 3, Shstrndx: 2}
	copy(h.Ident[:], []byte{0x7f, 'E', 'L', 'F', 2, 1, 1})
	return append(layOut(off, map[int]any{
		0:         h,
		64:        elf.Prog64{Type: uint32(elf.PT_LOAD), Flags: uint32(elf.PF_R | elf.PF_X), Filesz: off + size, Memsz: off + size, Align: 0x1000},
		0xc0 + 64: []elf.Section64{{Name: 1, Type: uint32(elf.SHT_PROGBITS), Flags: uint64(elf.SHF_ALLOC), Addr: off, Off: off, Size: size}, {Name: uint32(2 + len(name)), Type: uint32(elf.SHT_STRTAB), Off: 0x180, Size: uint64(len(names))}},
		0x180:     []byte(names),
	}), data...)
}

func layOut(size int, at map[int]any) []byte {
	b := make([]byte, size)
	for off, v := range at {
		if _, err := binary.Encode(b[off:], binary.LittleEndian, v); err != nil {
			panic(err)
		}
	}
	return b
}

// libcWith is a C library whose pthread_getspecific is code.
func libcWith(code []byte) []byte {
	const dyn, sym, str, hash, at = 0x100, 0x200, 0x300, 0x400, 0x500
	h := elf.Header64{Type: uint16(elf.ET_DYN), Machine: uint16(elf.EM_X86_64), Version: 1, Phoff: 64, Ehsize: 64, Phentsize: 56, Phnum: 2}
	copy(h.Ident[:], []byte{0x7f, 'E', 'L', 'F', 2, 1, 1})
	size := at + len(code)
	return layOut(size, map[int]any{
		0: h,
		64: []elf.Prog64{{Type: uint32(elf.PT_LOAD), Flags: uint32(elf.PF_R | elf.PF_X), Filesz: uint64(size), Memsz: uint64(size), Align: 0x1000},
			{Type: uint32(elf.PT_DYNAMIC), Flags: uint32(elf.PF_R), Off: dyn, Vaddr: dyn, Filesz: 5 * 16, Memsz: 5 * 16}},
		dyn:  []uint64{uint64(elf.DT_HASH), hash, uint64(elf.DT_SYMTAB), sym, uint64(elf.DT_STRTAB), str, uint64(elf.DT_SONAME), 21, 0, 0},
		sym:  []elf.Sym64{{}, {Name: 1, Info: byte(elf.STB_GLOBAL)<<4 | byte(elf.STT_FUNC), Shndx: 1, Value: at, Size: uint64(len(code))}},
		str:  []byte("\x00pthread_getspecific\x00libc.so.6\x00"),
		hash: []uint32{1, 2, 1, 0, 0},
		at:   code,
	})
}

// goTable is a Go 1.18 line table: funcs functions that all have the table tab, as their stack table (field 16) or their table
// of files (20). files are the names of the source files; cu bytes that say which file is meant are all zero.
func goTable(funcs, field int, tab []byte, files string, cu int) []byte {
	le := binary.LittleEndian
	tab = append([]byte{0}, tab...)
	tab = append(tab, make([]byte, 8-len(tab)%8)...)
	b := append(le.AppendUint32(nil, 0xfffffff0), 0, 0, 4, 8)
	for _, v := range []int{funcs, strings.Count(files, "\x00"), 0x1000, 72, 80, 80 + cu, 80 + cu + len(files), 80 + cu + len(files) + len(tab)} {
		b = le.AppendUint64(b, uint64(v))
	}
	b = append(append(append(b, make([]byte, 8+cu)...), files...), tab...)
	for range funcs + 1 {
		b = le.AppendUint32(le.AppendUint32(b, 0), uint32(8*(funcs+1)))
	}
	return append(b, append(append(make([]byte, field), 1), make([]byte, 56-field)...)...)
}

// leaves is an .eh_frame with n functions of 12 bytes: no instructions, and addresses of two bytes.
func leaves(n int) []byte {
	le := binary.LittleEndian
	b := append(le.AppendUint32(le.AppendUint32(nil, 16), 0), 1, 'z', 'R', 0, 1, 0x78, 16, 1, 2, 0, 0, 0)
	for i := range n {
		b = le.AppendUint32(le.AppendUint32(b, 8), uint32(len(b)+4))
		b = le.AppendUint16(le.AppendUint16(b, uint16(1+i%2*1000)), 100)
	}
	return b
}

// steps is an .eh_frame with n functions, each with the given number of instructions that move the stack by 16 bytes.
func steps(n, each int) []byte {
	le := binary.LittleEndian
	b := append(le.AppendUint32(le.AppendUint32(nil, 20), 0), 1, 'z', 'R', 0, 1, 0x78, 16, 1, 3, 0x0c, 7, 8, 0x90, 1, 0, 0)
	for i := range n {
		b = le.AppendUint32(le.AppendUint32(b, uint32(16+each*4)), uint32(len(b)+4))
		b = append(le.AppendUint32(le.AppendUint32(b, uint32(i+1)<<8), 256), 0)
		for j := range each {
			b = append(b, 0x41+byte(j), 0x0e, byte(16+16*j)) // advance, def_cfa_offset
		}
		b = append(b, make([]byte, each+3)...)
	}
	return b
}

// manyHeaders is a file with n program headers.
func manyHeaders(n int) []byte {
	b := elfWith(elf.EM_X86_64, "x", nil, 0)
	binary.LittleEndian.PutUint16(b[56:], uint16(n))
	return append(b, bytes.Repeat(b[64:64+56], n)...)
}

// unwindTable is an .eh_frame with n functions, each with a megabyte of instructions that starts with code.
func unwindTable(n int, code []byte) []byte {
	le := binary.LittleEndian
	b := append(le.AppendUint32(le.AppendUint32(nil, 12), 0), 1, 0, 1, 0x78, 16, 0, 0, 0)
	for i := range n {
		b = le.AppendUint32(le.AppendUint32(b, 1<<20), uint32(len(b)+4))
		b = append(le.AppendUint64(le.AppendUint64(b, uint64(i+1)<<12), 1<<12), code...)
		b = append(b, make([]byte, 1<<20-20-len(code))...)
	}
	return b
}

// tables takes the unwinding tables, all of the largest size, and gives them back.
type tables struct{ noMaps }

func (tables) UpdateExeIDToStackDeltas(host.FileID, []pmebpf.StackDeltaEBPF) (uint16, error) {
	return support.StackDeltaBucketLargest, nil
}
func (tables) DeleteExeIDToStackDeltas(host.FileID, uint16) error { return nil }
func (tables) DeleteStackDeltaPage(host.FileID, uint64) error     { return nil }

// The tables of all files together have a limit too, and a file that goes makes room.
func TestTablesTogether(t *testing.T) {
	mgr := newManager(t)
	state := mgr.state.WLock()
	defer mgr.state.WUnlock(&state)
	state.ebpf = tables{}
	file := &sdtypes.IntervalData{NumDeltas: 1, Blocks: []*sdtypes.BasicBlock{{Start: 1 << 12, End: 1 << 13, Deltas: make(sdtypes.StackDeltaArray, 1)}}}
	for i := range 2 {
		var ref mapRef
		var err error
		for id := range host.FileID(maxTables >> support.StackDeltaBucketLargest) {
			ref, err = state.loadDeltas(id, file)
			require.NoError(t, err)
		}
		_, err = state.loadDeltas(100, file)
		require.ErrorContains(t, err, "full", "round %d", i)
		for id := range host.FileID(maxTables >> support.StackDeltaBucketLargest) {
			require.NoError(t, state.unloadDeltas(id, &ref))
		}
	}
	require.Zero(t, state.tables)
}

// refuses does not give back the pages of the first file.
type refuses struct{ tables }

func (refuses) DeleteStackDeltaPage(id host.FileID, _ uint64) error {
	if id == 1 {
		return errors.New("no such key")
	}
	return nil
}

// A file that the kernel does not let go is counted as gone once, and the others go. Its tables, given back twice, would leave no
// room for any new file.
func TestUnloadFails(t *testing.T) {
	mgr := newManager(t)
	state := mgr.state.WLock()
	state.ebpf = refuses{}
	file := &sdtypes.IntervalData{NumDeltas: 1, Blocks: []*sdtypes.BasicBlock{{Start: 1 << 12, End: 1 << 13, Deltas: make(sdtypes.StackDeltaArray, 1)}}}
	for id := range host.FileID(3) {
		ref, err := state.loadDeltas(id, file)
		require.NoError(t, err)
		state.executables[id], state.unusedExecutables[id] = &entry{mapRef: ref}, time.Time{}
	}
	mgr.state.WUnlock(&state)
	require.ErrorContains(t, mgr.CleanupUnused(time.Minute), "no such key")
	require.NoError(t, mgr.CleanupUnused(time.Minute))
	state = mgr.state.WLock()
	defer mgr.state.WUnlock(&state)
	require.Empty(t, state.executables)
	require.Zero(t, state.tables)
}

// Files that say little and mean much: none takes long, or much memory.
func TestCraftedFiles(t *testing.T) {
	le, mgr := binary.LittleEndian, newManager(t)
	cie := le.AppendUint64(le.AppendUint64(le.AppendUint32(nil, 0xffffffff), 1<<30-12), 0) // one entry, as long as the hole
	expr := append(binary.AppendUvarint([]byte{0x0f}, 1<<20-64), bytes.Repeat([]byte{0x30}, 1<<20-64)...)
	lines := func(n int, line string) []byte { return append([]byte{2, 1}, strings.Repeat(line, n)...) }
	whole := func(machine elf.Machine, name string, data []byte) []byte {
		return elfWith(machine, name, data, uint64(len(data)))
	}
	files := []struct {
		name string
		data []byte
		err  string
	}{
		{"each instruction doubles a sum", libcWith(append(bytes.Repeat([]byte{0x48, 0x01, 0xc0}, 600), 0xc3)), ""},
		{"functions that share a table", whole(elf.EM_AARCH64, ".gopclntab", goTable(8192, 16, lines(1<<17, "\x1f\x01\x20\x01"), "\x00", 8)), "too many stack deltas"},
		{"the same, and its lines change nothing", whole(elf.EM_AARCH64, ".gopclntab", goTable(8192, 16, lines(1<<18, "\x80\x00\x01"), "\x00", 8)), "too many stack deltas"},
		{"a number of a megabyte", whole(elf.EM_AARCH64, ".gopclntab", goTable(1<<15, 16, append([]byte{2, 1}, bytes.Repeat([]byte{0x80}, 1<<20)...), "\x00", 8)), ""},
		{"a hole that names one file", whole(elf.EM_X86_64, ".gopclntab", goTable(1, 16, lines(1, "\x1f\x01"), "a.s\x00\x00\x00\x00\x00", 127<<20)), ""},
		{"many files of assembly", whole(elf.EM_X86_64, ".gopclntab", goTable(1, 16, lines(1, "\x1f\x01"), strings.Repeat("a.s\x00", 1<<17), 8)), "too many names"},
		{"an unwind table that is a hole", elfWith(elf.EM_X86_64, ".eh_frame", append(cie, 1, 0, 1, 0x78, 16), 1<<30), "CIE of"},
		{"expressions of a million parts", elfWith(elf.EM_X86_64, ".eh_frame", unwindTable(16, expr), 16<<20+16+16*4), ""},
		{"instructions that do nothing", elfWith(elf.EM_X86_64, ".eh_frame", unwindTable(300, nil), 300<<20+16+300*4), ""},
		{"functions without instructions", whole(elf.EM_X86_64, ".eh_frame", leaves(1<<22+1<<10)), "too many stack deltas"},
		{"more rules than a table takes", whole(elf.EM_X86_64, ".eh_frame", steps(1<<21, 4)), "too many stack deltas"},
		{"program headers", manyHeaders(65000), "65000 program headers"},
		{"a hole in memory (Linux only)", elfWith(elf.EM_X86_64, ".eh_frame", append(cie, 1, 0, 1, 0x78, 16), 1<<30), "CIE of"},
	}
	id := host.FileID(1 << 32)
	for _, x := range files {
		name, b, dir := x.name, x.data, t.TempDir()
		if strings.Contains(name, "memory") {
			var err error
			if dir, err = os.MkdirTemp("/dev/shm", "prioby"); err != nil {
				continue
			}
			defer os.RemoveAll(dir)
		}
		path := filepath.Join(dir, "x")
		f, err := os.Create(path)
		require.NoError(t, err)
		for at := 0; at < len(b); at += 4096 { // what is all zero stays a hole
			if page := b[at:min(at+4096, len(b))]; len(bytes.Trim(page, "\x00")) > 0 {
				_, err = f.WriteAt(page, int64(at))
				require.NoError(t, err)
			}
		}
		if strings.Contains(string(b[:0x200]), ".eh_frame") {
			require.NoError(t, f.Truncate(1<<30))
		}
		require.NoError(t, f.Close())
		var before, after runtime.MemStats
		runtime.ReadMemStats(&before)
		start, ref := time.Now(), refTo(path, "libc.so.6")
		id++
		_, err = mgr.AddOrIncRef(id, ref)
		ref.Close()
		runtime.ReadMemStats(&after)
		if strings.Contains(name, "memory") { // to read a hole there must not fill it
			f, err := pfelf.Open(path)
			require.NoError(t, err)
			_, err = f.CRC32()
			require.NoError(t, err)
			require.NoError(t, f.Close())
			fi, err := os.Stat(path)
			require.NoError(t, err)
			require.Less(t, int64(fi.Sys().(*syscall.Stat_t).Blocks)*512, int64(1<<20))
		}
		mb, took := (after.TotalAlloc-before.TotalAlloc)>>20, time.Since(start)
		t.Logf("%s: %d bytes written, %d MiB, %v: %v", name, len(b), mb, took.Round(time.Millisecond), err)
		if x.err != "" {
			require.ErrorContains(t, err, x.err, name)
		}
		if mb > 2048 || took > time.Minute { // allocated in all: at most a third of it is in use at a time. The slowest takes 4 s, emulated 20 s
			t.Errorf("%s: %d MiB, %v", name, mb, took)
		}
	}
}
