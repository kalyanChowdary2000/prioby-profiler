package hotspot // Prioby's own file

import (
	"cmp"
	"slices"

	"go.opentelemetry.io/ebpf-profiler/libpf"
)

// ProfilerPages returns the pages that the unwinder in the kernel needs and that the JVM itself may not read for a long time: the
// names of its kinds of compiled code, the maps from an address to its piece of code, and the pieces' headers, in this order. The
// kernel can put such a page out of a probe's reach until the process reads it again. Headers can be more than what is read.
func (d *hotspotInstance) ProfilerPages() []libpf.Address {
	const page, most = 4096, 32768 // most: what the program in the kernel reads (touch.bpf.c), about 128 MB of compiled code
	vmd := d.d.Get()
	if vmd == nil || vmd.err != nil {
		return nil
	}
	heap, err := d.gatherHeapInfo(vmd)
	if err != nil || heap == nil {
		return nil
	}
	var maps, headers []libpf.Address
	names := libpf.Set[libpf.Address]{}
	pieces := 0
	segments := make([]byte, page)
	// The smallest heap comes first: it has the interpreter and the stubs, which are at the bottom of every stack.
	heaps := slices.SortedFunc(slices.Values(heap.ranges), func(a, b heapRange) int {
		return cmp.Compare(a.segmapEnd-a.segmapStart, b.segmapEnd-b.segmapStart)
	})
	for _, r := range heaps {
		for at := r.segmapStart; at < r.segmapEnd && pieces < 1<<20 && len(maps) < most/4; at += page { // 4 GB of code
			n, _ := d.rm.ReadAt(segments, int64(at))
			if n == 0 {
				break // the rest is reserved, not in use
			}
			maps = append(maps, at)
			for i, tag := range segments[:n] {
				if tag != 0 {
					continue
				}
				// A piece of code starts here.
				if pieces++; len(names)+len(headers) >= most {
					continue
				}
				blob := r.codeStart + (at-r.segmapStart+libpf.Address(i))<<heap.segmentShift + libpf.Address(vmd.vmStructs.HeapBlock.Sizeof)
				for _, h := range [...]libpf.Address{blob, blob + 511} { // the unwinder reads 512 bytes
					if h &^= page - 1; len(headers) == 0 || headers[len(headers)-1] != h {
						headers = append(headers, h)
					}
				}
				name := d.rm.Ptr(blob + libpf.Address(vmd.vmStructs.CodeBlob.Name))
				names[name&^(page-1)], names[(name+3)&^(page-1)] = libpf.Void{}, libpf.Void{} // the unwinder reads four letters
			}
		}
	}
	return append(append(names.ToSlice(), maps...), headers...)
}
