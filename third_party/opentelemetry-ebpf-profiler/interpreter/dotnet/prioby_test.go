package dotnet // Prioby's own tests: what it changed in this package, so that the next import of upstream keeps it.

import (
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"

	"go.opentelemetry.io/ebpf-profiler/libpf/pfelf"
	"go.opentelemetry.io/ebpf-profiler/process"
)

// The runtime of a self-contained or single-file app is in no versioned directory: its version is read from the file.
func TestSelfContainedVersion(t *testing.T) {
	for src, want := range map[string][]string{
		`int g_dacTable = 1; char v[] = "@(#)Version 10.0.1526.53008 @Commit: abc";`: {"@(#)Version 10.0.1526", "10", "0", "1526"},
		`char v[] = "@(#)Version 10.0.1526.53008 @Commit: abc";`:                     nil, // no runtime
	} {
		lib := filepath.Join(t.TempDir(), "app")
		cc := exec.Command("cc", "-shared", "-o", lib, "-x", "c", "-")
		cc.Stdin = strings.NewReader(src)
		if out, err := cc.CombinedOutput(); err != nil {
			t.Skipf("needs a C compiler: %v %s", err, out)
		}
		ef, err := pfelf.Open(lib)
		require.NoError(t, err)
		require.Equal(t, want, selfContainedVersion(ef))
		ef.Close()
	}
}

type fileProcess struct {
	process.Process
	path  string
	opens int
}

func (p *fileProcess) OpenMappingFile(*process.RawMapping) (fs.File, error) {
	p.opens++
	return os.Open(p.path)
}

// A single-file app maps its assemblies from its own file: the ones that begin with a PE header.
func TestIsBundledPE(t *testing.T) {
	p := &fileProcess{path: filepath.Join(t.TempDir(), "shop")}
	require.NoError(t, os.WriteFile(p.path, append(make([]byte, 4096), "MZ\x90\x00"...), 0o600))
	i := &dotnetInstance{}
	at := func(off uint64) *process.RawMapping {
		return &process.RawMapping{Path: "/srv/shop", Device: 1, Inode: 2, FileOffset: off}
	}
	require.True(t, i.isBundledPE(p, at(4096)))
	require.False(t, i.isBundledPE(p, at(2048)))
	require.True(t, i.isBundledPE(p, at(4096)))
	require.Equal(t, 2, p.opens, "each offset is read once")
}
