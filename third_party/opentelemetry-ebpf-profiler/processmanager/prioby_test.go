package processmanager // Prioby's own tests: what it changed in this package, so that the next import of upstream keeps it.

import (
	"debug/elf"
	"testing"

	"github.com/stretchr/testify/require"

	"go.opentelemetry.io/ebpf-profiler/interpreter"
	"go.opentelemetry.io/ebpf-profiler/libc"
	"go.opentelemetry.io/ebpf-profiler/libpf"
	"go.opentelemetry.io/ebpf-profiler/process"
	"go.opentelemetry.io/ebpf-profiler/times"
	"go.opentelemetry.io/ebpf-profiler/util"
)

// The assemblies of a single-file .NET app are read-only views of the app's file, at an offset.
func TestSingleFileNetMapping(t *testing.T) {
	for m, want := range map[process.RawMapping]bool{
		{Path: "/srv/shop", FileOffset: 0x9000, Flags: elf.PF_R}:            true,
		{Path: "/srv/shop", FileOffset: 0, Flags: elf.PF_R}:                 false,
		{Path: "/srv/shop", FileOffset: 0x9000, Flags: elf.PF_R | elf.PF_W}: false,
	} {
		require.Equal(t, want, isInterpreterMapping(&m), "%+v", m)
	}
}

// A program that replaced another one under its PID has its own libc: every container's process is first seen as runc,
// and with runc's layout the Python app that it becomes has no Python frames.
func TestExecForgetsLibc(t *testing.T) {
	pid := libpf.PID(123)
	runc, python := libpf.Intern("/runc"), libpf.Intern("/usr/bin/python3")
	old := &libc.LibcInfo{TSDInfo: libc.TSDInfo{Offset: 8, Multiplier: 16}}
	info := &processInfo{meta: process.Meta{Executable: runc}, libcInfo: old}
	pm := &ProcessManager{
		ebpf:             &testEbpfHandler{},
		interpreters:     map[libpf.PID]map[util.OnDiskFileIdentifier]interpreter.Instance{},
		pidToProcessInfo: map[libpf.PID]*processInfo{pid: info},
		exitEvents:       map[libpf.PID]times.KTime{},
	}
	pm.SynchronizeProcess(&testProcess{pid: pid, exe: runc})
	require.Same(t, old, info.libcInfo)
	pm.SynchronizeProcess(&testProcess{pid: pid, exe: python})
	require.Nil(t, info.libcInfo)
}
