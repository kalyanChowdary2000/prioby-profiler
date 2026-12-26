// Copyright The OpenTelemetry Authors
// SPDX-License-Identifier: Apache-2.0

package nodev8 // import "go.opentelemetry.io/ebpf-profiler/interpreter/nodev8"

import (
	"bytes"
	"encoding/binary"
	"slices"
	"strings"
	"testing"
	"time"
	"unicode/utf16"

	"github.com/elastic/go-freelru"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"go.opentelemetry.io/ebpf-profiler/libpf"
	sdtypes "go.opentelemetry.io/ebpf-profiler/nativeunwind/stackdeltatypes"
	"go.opentelemetry.io/ebpf-profiler/remotememory"
	"go.opentelemetry.io/ebpf-profiler/util"
)

func TestRegexs(t *testing.T) {
	shouldMatch := []string{
		"node",
		"node8",
		"./node",
		"/foo/bar/node",
		"./foo/bar/node",
		"nsolid",
		"nsolid8",
		"./nsolid",
		"/foo/bar/nsolid",
		"./foo/bar/nsolid",
		"./libnode.so",
		"/lib/libnode.so.12",
	}
	for _, s := range shouldMatch {
		assert.True(t, v8Regex.MatchString(s), "regex %s should match %s",
			v8Regex.String(), s)
	}

	shouldNotMatch := []string{
		"node-foo",
		"./nsolid-bar",
		"/lib/libnodetest.so",
		"/lib/libnode.so.1.2.3.4.5",
		"node-nsolid",
	}
	for _, s := range shouldNotMatch {
		assert.False(t, v8Regex.MatchString(s), "regex %s should not match %s",
			v8Regex.String(), s)
	}
}

func newTestV8Instance() *v8Instance {
	d := &v8Data{}
	vms := &d.vmStructs
	vms.Fixed.StringRepresentationMask = 0x0f
	vms.Fixed.StringEncodingMask = 0xf0
	vms.Fixed.SeqStringTag = 0x00
	vms.Fixed.ConsStringTag = 0x01
	vms.Fixed.ThinStringTag = 0x05
	vms.Fixed.OneByteStringTag = 0x20
	vms.Fixed.FirstNonstringType = 0xf0
	vms.String.Length = 4
	vms.SeqOneByteString.Chars = 8
	vms.ConsString.First = 8
	vms.ConsString.Second = 16
	vms.ThinString.Actual = 24
	vms.HeapObject.Map = 0
	vms.Map.InstanceType = 4
	vms.FixedArrayBase.Length = 8

	addrToType, err := freelru.New[libpf.Address, uint16](64, libpf.Address.Hash32)
	if err != nil {
		panic(err)
	}
	return &v8Instance{d: d, addrToType: addrToType}
}

func putUint64(buf []byte, off int, v uint64) {
	binary.LittleEndian.PutUint64(buf[off:off+8], v)
}

func putUint16(buf []byte, off int, v uint16) {
	binary.LittleEndian.PutUint16(buf[off:off+2], v)
}

func TestExtractStringLengthLimit(t *testing.T) {
	i := newTestV8Instance()
	buf := make([]byte, 4096)
	// Advertise a ~4 GiB sequence string; extraction must fail without reading
	// or invoking the callback even once.
	binary.LittleEndian.PutUint32(buf[4:], 0xFFFFFFFF)
	i.rm = remotememory.RemoteMemory{ReaderAt: bytes.NewReader(buf)}

	tag := uint16(i.d.vmStructs.Fixed.SeqStringTag | i.d.vmStructs.Fixed.OneByteStringTag)
	calls := 0
	_, err := i.extractString(0, tag, func(string) error { calls++; return nil },
		maxMemoizedStringBytes, maxStringDepth)
	require.Error(t, err)
	require.Zero(t, calls)
}

func TestExtractStringValid(t *testing.T) {
	i := newTestV8Instance()
	buf := make([]byte, 4096)
	binary.LittleEndian.PutUint32(buf[4:], 6)
	copy(buf[8:], "abcdef")
	i.rm = remotememory.RemoteMemory{ReaderAt: bytes.NewReader(buf)}

	tag := uint16(i.d.vmStructs.Fixed.SeqStringTag | i.d.vmStructs.Fixed.OneByteStringTag)
	got := ""
	_, err := i.extractString(0, tag, func(s string) error { got += s; return nil },
		maxMemoizedStringBytes, maxStringDepth)
	require.NoError(t, err)
	assert.Equal(t, "abcdef", got)
}

// Text of every encoding, and the lines of a source that has characters outside ASCII: V8 counts positions in UTF-16.
func TestExtractStringEncodings(t *testing.T) {
	i := newTestV8Instance()
	fixed := &i.d.vmStructs.Fixed
	fixed.StringEncodingMask, fixed.StringRepresentationMask = 0x20, 0x07
	const twoByte = 0x40 // any type but 0, which stands for "not known"
	i.d.vmStructs.SeqTwoByteString.Chars = 8
	read := func(tag uint16, size int, data []byte) (got string) {
		buf := make([]byte, 0x2000+len(data))
		binary.LittleEndian.PutUint32(buf[4:], uint32(size))
		if tag&7 == externalStringTag {
			putUint64(buf, 16, 0x2000)
			copy(buf[0x2000:], data)
		} else {
			copy(buf[8:], data)
		}
		i.rm = remotememory.RemoteMemory{ReaderAt: bytes.NewReader(buf)}
		_, err := i.extractString(0, tag, func(s string) error { got += s; return nil }, maxSourceStringBytes, maxStringDepth)
		require.NoError(t, err)
		return got
	}
	utf16le := func(s string) (b []byte) {
		for _, c := range utf16.Encode([]rune(s)) {
			b = binary.LittleEndian.AppendUint16(b, c)
		}
		return b
	}
	long := strings.Repeat("a line — with a dash 😀\r\n", 2000) // more than one read of 16 Ki characters
	assert.Equal(t, "caf\u00e9", read(0x20, 4, []byte("caf\xe9")))
	assert.Equal(t, "計算", read(twoByte, 2, utf16le("計算")))
	assert.Equal(t, "plain", read(0x20|externalStringTag, 5, []byte("plain")))
	assert.Equal(t, long, read(twoByte|externalStringTag, len(utf16le(long))/2, utf16le(long)))
}

// text.slice(12) refers to the text, or to the copy that has replaced it.
func TestExtractStringSlice(t *testing.T) {
	i := newTestV8Instance()
	fixed, buf := &i.d.vmStructs.Fixed, make([]byte, 0x2000)
	const slice, thin, one = 0x100, 0x200, 0x300
	putUint16(buf, slice+4, slicedStringTag|fixed.OneByteStringTag)
	putUint16(buf, thin+4, fixed.ThinStringTag|fixed.OneByteStringTag)
	i.d.vmStructs.String.Length, i.d.vmStructs.SeqOneByteString.Chars, i.d.vmStructs.ThinString.Actual = 12, 16, 16
	object := func(at int, mapAt, length, first, second uint64) uint64 {
		putUint64(buf, at, mapAt|uint64(HeapObjectTag))
		binary.LittleEndian.PutUint32(buf[at+12:], uint32(length))
		putUint64(buf, at+16, first)
		putUint64(buf, at+24, second)
		return uint64(at) | uint64(HeapObjectTag)
	}
	putUint16(buf, one+4, fixed.OneByteStringTag)
	text := object(0x400, one, 24, 0, 0)
	copy(buf[0x410:], "file:///srv/checkout.js;")
	copied := object(0x500, thin, 24, text, 0)
	for _, parent := range []uint64{text, copied} {
		part := object(0x600, slice, 16, parent, 7<<SmiValueShift)
		i.rm = remotememory.RemoteMemory{ReaderAt: bytes.NewReader(buf)}
		got := ""
		_, err := i.extractString(libpf.Address(part), 0, func(s string) error { got += s; return nil }, 100, maxStringDepth)
		require.NoError(t, err)
		assert.Equal(t, "/srv/checkout.js", got)
	}
}

// Two halves that are the same empty text, 15 levels deep: the limit ends it, though not one character is read.
func TestExtractStringEmptyHalves(t *testing.T) {
	i := newTestV8Instance()
	const M, E = 0x100, 0x200 // the maps of a joined and of a plain string
	buf := make([]byte, 0x2000)
	putUint16(buf, M+4, i.d.vmStructs.Fixed.ConsStringTag)
	putUint16(buf, E+4, i.d.vmStructs.Fixed.OneByteStringTag)
	putUint64(buf, 0x1000, E|uint64(HeapObjectTag))
	at := uint64(0x1000)
	for range 14 {
		putUint64(buf, int(at)+0x40, M|uint64(HeapObjectTag))
		putUint64(buf, int(at)+0x48, at|uint64(HeapObjectTag))
		putUint64(buf, int(at)+0x50, at|uint64(HeapObjectTag))
		at += 0x40
	}
	reads := &countingReader{r: bytes.NewReader(buf)}
	i.rm = remotememory.RemoteMemory{ReaderAt: reads}
	_, err := i.extractString(libpf.Address(at|uint64(HeapObjectTag)), 0, func(string) error { return nil },
		maxMemoizedStringBytes, maxStringDepth)
	require.Error(t, err)
	assert.Less(t, reads.n, 10*maxMemoizedStringBytes)
}

type countingReader struct {
	r *bytes.Reader
	n int
}

func (c *countingReader) ReadAt(p []byte, off int64) (int, error) {
	c.n++
	return c.r.ReadAt(p, off)
}

func TestExtractStringConsCycle(t *testing.T) {
	i := newTestV8Instance()
	const (
		A libpf.Address = 0x1000
		M libpf.Address = 0x2000
	)
	buf := make([]byte, 0x3000)
	putUint64(buf, int(A)+int(i.d.vmStructs.HeapObject.Map), uint64(M|HeapObjectTag))
	putUint16(buf, int(M)+int(i.d.vmStructs.Map.InstanceType),
		uint16(i.d.vmStructs.Fixed.ConsStringTag))
	putUint64(buf, int(A)+int(i.d.vmStructs.ConsString.First), uint64(A|HeapObjectTag))
	putUint64(buf, int(A)+int(i.d.vmStructs.ConsString.Second), uint64(A|HeapObjectTag))
	i.rm = remotememory.RemoteMemory{ReaderAt: bytes.NewReader(buf)}

	// A self-referencing ConsString must be stopped by the depth bound instead
	// of exhausting the stack.
	_, err := i.extractString(A|HeapObjectTag, 0, func(string) error { return nil },
		maxSourceStringBytes, maxStringDepth)
	require.Error(t, err)
}

func TestReadFixedTableSizeLimit(t *testing.T) {
	i := newTestV8Instance()
	buf := make([]byte, 256)
	// A huge SMI length whose product with itemSize would wrap a uint32.
	numItems := uint64(1) << 30
	binary.LittleEndian.PutUint64(buf[8:], numItems<<32)
	i.rm = remotememory.RemoteMemory{ReaderAt: bytes.NewReader(buf)}

	_, err := i.readFixedTable(0, 8, 0)
	require.Error(t, err)
}

func TestSoleLargeGap(t *testing.T) {
	blocks := func(at ...uint64) (bb []*sdtypes.BasicBlock) { // start, end, start, end ...
		for i := 0; i < len(at); i += 2 {
			bb = append(bb, &sdtypes.BasicBlock{Start: at[i], End: at[i+1]})
		}
		return bb
	}
	// Alpine's nodejs 24: the snapshot code lies between two functions, 8 KiB is the next largest gap
	assert.Equal(t, util.Range{Start: 0x1dbfd61, End: 0x2000000},
		soleLargeGap(blocks(0x14a000, 0x14a030, 0x14c000, 0x1dbfd61, 0x2000000, 0x2000100)))
	// none, two (which one?), and blocks that overlap
	assert.Zero(t, soleLargeGap(nil))
	assert.Zero(t, soleLargeGap(blocks(0x1000, 0x2000, 0x3000, 0x4000)))
	assert.Zero(t, soleLargeGap(blocks(0x1000, 0x2000, 0x200000, 0x300000, 0x500000, 0x600000)))
	assert.Zero(t, soleLargeGap(blocks(0x1000, 0x900000, 0x2000, 0x3000)))
}

// A function's ScopeInfo can be the last object before memory that is not mapped: its name must be found there too.
func TestScopeInfoAtTheEndOfMemory(t *testing.T) {
	i := newTestV8Instance()
	vms := &i.d.vmStructs
	vms.ScopeInfo.HeapObject, vms.ScopeInfoIndex.FirstVars, vms.ScopeInfoIndex.NContextLocals = true, 3, 2
	vms.String.Length, vms.SeqOneByteString.Chars = 8, 12
	var err error
	i.addrToString, err = freelru.New[libpf.Address, libpf.String](8, libpf.Address.Hash32)
	require.NoError(t, err)

	const name, stringMap = 0x1000, 0x2000
	mem := make([]byte, 0x3000)
	putUint64(mem, name, stringMap|HeapObjectTag)
	binary.LittleEndian.PutUint32(mem[name+8:], uint32(len("fetchPrice")))
	copy(mem[name+12:], "fetchPrice")
	putUint16(mem, stringMap+int(vms.Map.InstanceType), uint16(vms.Fixed.SeqStringTag|vms.Fixed.OneByteStringTag))
	// The map, the flags, no parameters, no context locals, the name, its slot, and the start and end positions
	record := []uint64{stringMap | HeapObjectTag, 1 << 32, 0, 0, name | HeapObjectTag, name | HeapObjectTag, 159 << 32, 225 << 32}
	at := len(mem) - 8*len(record)
	for k, v := range record {
		putUint64(mem, at+8*k, v)
	}
	i.rm = remotememory.RemoteMemory{ReaderAt: bytes.NewReader(mem)}

	got, start, end := i.analyzeScopeInfo(libpf.Address(at))
	assert.Equal(t, "fetchPrice", got.String())
	assert.Equal(t, []int{159, 225}, []int{start, end})
}

// Where V8 13 keeps a function's name: behind the names and infos of all variables that closures use, or behind the table of their
// names. A function without one, and a module, have none: the strings after that belong to something else.
func TestScopeInfoName(t *testing.T) {
	i := newTestV8Instance()
	i.d.version = v8Ver(13, 6, 233)
	vms := &i.d.vmStructs
	vms.ScopeInfo.HeapObject, vms.ScopeInfoIndex.FirstVars, vms.ScopeInfoIndex.NContextLocals = true, 5, 2
	vms.String.Length, vms.SeqOneByteString.Chars, vms.Map.InstanceType = 8, 12, 8
	vms.Type.Map, vms.Type.ScopeInfo, vms.Type.FixedArray = 0xff, 0xfe, 0xfd
	var err error
	i.addrToString, err = freelru.New[libpf.Address, libpf.String](8, libpf.Address.Hash32)
	require.NoError(t, err)

	mem := make([]byte, 0x9000)
	instanceTypes := []uint16{vms.Fixed.SeqStringTag | vms.Fixed.OneByteStringTag, vms.Type.Map, vms.Type.ScopeInfo, vms.Type.FixedArray, 0xfc}
	object := func(at, kind int) uint64 { // of the kind that instanceTypes[kind] says: its map is at 0x100*kind
		putUint64(mem, at, uint64(0x100*kind)|HeapObjectTag)
		return uint64(at) | HeapObjectTag
	}
	for kind, instanceType := range instanceTypes {
		object(0x100*kind, 1)
		putUint16(mem, 0x100*kind+int(vms.Map.InstanceType), instanceType)
	}
	str := func(at int, s string) uint64 {
		binary.LittleEndian.PutUint32(mem[at+8:], uint32(len(s)))
		copy(mem[at+12:], s)
		return object(at, 0)
	}
	fn, variable, empty := str(0x800, "checkout"), str(0x840, "caughtError"), str(0x880, "")
	outer, imports, table, undefined := object(0x900, 2), object(0x940, 3), object(0x980, 4), object(0x9c0, 4)
	const none = 1<<64 - 1<<32 // -1, the place of the function's own variable
	repeat := func(n int, v uint64) []uint64 { return slices.Repeat([]uint64{v}, n) }

	at := 0x1000
	for _, c := range []struct {
		name, want string
		locals     int
		rest       []uint64
	}{
		{"one variable", "checkout", 1, []uint64{variable, 0, fn, none, undefined, outer}},
		{"twelve variables", "checkout", 12, append(repeat(12, variable), append(repeat(12, 0), fn, none, undefined, outer)...)},
		{"eighty variables", "checkout", 80, append([]uint64{table}, append(repeat(80, 0), fn, none, undefined, outer)...)},
		{"V8's own guess", "checkout", 0, []uint64{empty, none, fn, outer}},
		{"no name", "", 0, []uint64{empty, none, undefined, outer}},
		{"no name, no scope outside", "", 0, []uint64{empty, none, undefined}},
		{"a module", "", 2, []uint64{1 << 32, variable, variable, 0, 0, empty, none, imports, variable, 0, 0}},
	} {
		start := at
		for _, v := range append(append([]uint64{0x200 | HeapObjectTag, 1 << 32, 0, uint64(c.locals) << 32, 159 << 32, 225 << 32}, c.rest...),
			// The next object: the block of a catch
			0x200|HeapObjectTag, 1<<32, 0, 1<<32, 180<<32, 190<<32, variable, 0) {
			putUint64(mem, at, v)
			at += 8
		}
		i.rm = remotememory.RemoteMemory{ReaderAt: bytes.NewReader(mem)}
		got, from, to := i.analyzeScopeInfo(libpf.Address(start))
		assert.Equal(t, c.want, got.String(), c.name)
		assert.Equal(t, []int{159, 225}, []int{from, to}, c.name)
	}
}

// TestDecodePosition: V8 13.7 added a flag below the code position of an entry.
func TestDecodePosition(t *testing.T) {
	entries := []struct{ code, source int64 }{{0, 5}, {4, 900}, {100, 20}, {5000, 70000}}
	for version, flags := range map[uint32]int{v8Ver(13, 6, 233): 1, v8Ver(14, 1, 146): 2} {
		var table []byte
		code, source := int64(-1), int64(0)
		for _, e := range entries {
			delta := e.source - source
			table = binary.AppendUvarint(table, uint64(e.code-code)<<flags|1)
			table = binary.AppendUvarint(table, uint64(delta<<1^delta>>63))
			code, source = e.code, e.source
		}
		d := &v8Data{version: version}
		for delta, want := range map[uint64]sourcePosition{
			0: 5, 3: 5, 4: 900, 99: 900, 100: 20, 4999: 20, 5000: 70000, 1 << 20: 70000,
		} {
			assert.Equal(t, want, d.decodePosition(table, delta), "%v at %d", d, delta)
		}
	}
}

// TestGetSource: the last line needs no line end, and one program can make the collector neither read nor keep without end.
func TestGetSource(t *testing.T) {
	i := newTestV8Instance()
	vms, buf := &i.d.vmStructs, make([]byte, 0x2000)
	vms.String.Length, vms.SeqOneByteString.Chars = 12, 16
	vms.Script.Name, vms.Script.Source = 8, 16
	const one, text, script = 0x100, 0x400, 0x800
	putUint16(buf, one+4, vms.Fixed.OneByteStringTag)
	putUint64(buf, text, one|uint64(HeapObjectTag))
	source := "a()\nfunction b() {}"
	binary.LittleEndian.PutUint32(buf[text+12:], uint32(len(source)))
	copy(buf[text+16:], source)
	putUint64(buf, script+8, text|uint64(HeapObjectTag))
	putUint64(buf, script+16, text|uint64(HeapObjectTag))
	i.rm = remotememory.RemoteMemory{ReaderAt: bytes.NewReader(buf)}
	var err error
	i.addrToString, err = freelru.New[libpf.Address, libpf.String](8, libpf.Address.Hash32)
	require.NoError(t, err)
	i.addrToSFI, err = freelru.New[libpf.Address, *v8SFI](8, libpf.Address.Hash32)
	require.NoError(t, err)
	i.addrToCode, err = freelru.New[libpf.Address, *v8Code](8, libpf.Address.Hash32)
	require.NoError(t, err)
	i.addrToSource, err = freelru.New[libpf.Address, *v8Source](8, libpf.Address.Hash32)
	require.NoError(t, err)

	assert.Equal(t, []uint32{3, uint32(len(source))}, i.getSource(script).lineTable)

	i.addrToSource.Purge()
	i.sourceRead = maxSourcePerMinute - 5
	assert.Nil(t, i.getSource(script).lineTable)
	i.addrToSource.Purge()
	i.sourceSince = i.sourceSince.Add(-time.Minute)
	assert.Len(t, i.getSource(script).lineTable, 2)

	i.addrToSource.Purge()
	i.addrToSFI.Add(1, &v8SFI{})
	i.lineEnds = maxLineEnds - 2
	i.getSource(script)
	assert.Equal(t, 1, i.addrToSFI.Len())
	i.addrToSource.Purge()
	i.getSource(script)
	assert.Zero(t, i.addrToSFI.Len())
	assert.Equal(t, 1, i.addrToSource.Len())
}
