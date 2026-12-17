package main

import (
	"debug/elf"
	"os"
	"reflect"
	"testing"
)

func TestListenPorts(t *testing.T) {
	text := `  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 00000000:C383 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 1 1 0000000000000000 100 0 0 10 0
   1: 0B00A8C0:C383 0600A8C0:956E 01 00000000:00000000 00:00000000 00000000  1000        0 2 1 0000000000000000 20 4 30 10 -1
   2: 0000000000000000FFFF00000100007F:1F90 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000 0 0 3 1 0 100 0 0 10 0`
	if got, want := listenPorts(text), []uint16{50051, 8080}; !reflect.DeepEqual(got, want) {
		t.Fatalf("listenPorts = %v, want %v (the established 50051 is not a listener)", got, want)
	}
}

func TestRetOffsetsArm64(t *testing.T) {
	code := []byte{
		0xfd, 0x7b, 0xbf, 0xa9, // stp x29, x30, [sp, #-16]!
		0xc0, 0x03, 0x5f, 0xd6, // ret
		0x1f, 0x20, 0x03, 0xd5, // nop
		0xc0, 0x03, 0x5f, 0xd6, // ret
	}
	got, err := retOffsets(elf.EM_AARCH64, code)
	if err != nil || !reflect.DeepEqual(got, []uint64{4, 12}) {
		t.Fatalf("retOffsets = %v, %v; want [4 12]", got, err)
	}
}

func TestRetOffsetsAmd64(t *testing.T) {
	code := []byte{0x48, 0x89, 0xe5, 0xc3, 0x90, 0xc3} // mov rbp, rsp; ret; nop; ret
	got, err := retOffsets(elf.EM_X86_64, code)
	if err != nil || !reflect.DeepEqual(got, []uint64{3, 5}) {
		t.Fatalf("retOffsets = %v, %v; want [3 5]", got, err)
	}
}

// The test binary is a Go executable: find one of its functions and name an address inside it.
func TestReadGoExe(t *testing.T) {
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	const fn = "github.com/kalyanChowdary2000/prioby-profiler/collector.listenPorts"
	e, err := readGoExe(self, "main.listenPorts")
	if err != nil {
		t.Fatal(err)
	}
	if e == nil { // go test names the package by its import path
		if e, err = readGoExe(self, fn); err != nil || e == nil {
			t.Fatalf("listenPorts not found in %s: %v", self, err)
		}
	}
	if len(e.rets) == 0 || e.rets[0] <= e.entry {
		t.Fatalf("entry %#x, returns %v", e.entry, e.rets)
	}
	sym := e.tab.LookupFunc("main.listenPorts")
	if sym == nil {
		sym = e.tab.LookupFunc(fn)
	}
	// the first frame is an exact address; later ones are return addresses (looked up one byte before)
	got := e.frames([]uint64{sym.Entry, sym.Entry + 1})
	if got[0].Fn != sym.Name || got[1].Fn != sym.Name {
		t.Fatalf("frames = %+v, want %s twice", got, sym.Name)
	}
}
