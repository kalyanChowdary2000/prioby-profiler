package elfunwindinfo // Prioby's own tests of what it changed in this package.

import (
	"bytes"
	"debug/elf"
	"encoding/binary"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"go.opentelemetry.io/ebpf-profiler/libpf/pfelf"
	sdtypes "go.opentelemetry.io/ebpf-profiler/nativeunwind/stackdeltatypes"
)

// A function without instructions, as a leaf is in .debug_frame, has the rules of its CIE.
func TestFDEWithoutInstructions(t *testing.T) {
	le := binary.LittleEndian
	b, err := binary.Append(nil, le, elf.Header64{Ident: [16]byte{0x7f, 'E', 'L', 'F', 2, 1, 1}, Type: uint16(elf.ET_DYN), Machine: uint16(elf.EM_X86_64), Version: 1, Phoff: 64, Ehsize: 64, Phentsize: 56, Phnum: 1})
	require.NoError(t, err)
	b, err = binary.Append(b, le, elf.Prog64{Type: uint32(elf.PT_LOAD)})
	require.NoError(t, err)
	at := len(b)
	b = le.AppendUint32(le.AppendUint32(b, 16), 0xffffffff)
	b = append(b, 1, 0, 1, 0x78, 16, 0x0c, 7, 8, 0x90, 1, 0, 0) // DW_CFA_def_cfa: rsp+8, DW_CFA_offset: rip at cfa-8
	b = le.AppendUint64(le.AppendUint64(le.AppendUint32(le.AppendUint32(b, 20), 0), 0x1000), 0x20)
	ef, err := pfelf.NewFile(bytes.NewReader(b), 0, false)
	require.NoError(t, err)
	ee := elfExtractor{file: ef, intervals: &sdtypes.IntervalData{}, hooks: &extractionFilter{}}
	require.NoError(t, ee.walkFDEs(ef, elfRegion{offset: int64(at), length: int64(len(b) - at)}, true))
	require.Len(t, ee.intervals.Blocks, 1)
	assert.Equal(t, sdtypes.BasicBlock{Start: 0x1000, End: 0x1020, Deltas: sdtypes.StackDeltaArray{{Info: deltaRSP(8, 0)}}}, *ee.intervals.Blocks[0])
}

// A Go file can say that everything is inlined in itself, by a table of a megabyte, and have a name as long as the file.
func TestLookupLimits(t *testing.T) {
	const size = 1 << 20
	le, names := binary.LittleEndian, "\x00main.f2\x00main.f\x00"+strings.Repeat("a", 2*maxNameBytes)
	u32s := func(vs ...uint32) (b []byte) {
		for _, v := range vs {
			b = le.AppendUint32(b, v)
		}
		return b
	}
	// two functions: where each starts and is described, then their descriptions
	tab := u32s(0, 24, size, 24+72, 2*size, 0)
	for i, name := range []uint32{1, 9} {
		tab = append(tab, u32s(uint32(i*size), name, 0, 0, 0, 1, 1, 3, 0, 0, 4<<24, 0, 0, 1, 0, 0, 0, 0)...) // pcfile, pcln and the inline index are the table at 1
	}
	call := u32s(0, 17, size-2, 1) // what is inlined at the last address is inlined there again
	g := &Gopclntab{version: go1_20, quantum: 1, ptrSize: 8, funSize: 36, funcMapSize: 8, numFuncs: 2, functab: tab, funcnametab: []byte(names), cutab: make([]byte, 64), filetab: make([]byte, 8),
		pctab: append(append([]byte{0, 2, 2}, bytes.Repeat([]byte{2, 2, 1, 2}, size/4)...), 0), funcdata: func() []byte { return append(call, call...) }}
	var got []string
	g.Frames(size-1, func(_ string, _ uint, fn string) { got = append(got, fn) })
	require.NotEmpty(t, got)
	assert.Less(t, len(got), 5, "the table was read again and again")
	assert.Len(t, got[0], maxNameBytes)
	assert.Equal(t, "main.f2", got[len(got)-1])
	sym, err := g.LookupSymbol("main.f")
	require.NoError(t, err)
	assert.EqualValues(t, size, sym.Address)
}
