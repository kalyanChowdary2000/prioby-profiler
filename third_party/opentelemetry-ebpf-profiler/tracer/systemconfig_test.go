// Copyright The OpenTelemetry Authors
// SPDX-License-Identifier: Apache-2.0

package tracer

import (
	"io/fs"
	"os"
	"runtime"
	"sync/atomic"
	"testing"

	cebpf "github.com/cilium/ebpf"
	"github.com/cilium/ebpf/btf"
	"github.com/stretchr/testify/require"
	"golang.org/x/sys/unix"

	"go.opentelemetry.io/ebpf-profiler/libpf"
	"go.opentelemetry.io/ebpf-profiler/support"
)

func TestGetCurrentNS_FileNotFound(t *testing.T) {
	_, _, err := getCurrentNS("/nonexistent/path/pid")
	require.Error(t, err)
	require.ErrorIs(t, err, fs.ErrNotExist)
}

func TestGetCurrentNS_ProcSelfNsPid(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skipf("skipping: /proc/self/ns/pid is Linux-specific (GOOS=%s)", runtime.GOOS)
	}
	const procSelfNsPid = "/proc/self/ns/pid"
	if _, err := os.Stat(procSelfNsPid); err != nil {
		t.Skipf("skipping: %s not available: %v", procSelfNsPid, err)
	}
	dev, ino, err := getCurrentNS(procSelfNsPid)
	require.NoError(t, err)
	require.NotZero(t, dev, "pid namespace device should be non-zero")
	require.NotZero(t, ino, "pid namespace inode should be non-zero")
}

func TestPIDNamespaceTranslationMode(t *testing.T) {
	for _, tt := range []struct {
		name    string
		mode    PIDNamespaceTranslationMode
		text    string
		invalid bool
	}{
		{name: "none", mode: PIDNamespaceTranslationModeNone, text: "none"},
		{name: "auto", mode: PIDNamespaceTranslationModeAuto, text: "auto"},
		{name: "exact", mode: PIDNamespaceTranslationModeExact, text: "exact"},
		{name: "recursive", mode: PIDNamespaceTranslationModeRecursive, text: "recursive"},
		{name: "invalid", invalid: true, text: "invalid"},
	} {
		t.Run(tt.name, func(t *testing.T) {
			var m PIDNamespaceTranslationMode
			err := m.UnmarshalText([]byte(tt.text))
			if tt.invalid {
				require.Error(t, err)
				return
			}
			require.NoError(t, err)
			require.Equal(t, tt.mode, m)
			require.Equal(t, tt.text, m.String())
			require.NoError(t, m.Validate())
		})
	}
	require.Error(t, PIDNamespaceTranslationMode(99).Validate())
}

func TestParsePIDNamespaceLayoutMissingType(t *testing.T) {
	builder := &btf.Builder{}
	_, err := builder.Add(&btf.Struct{Name: "task_struct"})
	require.NoError(t, err)
	spec, err := builder.Spec()
	require.NoError(t, err)
	var layout support.PIDNamespaceLayout
	err = parsePIDNamespaceLayout(spec, &layout)
	require.Error(t, err)
	require.ErrorContains(t, err, "resolve kernel BTF type")
}

func TestPIDNamespaceVars(t *testing.T) {
	v := SysConfigVars{
		pid_ns_translation_mode: ebpfPIDNSTranslationModeRecursive,
		target_pid_ns_level:     2,
		target_pid_ns_dev:       123,
		target_pid_ns_inode:     456,
	}
	vars := v.pidNamespaceVars()
	expected := map[string]any{
		"pid_ns_translation_mode": ebpfPIDNSTranslationModeRecursive,
		"target_pid_ns_level":     uint32(2),
		"target_pid_ns_dev":       uint64(123),
		"target_pid_ns_inode":     uint64(456),
		"pid_namespace_layout":    support.PIDNamespaceLayout{},
	}
	require.Len(t, vars, len(expected))
	for _, sv := range vars {
		require.Contains(t, expected, sv.name)
		require.Equal(t, expected[sv.name], sv.val)
	}
}

func TestValidateSystemAnalysisResult(t *testing.T) {
	address := libpf.SymbolValue(0x1234)

	t.Run("not handled", func(t *testing.T) {
		err := validateSystemAnalysisResult(support.SystemAnalysis{Pid: 77}, address)
		require.Error(t, err)
		require.ErrorIs(t, err, errSystemAnalysisNotHandled)
		require.ErrorContains(t, err, "pid 77")
	})

	t.Run("helper failure", func(t *testing.T) {
		err := validateSystemAnalysisResult(support.SystemAnalysis{Err: -14}, address)
		require.Error(t, err)
		require.ErrorIs(t, err, errSystemAnalysisFailed)
		require.ErrorContains(t, err, "helper err=-14")
	})

	t.Run("success", func(t *testing.T) {
		err := validateSystemAnalysisResult(support.SystemAnalysis{}, address)
		require.NoError(t, err)
	})
}

func TestCalculateFieldOffsetFindsAnonymousCompositeMembers(t *testing.T) {
	u64Type := &btf.Int{Name: "u64", Size: 8}
	vmArea := &btf.Struct{
		Name: "vm_area_struct",
		Size: 64,
		Members: []btf.Member{
			{
				Name:   "vm_start",
				Type:   u64Type,
				Offset: btf.Bits(0),
			},
			{
				Type: &btf.Union{
					Size: 16,
					Members: []btf.Member{
						{
							Type: &btf.Struct{
								Size: 16,
								Members: []btf.Member{
									{
										Name:   "vm_flags",
										Type:   u64Type,
										Offset: btf.Bits(64),
									},
								},
							},
						},
					},
				},
				Offset: btf.Bits(128),
			},
		},
	}

	offset, err := calculateFieldOffset(vmArea, "vm_flags")
	require.NoError(t, err)
	require.Equal(t, uint(24), offset)
}

// The offset of the registers is read right while other threads of this process make system calls.
func TestDetermineStackPtregsBusy(t *testing.T) {
	m, err := cebpf.NewMap(&cebpf.MapSpec{Type: cebpf.Array, KeySize: 4, ValueSize: 4, MaxEntries: 1})
	if err != nil {
		t.Skipf("needs root on Linux: %v", err) // not there in an image build, whose user is root too
	}
	m.Close()
	coll, err := support.LoadCollectionSpec()
	require.NoError(t, err)
	analysis, maps, err := prepareAnalysis(coll)
	require.NoError(t, err)
	var vars SysConfigVars
	require.NoError(t, parseBTF(&vars, false, false, PIDNamespaceTranslationModeNone))
	require.NoError(t, determineStackPtregs(analysis, maps, &vars))
	want := vars.stack_ptregs_offset

	var stop atomic.Bool
	defer stop.Store(true)
	for range max(1, runtime.NumCPU()-1) {
		go func() {
			runtime.LockOSThread()
			for !stop.Load() {
				unix.Getppid()
			}
		}()
	}
	for range 40 {
		require.NoError(t, determineStackPtregs(analysis, maps, &vars))
		require.Equal(t, want, vars.stack_ptregs_offset)
	}
}
