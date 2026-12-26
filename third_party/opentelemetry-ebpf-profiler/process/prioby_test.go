package process

import (
	"os"
	"path/filepath"
	"testing"
	"time"
	"unsafe"

	"github.com/stretchr/testify/require"
	"golang.org/x/sys/unix"

	"go.opentelemetry.io/ebpf-profiler/libpf"
)

// A new version that is written over a file and keeps its date is seen as another one.
func TestMappingFileKeepsItsDate(t *testing.T) {
	file := filepath.Join(t.TempDir(), "program")
	date := time.Unix(946684800, 0)
	write := func(text string) {
		require.NoError(t, os.WriteFile(file, []byte(text), 0o600))
		require.NoError(t, os.Chtimes(file, date, date))
	}
	write("version 1")
	f, err := os.Open(file)
	require.NoError(t, err)
	defer f.Close()
	length := os.Getpagesize()
	mem, err := unix.Mmap(int(f.Fd()), 0, length, unix.PROT_READ, unix.MAP_PRIVATE)
	require.NoError(t, err)
	defer func() { _ = unix.Munmap(mem) }()

	pid := libpf.PID(os.Getpid())
	m := &RawMapping{Vaddr: uint64(uintptr(unsafe.Pointer(&mem[0]))), Length: uint64(length), Inode: 1, Path: file}
	before := New(pid, pid).GetMappingFileLastModified(m)
	if before == 0 {
		t.Skip("needs the right to follow /proc/<pid>/map_files")
	}
	time.Sleep(20 * time.Millisecond)
	write("version 2")
	require.NotEqual(t, before, New(pid, pid).GetMappingFileLastModified(m))
}
