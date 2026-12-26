package php // Prioby's own test of what it changed in this package.

import (
	"reflect"
	"testing"
	"unsafe"

	"github.com/stretchr/testify/require"

	"go.opentelemetry.io/ebpf-profiler/interpreter"
	"go.opentelemetry.io/ebpf-profiler/libpf"
	"go.opentelemetry.io/ebpf-profiler/remotememory"
	"go.opentelemetry.io/ebpf-profiler/support"
	"go.opentelemetry.io/ebpf-profiler/tls"
)

// uploads keeps the offsets that would go to the kernel. A method that it lacks is a nil pointer.
type uploads struct {
	interpreter.EbpfHandler
	offsets []int32
}

func (u *uploads) UpdateProcData(_ libpf.InterpreterType, _ libpf.PID, data unsafe.Pointer) error {
	u.offsets = append(u.offsets, (*support.PHPProcInfo)(data).Tls.Tls_offset)
	return nil
}

// slotVar is a thread-local variable whose offset is in the memory at slot once the dynamic loader has been there.
func slotVar(t *testing.T, slot uint64) *tls.Var {
	v := &tls.Var{}
	for field, x := range map[string]uint64{"access": 3, "variant": 1, "elfAddr": slot} {
		f := reflect.ValueOf(v).Elem().FieldByName(field)
		reflect.NewAt(f.Type(), f.Addr().UnsafePointer()).Elem().SetUint(x)
	}
	require.Contains(t, v.String(), "initial-exec variant I ")
	return v
}

// On arm64 a slot that the dynamic loader has not filled in yet reads as an offset of 0: the next read of the process puts it right.
func TestThreadSafeBeforeRelocation(t *testing.T) {
	d, mem, sent := buildDefaultVMStructs(), newMockMemory(), &uploads{}
	d.tsrmCache = slotVar(t, 0x100)
	mem.writeUint64(0x100, 0)
	i, err := d.Attach(sent, 1, 0, remotememory.RemoteMemory{ReaderAt: mem})
	require.NoError(t, err)
	mem.regions = nil
	mem.writeUint64(0x100, 0x1e8)
	for range 2 {
		require.NoError(t, i.(*phpInstance).locateGlobals(sent, 1))
	}
	require.Equal(t, []int32{0, 0x1e8}, sent.offsets)
}
