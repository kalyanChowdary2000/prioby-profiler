package elfunwindinfo // Prioby's own test, not of upstream.

import (
	"debug/elf"
	"testing"

	"github.com/stretchr/testify/assert"

	"go.opentelemetry.io/ebpf-profiler/libpf/pfelf"
	sdtypes "go.opentelemetry.io/ebpf-profiler/nativeunwind/stackdeltatypes"
	"go.opentelemetry.io/ebpf-profiler/support"
)

func TestAddPLT(t *testing.T) {
	stubs := func(machine elf.Machine, tables ...sdtypes.BasicBlock) []*sdtypes.BasicBlock {
		section := func(name string, at, size uint64) pfelf.Section {
			return pfelf.Section{SectionHeader: elf.SectionHeader{Name: name, Addr: at, Size: size}}
		}
		ee := elfExtractor{intervals: &sdtypes.IntervalData{}, file: &pfelf.File{Machine: machine, Sections: []pfelf.Section{
			section(".plt", 0x1000, 0x200), section(".plt.got", 0x1200, 0), section(".plt.sec", ^uint64(0)-8, 0x100), section(".text", 0x2000, 0x100)}}}
		for _, bb := range tables {
			bb.Deltas.Add(0, sdtypes.UnwindInfoFramePointer)
			ee.intervals.Add(bb)
		}
		ee.addPLT()
		return ee.intervals.Blocks
	}
	text := sdtypes.BasicBlock{Start: 0x2000, End: 0x2100}

	got := stubs(elf.EM_AARCH64, text)
	if assert.Len(t, got, 2) {
		assert.Equal(t, sdtypes.BasicBlock{Start: 0x1000, End: 0x1200, Deltas: sdtypes.StackDeltaArray{{Info: sdtypes.UnwindInfoLR}}}, *got[0], "sorted in before the code")
	}
	got = stubs(elf.EM_X86_64)
	if assert.Len(t, got, 1) {
		assert.Equal(t, int32(support.UnwindCommandPLT), got[0].Deltas[0].Info.Param)
	}
	assert.Len(t, stubs(elf.EM_X86_64, sdtypes.BasicBlock{Start: 0x1000, End: 0x1200}, text), 2, "the file's own table for them is better")
}
