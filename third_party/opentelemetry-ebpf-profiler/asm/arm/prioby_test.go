package arm // Prioby's own test: what it changed in this package, so that the next import of upstream keeps it.

import (
	"encoding/binary"
	"testing"

	"github.com/stretchr/testify/require"
)

// zend_is_executing of Docker's official thread-safe PHP images.
func TestThreadLocalOfPHP(t *testing.T) {
	code := func(insts ...uint32) (b []byte) {
		for _, i := range insts {
			b = binary.LittleEndian.AppendUint32(b, i)
		}
		return b
	}

	// 8.2 on Alpine: a register that held the thread pointer takes something else, before a load through it.
	offset, err := ExtractTLSOffset(code(
		0xd2a00000, // movz x0, #0x0, lsl #16
		0xf2802a00, // movk x0, #0x150
		0xd53bd041, // mrs  x1, TPIDR_EL0
		0xf8606820, // ldr  x0, [x1, x0]
		0xb0005681, // adrp x1, 0xf3e000
		0xf9475021, // ldr  x1, [x1, #0xea0]
		0xd65f03c0, // ret
	), 0x46d758, nil)
	require.NoError(t, err)
	require.Equal(t, int32(0x150), offset)

	// 8.6: the offset in two halves. The upper one is 0 in the images; a build with more in it has 4 KiB and more.
	for upper, want := range map[uint32]int32{0: 0x400, 1: 0x1400} {
		offset, err = ExtractTLSOffset(code(
			0xd53bd040,           // mrs x0, TPIDR_EL0
			0x91400000|upper<<10, // add x0, x0, #upper, lsl #12
			0x91100000,           // add x0, x0, #0x400
			0xf9400000,           // ldr x0, [x0]
			0xd65f03c0,           // ret
		), 0x68d7cc, nil)
		require.NoError(t, err)
		require.Equal(t, want, offset)
	}

	// 7.4 and 8.0: the offset is in the GOT, no number in the code is one.
	got := code(
		0x90004a41, // adrp x1, 0xd4f000
		0xd53bd042, // mrs  x2, TPIDR_EL0
		0xf9478c21, // ldr  x1, [x1, #0xf18]
		0xf0004a20, // adrp x0, 0xd4e000
		0xf946f000, // ldr  x0, [x0, #0xde0]
		0xf8606840, // ldr  x0, [x2, x0]
		0xf9400021, // ldr  x1, [x1]
		0x8b010000, // add  x0, x0, x1
		0xf940f400, // ldr  x0, [x0, #0x1e8]
		0xd65f03c0, // ret
	)
	_, err = ExtractTLSOffset(got, 0x407ae4, nil)
	require.Error(t, err)
	slot, _, err := ExtractTLSSlot(got, 0x407ae4)
	require.NoError(t, err)
	require.Equal(t, uint64(0xd4ede0), slot)
}
