package ruby // Prioby's own test: what it changed in this package, so that the next import of upstream keeps it.

import (
	"bytes"
	"debug/elf"
	"encoding/binary"
	"encoding/hex"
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

// The code of rb_during_gc in libruby of the official images and of distributions, and the offset that is in it. With a
// wrong offset the stacks of an app have no Ruby method, or are all "(garbage collection)".
func TestGcObjspaceOffset(t *testing.T) {
	for _, c := range []struct {
		name    string
		machine elf.Machine
		code    string
		want    uint16
	}{
		{"3.1.2, Debian 12", elf.EM_AARCH64, "a01500d0000046f9000040f9003442f9000840f900140553c0035fd6", 1128},
		{"3.1.7", elf.EM_AARCH64, "401800d0001046f9000040f9003842f9000840f900140553c0035fd6", 1136},
		{"3.2.3, Ubuntu 24.04", elf.EM_AARCH64, "20180090000446f93f2303d5fd7bbfa9fd030091000040f9fd7bc1a8bf2303d5004442f9000840f900140553c0035fd6", 1160},
		{"3.2.11", elf.EM_AARCH64, "802400b0005445f9000040f9004842f9000840f900140553c0035fd6", 1168},
		{"3.3.14", elf.EM_AARCH64, "00260090009c45f9000040f9a00000b4009842f9000840f900140553c0035fd600008052c0035fd6", 1328},
		{"3.3.14, Alpine", elf.EM_AARCH64, "202600b0006841f9000040f9a00000b4008c42f9000840f900140553c0035fd600008052c0035fd6", 1304},
		{"3.4.13", elf.EM_AARCH64, "202a00f0007c45f9000040f9a00000b4009442f9000840f9009465d3c0035fd600008052c0035fd6", 1320},
		{"4.0.10", elf.EM_AARCH64, "c03600f0007845f9000040f9a00000b4008042f9000c40f9009465d3c0035fd600008052c0035fd6", 1280},
		{"3.1.7", elf.EM_X86_64, "488b0569453300488b00488b80580400000fb64010c0e80583e001c3", 1112},
		{"3.2.11", elf.EM_X86_64, "488b0511eb4800488b00488b80780400000fb64010c0e80583e001c3", 1144},
		{"3.2.11, with a landing pad", elf.EM_X86_64, "f30f1efa488b0511eb4800488b00488b80780400000fb64010c0e80583e001c3", 1144},
		{"3.3.14", elf.EM_X86_64, "488d0571584d00488b004885c07419488b80180500000fb64010c0e80583e001c30f1f800000000031c0c3", 1304},
		{"3.4.13", elf.EM_X86_64, "488d0529575700488b004885c07419488b80100500000fb64014c0e80583e001c30f1f800000000031c0c3", 1296},
		{"4.0.10", elf.EM_X86_64, "488d05f1ed7000488b004885c07419488b80e80400000fb6401cc0e80583e001c30f1f800000000031c0c3", 1256},
		{"something else", elf.EM_AARCH64, "00008052c0035fd6", 0},
		{"something else", elf.EM_X86_64, "31c0c3", 0},
		{"no code", elf.EM_AARCH64, "", 0},
		{"no instruction", elf.EM_X86_64, "0f0b06ff", 0},
	} {
		code, err := hex.DecodeString(c.code)
		require.NoError(t, err)
		require.Equal(t, c.want, gcObjspaceOffset(c.machine, code), "%s %s", c.name, c.machine)
	}
}

type kernel struct {
	interpreter.EbpfHandler
	info support.RubyProcInfo
}

func (k *kernel) UpdateProcData(_ libpf.InterpreterType, _ libpf.PID, data unsafe.Pointer) error {
	k.info = *(*support.RubyProcInfo)(data)
	return nil
}

// The loader maps libruby before it fills in where the thread's context is. A program read in between is looked at again: without
// it the wait of one thread shows the methods of another.
func TestContextLookedForAgain(t *testing.T) {
	var ec tls.Var
	for field, v := range map[string]uint64{"access": 3, "variant": 2} { // initial-exec on x86-64: the slot holds the offset
		f := reflect.ValueOf(&ec).Elem().FieldByName(field)
		reflect.NewAt(f.Type(), f.Addr().UnsafePointer()).Elem().SetUint(v)
	}
	slot, k := make([]byte, 8), &kernel{}
	r := &rubyInstance{r: &rubyData{tlsEC: &ec}, rm: remotememory.RemoteMemory{ReaderAt: bytes.NewReader(slot)}, procInfo: &support.RubyProcInfo{}, noEC: true}
	require.NoError(t, r.locateEC(k, 1))
	require.False(t, k.info.Tls_ec.Valid)
	binary.NativeEndian.PutUint64(slot, ^uint64(23)) // -24
	require.NoError(t, r.locateEC(k, 1))
	require.True(t, k.info.Tls_ec.Valid)
	require.False(t, r.noEC)
}
