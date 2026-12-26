package hotspot // Prioby's own file

import (
	"bytes"
	"encoding/binary"
	"io"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"go.opentelemetry.io/ebpf-profiler/libpf"
	"go.opentelemetry.io/ebpf-profiler/remotememory"
)

// oneHeap is a JVM with one heap of compiled code at 0x10000, whose map lies from segments to end.
func oneHeap(t *testing.T, mem []byte, segments, end uint64) *hotspotInstance {
	const heap, code = 0x100, 0x10000
	id := hotspotData{}
	_, err := id.GetOrInit(func() (vmd hotspotVMData, _ error) {
		s := &vmd.vmStructs
		s.CodeCache.Heap = 8
		s.CodeHeap.Sizeof, s.CodeHeap.Log2SegmentSize, s.CodeHeap.Memory, s.CodeHeap.Segmap = 40, 0, 8, 24
		s.VirtualSpace.LowBoundary, s.VirtualSpace.HighBoundary = 0, 8
		s.HeapBlock.Sizeof, s.CodeBlob.Name = 16, 8
		return vmd, nil
	})
	require.NoError(t, err)
	for i, v := range []uint64{7, code, code + 0x8000, segments, end} {
		binary.LittleEndian.PutUint64(mem[heap+8*i:], v)
	}
	binary.LittleEndian.PutUint64(mem[8:], heap)
	instance, err := id.Attach(nil, 0, 0, remotememory.RemoteMemory{ReaderAt: bytes.NewReader(mem)})
	require.NoError(t, err)
	return instance.(*hotspotInstance)
}

// Four pieces of code, one of them at the end of a page; the map of 8 KiB is half in use.
func TestProfilerPages(t *testing.T) {
	const code, segments = 0x10000, 0x20000
	mem := make([]byte, segments+0x1000)
	put := func(at, v uint64) { binary.LittleEndian.PutUint64(mem[at:], v) }
	for i := range mem[segments:] {
		mem[segments+i] = 0xff
	}
	copy(mem[segments:], []byte{0, 1, 2, 0xff, 0, 1})
	mem[segments+0x1e], mem[segments+0x40] = 0, 0
	put(code+16+8, 0x2ffe) // a name across two pages
	for _, at := range []uint64{4, 0x1e, 0x40} {
		put(code+at*128+16+8, 0x5010)
	}
	pages := oneHeap(t, mem, segments, segments+0x2000).ProfilerPages()
	require.Len(t, pages, 7)
	assert.ElementsMatch(t, []libpf.Address{0x2000, 0x3000, 0x5000}, pages[:3])
	assert.Equal(t, []libpf.Address{segments, code, code + 0x1000, code + 0x2000}, pages[3:])
}

// What is too much is left out at the end: the smallest heap, which has the interpreter, comes first.
func TestProfilerPagesSmallestHeapFirst(t *testing.T) {
	const segments = 0x20000
	mem := bytes.Repeat([]byte{0xff}, segments+0x3000) // no piece of code
	d := oneHeap(t, mem, segments, segments+0x2000)
	s := &d.d.Get().vmStructs
	s.CodeCache.Heap, s.CodeCache.Heaps, s.GenericGrowableArray.Len, s.GrowableArrayInt.Data, s.GrowableArrayInt.Sizeof = 0, 0x40, 0, 8, 16
	for at, v := range map[int]uint64{0x40: 0x50, 0x50: 2, 0x58: 0x60, 0x60: 0x100, 0x68: 0x140, 0x140: 7, 0x148: 0x18000, 0x150: 0x19000, 0x158: segments + 0x2000, 0x160: segments + 0x3000} {
		binary.LittleEndian.PutUint64(mem[at:], v)
	}
	assert.Equal(t, []libpf.Address{segments + 0x2000, segments, segments + 0x1000}, d.ProfilerPages())
}

// Every map is read, whose pages all stacks need, also when there are more headers than the program in the kernel reads.
func TestProfilerPagesAllMaps(t *testing.T) {
	const segments, maps = 0x20000, 300
	mem := bytes.Repeat([]byte{0xff}, segments+maps*0x1000)
	for i := segments; i < len(mem); i += 32 {
		mem[i] = 0 // a piece of code on each of 38,400 pages
	}
	pages := oneHeap(t, mem, segments, uint64(len(mem))).ProfilerPages()
	require.Greater(t, len(pages), 32768)
	for i := range maps {
		require.Contains(t, pages[:1000], libpf.Address(segments+i*0x1000))
	}
}

// zeros is memory that costs its owner nothing and never ends.
type zeros struct{ io.ReaderAt }

func (z zeros) ReadAt(p []byte, at int64) (int, error) {
	clear(p)
	_, _ = z.ReaderAt.ReadAt(p, at)
	return len(p), nil
}

// A process can say anything about its map.
func TestProfilerPagesEnd(t *testing.T) {
	d := oneHeap(t, make([]byte, 0x200), 0x20000, 1<<40)
	d.rm.ReaderAt = zeros{d.rm.ReaderAt}
	assert.Less(t, len(d.ProfilerPages()), 50_000)
}
