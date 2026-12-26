package pfelf // Prioby's own tests: what it changed in this package, so that the next import of upstream keeps it.

import (
	"bytes"
	"debug/elf"
	"encoding/binary"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

// withProgs opens a file of 4 kB with these program headers. The tables that a test needs are at 1024.
func withProgs(t *testing.T, tables []uint32, progs ...elf.Prog64) *File {
	var b bytes.Buffer
	hdr := elf.Header64{Type: uint16(elf.ET_DYN), Version: 1, Phoff: 64, Ehsize: 64, Phentsize: 56, Phnum: uint16(len(progs)), Shentsize: 64}
	copy(hdr.Ident[:], []byte{0x7f, 'E', 'L', 'F', byte(elf.ELFCLASS64), byte(elf.ELFDATA2LSB), 1})
	require.NoError(t, binary.Write(&b, binary.LittleEndian, hdr))
	require.NoError(t, binary.Write(&b, binary.LittleEndian, progs))
	b.Write(make([]byte, 1024-b.Len()))
	require.NoError(t, binary.Write(&b, binary.LittleEndian, tables))
	b.Write(make([]byte, 4096-b.Len()))
	path := filepath.Join(t.TempDir(), "x")
	require.NoError(t, os.WriteFile(path, b.Bytes(), 0o755))
	f, err := Open(path)
	require.NoError(t, err)
	t.Cleanup(func() { f.Close() })
	return f
}

// The offsets and sizes in a file can be anything: they are an error or nothing to read, and no crash.
func TestOffsetsAndSizesCanBeAnything(t *testing.T) {
	odd := []uint64{0, 1, 4095, 4096, 1 << 32, 1<<63 - 1, 1 << 63, 1<<63 + 1, ^uint64(0) - 1, ^uint64(0)}
	buf := make([]byte, 64)
	for _, off := range odd {
		for _, size := range odd {
			for _, kind := range []elf.ProgType{elf.PT_LOAD, elf.PT_DYNAMIC, elf.PT_NOTE} {
				p := elf.Prog64{Type: uint32(kind), Flags: uint32(elf.PF_R), Off: off, Vaddr: off, Filesz: size, Memsz: size}
				f := withProgs(t, nil, p)
				for _, at := range odd {
					_, _ = f.ReadAt(buf, int64(at))
					_, _ = f.Progs[0].ReadAt(buf, int64(at))
					_, _ = f.VirtualMemory(int64(at), int(size), 1<<20)
				}
				_, _ = f.Progs[0].Data(1 << 20)
				_, _ = f.GetBuildID()
			}
		}
	}
}

// A chain of the symbol hash table that leads back to itself ends.
func TestHashChainEnds(t *testing.T) {
	f := withProgs(t, []uint32{1, 3, 1, 0, 2, 1}, elf.Prog64{Type: uint32(elf.PT_LOAD), Flags: uint32(elf.PF_R), Filesz: 4096, Memsz: 4096})
	f.sysvHash.addr, f.symbolsAddr, f.stringsAddr = 1024, 2048, 3072
	done := make(chan error, 1)
	go func() {
		_, err := f.LookupSymbol("main")
		done <- err
	}()
	select {
	case err := <-done:
		require.Error(t, err)
	case <-time.After(10 * time.Second):
		t.Fatal("still searching")
	}
}
