package ruby // Prioby's own test: what it changed in this package, so that the next import of upstream keeps it.

import (
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"

	"go.opentelemetry.io/ebpf-profiler/host"
	"go.opentelemetry.io/ebpf-profiler/interpreter"
	"go.opentelemetry.io/ebpf-profiler/libpf/pfelf"
	"go.opentelemetry.io/ebpf-profiler/util"
)

type noOffsets struct{ interpreter.EbpfHandler }

func (noOffsets) UpdateInterpreterOffsets(uint16, host.FileID, []util.Range) error { return nil }

// With the wrong offset every Ruby 3.3 stack on arm64 is "(garbage collection)". Measured on 3.3.0 to 3.3.14.
func TestObjspaceOffsetOfRuby33(t *testing.T) {
	lib := filepath.Join(t.TempDir(), "libruby.so.3.3.14")
	cc := exec.Command("cc", "-shared", "-o", lib, "-x", "c", "-")
	cc.Stdin = strings.NewReader(`const char ruby_version[] = "3.3.14";`)
	if out, err := cc.CombinedOutput(); err != nil {
		t.Skipf("needs a C compiler: %v %s", err, out)
	}
	ref := pfelf.NewReferenceWithOpenFunc(lib, nil, func() (*pfelf.File, error) { return pfelf.Open(lib) })
	d, err := loader(noOffsets{}, interpreter.NewLoaderInfo(0, ref, nil), Config{})
	require.NoError(t, err)
	want := map[string]uint16{"arm64": 1328, "amd64": 1304}[runtime.GOARCH]
	require.Equal(t, want, d.(*rubyData).vmStructs.vm_struct.gc_objspace)
}
