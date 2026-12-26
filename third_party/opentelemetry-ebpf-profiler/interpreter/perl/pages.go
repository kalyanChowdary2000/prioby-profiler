package perl // Prioby's own file

import "go.opentelemetry.io/ebpf-profiler/libpf"

// ProfilerPages returns the page that has the key under which each thread keeps its interpreter. The kernel can put it, and
// ThreadSlot's, out of a probe's reach until the process reads it again.
func (i *perlInstance) ProfilerPages() []libpf.Address {
	return []libpf.Address{libpf.Address(i.d.stateAddr) + i.bias}
}

// ThreadSlot is as in ../python/pages.go.
func (i *perlInstance) ThreadSlot() (offset int32, key uint32) {
	if !i.d.stateInTSD || i.tsdInfo.Indirect == 0 {
		return 0, 0
	}
	return int32(i.tsdInfo.Offset), i.rm.Uint32(libpf.Address(i.d.stateAddr) + i.bias)
}
