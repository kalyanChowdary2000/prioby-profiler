package remotememory // Prioby's own test: what it changed in this package, so that the next import of upstream keeps it.

import (
	"errors"
	"os"
	"syscall"
	"testing"
	"unsafe"

	"github.com/stretchr/testify/require"

	"go.opentelemetry.io/ebpf-profiler/libpf"
)

// A name can be the last thing before memory that is not mapped. The readers ask for more than the name, and must keep what they get.
func TestStringAtTheEndOfMemory(t *testing.T) {
	page := os.Getpagesize()
	mem, err := syscall.Mmap(-1, 0, 2*page, syscall.PROT_READ|syscall.PROT_WRITE, syscall.MAP_ANON|syscall.MAP_PRIVATE)
	require.NoError(t, err)
	defer func() { _ = syscall.Munmap(mem) }()
	copy(mem[page-6:], "price\x00")
	end := libpf.Address(unsafe.Pointer(&mem[page]))
	require.NoError(t, syscall.Mprotect(mem[page:], syscall.PROT_NONE))

	rm := NewProcessVirtualMemory(libpf.PID(os.Getpid()))
	if _, err := rm.ReadAt(make([]byte, 1), int64(end-6)); errors.Is(err, syscall.ENOSYS) {
		t.Skipf("skipping: %v", err) // emulated by QEMU
	}
	require.Equal(t, "price", rm.String(end-6))
	require.Empty(t, rm.String(end))
	n, err := rm.ReadAt(make([]byte, 64), int64(end-6))
	require.Equal(t, 6, n)
	require.Error(t, err)
	n, err = rm.ReadAt(make([]byte, 64), int64(end))
	require.Zero(t, n)
	require.Error(t, err)
}
