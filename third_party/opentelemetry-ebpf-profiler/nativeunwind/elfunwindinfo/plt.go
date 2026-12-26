package elfunwindinfo // Prioby's own file, not of upstream.

import (
	"debug/elf"

	sdtypes "go.opentelemetry.io/ebpf-profiler/nativeunwind/stackdeltatypes"
	"go.opentelemetry.io/ebpf-profiler/support"
)

// addPLT adds the linker's stubs, which each call to a public function of a library goes through. On arm64 they have no
// unwind table, on x86-64 not from every linker: a stack ended in them, for a Ruby app with 5 to 9% of its CPU.
func (ee *elfExtractor) addPLT() {
	info := sdtypes.UnwindInfoLR
	if ee.file.Machine == elf.EM_X86_64 {
		info = sdtypes.UnwindInfo{Flags: support.UnwindFlagCommand, Param: support.UnwindCommandPLT}
	}
	for _, name := range []string{".plt", ".plt.got", ".plt.sec"} {
		s := ee.file.Section(name)
		if s == nil || s.Size == 0 || s.Size > 1<<24 || s.Addr+s.Size < s.Addr {
			continue
		}
		bb := sdtypes.BasicBlock{Start: s.Addr, End: s.Addr + s.Size}
		bb.Deltas.Add(0, info)
		if !overlaps(ee.intervals.Blocks, bb) {
			ee.intervals.Add(bb)
			ee.intervals.Sort()
		}
	}
}
