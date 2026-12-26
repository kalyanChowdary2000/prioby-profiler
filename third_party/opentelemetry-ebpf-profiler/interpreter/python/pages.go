package python // Prioby's own file

import "go.opentelemetry.io/ebpf-profiler/libpf"

// ProfilerPages returns the page that has the key under which each thread keeps its state (up to Python 3.14). Python itself reads
// it, and ThreadSlot's, only when a thread starts, so the kernel can put them out of a probe's reach.
func (p *pythonInstance) ProfilerPages() []libpf.Address {
	if p.d.autoTLSKey == 0 {
		return nil
	}
	return []libpf.Address{libpf.Address(p.d.autoTLSKey) + p.bias}
}

// ThreadSlot returns where a thread has its state when the C library is musl: in slot key of those to which a pointer leads that
// lies at offset from the thread's own pointer; 0: elsewhere. The main thread's slots are on a page of musl's.
func (p *pythonInstance) ThreadSlot() (offset int32, key uint32) {
	if p.d.autoTLSKey == 0 || p.libcInfo.TSDInfo.Indirect == 0 {
		return 0, 0
	}
	return int32(p.libcInfo.TSDInfo.Offset), p.rm.Uint32(libpf.Address(p.d.autoTLSKey) + p.bias)
}
