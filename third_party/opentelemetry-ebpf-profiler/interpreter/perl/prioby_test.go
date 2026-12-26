package perl // Prioby's own test: what it changed in this package, so that the next import of upstream keeps it.

import (
	"bytes"
	"encoding/binary"
	"strings"
	"testing"

	"github.com/elastic/go-freelru"
	"github.com/stretchr/testify/require"

	"go.opentelemetry.io/ebpf-profiler/libpf"
	"go.opentelemetry.io/ebpf-profiler/remotememory"
)

// A name can be the last thing before memory that is not mapped, whether it is shorter or longer than the first read.
func TestKeyAtTheEndOfMemory(t *testing.T) {
	for _, name := range []string{"main", strings.Repeat("a", 300)} {
		d := &perlData{}
		d.vmStructs.hek.hek_len, d.vmStructs.hek.hek_key = 4, 8
		cache, err := freelru.New[libpf.Address, libpf.String](8, libpf.Address.Hash32)
		require.NoError(t, err)
		mem := append(make([]byte, 16+8), name...)
		binary.LittleEndian.PutUint32(mem[16+4:], uint32(len(name)))
		i := &perlInstance{d: d, addrToHEK: cache, rm: remotememory.RemoteMemory{ReaderAt: bytes.NewReader(mem)}}
		got, err := i.getHEK(16)
		require.NoError(t, err)
		require.Equal(t, name, got.String())
	}
}

// A sub with a name and no GV, such as a script's own: the kernel part passes its CV with the lowest bit set.
func TestNamedCV(t *testing.T) {
	const cv, cvBody, stash, stashBody, name, pkg = 0x100, 0x140, 0x200, 0x220, 0x2a0, 0x2c0
	d := &perlData{version: perlVersion(5, 40, 0)}
	vms := &d.vmStructs
	vms.hek.hek_len, vms.hek.hek_key = 4, 8
	vms.sv.sv_flags, vms.sv.sizeof = 12, 24
	vms.xpvcv.xcv_stash, vms.xpvcv.xcv_gv = 0x20, 0x38
	vms.xpvhv_with_aux.xpvhv_aux, vms.xpvhv_aux.xhv_name_count, vms.xpvhv_aux.sizeof = 0x20, 0x1c, 0x40
	mem := make([]byte, 0x400)
	for at, to := range map[int]uint64{cv: cvBody, cvBody + 0x20: stash, cvBody + 0x38: name, stash: stashBody, stashBody + 0x20: pkg} {
		binary.LittleEndian.PutUint64(mem[at:], to)
	}
	mem[stash+12] = byte(SVt_PVHV)
	for at, key := range map[int]string{name: "charge", pkg: "main"} {
		mem[at+4] = byte(len(key))
		copy(mem[at+8:], key)
	}
	heks, err := freelru.New[libpf.Address, libpf.String](8, libpf.Address.Hash32)
	require.NoError(t, err)
	gvs, err := freelru.New[libpf.Address, libpf.String](8, libpf.Address.Hash32)
	require.NoError(t, err)
	i := &perlInstance{d: d, addrToHEK: heks, addrToGV: gvs, rm: remotememory.RemoteMemory{ReaderAt: bytes.NewReader(mem)}}
	got, err := i.getGV(cv|1, false)
	require.NoError(t, err)
	require.Equal(t, "main::charge", got.String())
}
