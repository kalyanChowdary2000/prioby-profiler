// Copyright The OpenTelemetry Authors
// SPDX-License-Identifier: Apache-2.0

package elfunwindinfo

import (
	"encoding/binary"
	"math/rand"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"

	"go.opentelemetry.io/ebpf-profiler/libpf"
	sdtypes "go.opentelemetry.io/ebpf-profiler/nativeunwind/stackdeltatypes"
)

// TestFollowCode has one instruction in each line, with the frame before it. Only f has a symbol: g is found by the
// call to it, h, which is a new thread's first code, by its address.
func TestFollowCode(t *testing.T) {
	type line struct {
		asm  string
		code []byte
		want codeFrame
	}
	arm := func(asm string, in uint32, want codeFrame) line {
		return line{asm, binary.LittleEndian.AppendUint32(nil, in), want}
	}
	const notReached = -100
	tests := map[string]struct {
		start  codeFrame
		follow followFunc
		lines  []line
	}{
		"x86_64": {codeFrame{cfa: 8}, followX86, []line{
			{"f: push rbp", []byte{0x55}, codeFrame{cfa: 8}},
			{"push rbx", []byte{0x53}, codeFrame{cfa: 16, fp: 16}},
			{"sub rsp, 40", []byte{0x48, 0x83, 0xec, 0x28}, codeFrame{cfa: 24, fp: 16}},
			{"test edi, edi", []byte{0x85, 0xff}, codeFrame{cfa: 64, fp: 16}},
			{"je 1", []byte{0x74, 0x0c}, codeFrame{cfa: 64, fp: 16}},
			{"call g", []byte{0xe8, 0x15, 0, 0, 0}, codeFrame{cfa: 64, fp: 16}},
			{"add rsp, 40", []byte{0x48, 0x83, 0xc4, 0x28}, codeFrame{cfa: 64, fp: 16}},
			{"pop rbx", []byte{0x5b}, codeFrame{cfa: 24, fp: 16}},
			{"pop rbp", []byte{0x5d}, codeFrame{cfa: 16, fp: 16}},
			{"ret", []byte{0xc3}, codeFrame{cfa: 8}},
			{"1: mov eax, 1", []byte{0xb8, 1, 0, 0, 0}, codeFrame{cfa: 64, fp: 16}},
			{"jmp 2", []byte{0xeb, 0}, codeFrame{cfa: 64, fp: 16}},
			{"2: add rsp, 40", []byte{0x48, 0x83, 0xc4, 0x28}, codeFrame{cfa: 64, fp: 16}},
			{"pop rbx", []byte{0x5b}, codeFrame{cfa: 24, fp: 16}},
			{"pop rbp", []byte{0x5d}, codeFrame{cfa: 16, fp: 16}},
			{"ret", []byte{0xc3}, codeFrame{cfa: 8}},
			{"g: push rbp", []byte{0x55}, codeFrame{cfa: 8}},
			{"mov rbp, rsp", []byte{0x48, 0x89, 0xe5}, codeFrame{cfa: 16, fp: 16}},
			{"push r12", []byte{0x41, 0x54}, codeFrame{cfa: 16, fp: 16}},
			{"sub rsp, rax", []byte{0x48, 0x29, 0xc4}, codeFrame{cfa: 24, fp: 16}},
			{"mov rdi, rsp", []byte{0x48, 0x89, 0xe7}, codeFrame{cfa: unknownSP, fp: 16, base: 16}},
			{"lea rsi, [rip + h]", []byte{0x48, 0x8d, 0x35, 8, 0, 0, 0}, codeFrame{cfa: unknownSP, fp: 16, base: 16}},
			{"lea rsp, [rbp - 8]", []byte{0x48, 0x8d, 0x65, 0xf8}, codeFrame{cfa: unknownSP, fp: 16, base: 16}},
			{"pop r12", []byte{0x41, 0x5c}, codeFrame{cfa: 24, fp: 16}},
			{"pop rbp", []byte{0x5d}, codeFrame{cfa: 16, fp: 16}},
			{"ret", []byte{0xc3}, codeFrame{cfa: 8}},
			{"h: pop rdi", []byte{0x5f}, codeFrame{cfa: 8}},
			{"call r9", []byte{0x41, 0xff, 0xd1}, codeFrame{cfa: 0}},
			{"ud2", []byte{0x0f, 0x0b}, codeFrame{cfa: 0}},
			{"hlt", []byte{0xf4}, codeFrame{cfa: notReached}},
		}},
		"arm64": {codeFrame{}, followARM, []line{
			arm("f: stp x29, x30, [sp, #-48]!", 0xa9bd7bfd, codeFrame{}),
			arm("mov x29, sp", 0x910003fd, codeFrame{cfa: 48, fp: 48, ra: 40}),
			arm("str x19, [sp, #16]", 0xf9000bf3, codeFrame{cfa: 48, fp: 48, ra: 40}),
			arm("cbz w0, 1", 0x34000080, codeFrame{cfa: 48, fp: 48, ra: 40}),
			arm("bl g", 0x94000006, codeFrame{cfa: 48, fp: 48, ra: 40}),
			arm("ldp x29, x30, [sp], #48", 0xa8c37bfd, codeFrame{cfa: 48, fp: 48, ra: 40}),
			arm("ret", 0xd65f03c0, codeFrame{}),
			arm("1: mov w0, #1", 0x52800020, codeFrame{cfa: 48, fp: 48, ra: 40}),
			arm("ldp x29, x30, [sp], #48", 0xa8c37bfd, codeFrame{cfa: 48, fp: 48, ra: 40}),
			arm("ret", 0xd65f03c0, codeFrame{}),
			arm("g: mov x12, #0x1010", 0xd282020c, codeFrame{}),
			arm("movk x12, #1, lsl #16", 0xf2a0002c, codeFrame{}),
			arm("sub sp, sp, x12", 0xcb2c63ff, codeFrame{}),
			arm("stp x29, x30, [sp]", 0xa9007bfd, codeFrame{cfa: 0x11010}),
			arm("mov x29, sp", 0x910003fd, codeFrame{cfa: 0x11010, fp: 0x11010, ra: 0x11008}),
			arm("sub sp, sp, x0", 0xcb2063ff, codeFrame{cfa: 0x11010, fp: 0x11010, ra: 0x11008}),
			arm("adrp x1, h", 0x90000001, codeFrame{cfa: unknownSP, fp: 0x11010, ra: 0x11008, base: 0x11010}),
			arm("add x1, x1, :lo12:h", 0x91018021, codeFrame{cfa: unknownSP, fp: 0x11010, ra: 0x11008, base: 0x11010}),
			arm("mov sp, x29", 0x910003bf, codeFrame{cfa: unknownSP, fp: 0x11010, ra: 0x11008, base: 0x11010}),
			arm("ldp x29, x30, [sp]", 0xa9407bfd, codeFrame{cfa: 0x11010, fp: 0x11010, ra: 0x11008}),
			arm("mov x12, #0x1010", 0xd282020c, codeFrame{cfa: 0x11010}),
			arm("movk x12, #1, lsl #16", 0xf2a0002c, codeFrame{cfa: 0x11010}),
			arm("add sp, sp, x12", 0x8b2c63ff, codeFrame{cfa: 0x11010}),
			arm("ret", 0xd65f03c0, codeFrame{}),
			arm("h: ldp x1, x0, [sp], #16", 0xa8c103e1, codeFrame{}),
			arm("blr x1", 0xd63f0020, codeFrame{cfa: -16}),
			arm("brk #0", 0xd4200000, codeFrame{cfa: -16}),
			arm("udf #0", 0, codeFrame{cfa: notReached}),
		}},
	}
	for name, test := range tests {
		t.Run(name, func(t *testing.T) {
			const addr = 0x1000
			var code []byte
			for _, l := range test.lines {
				code = append(code, l.code...)
			}
			got := map[uint64]sdtypes.UnwindInfo{} // at each address, as the kernel's program looks it up
			for _, bb := range followCode(code, addr, []libpf.Symbol{{Address: addr}}, test.start, test.follow) {
				for pc := bb.Start; pc < bb.End; pc++ {
					for _, d := range bb.Deltas {
						if bb.Start+uint64(d.Offset) <= pc {
							got[pc] = d.Info
						}
					}
				}
			}
			pc := uint64(addr)
			for _, l := range test.lines {
				info, ok := got[pc]
				if l.want.cfa == notReached {
					assert.False(t, ok, l.asm)
				} else {
					assert.True(t, ok, l.asm)
					assert.Equal(t, l.want.unwindInfo(name == "arm64"), info, l.asm)
				}
				pc += uint64(len(l.code))
			}
		})
	}
	assert.Equal(t, sdtypes.UnwindInfoStop, codeFrame{cfa: 0}.unwindInfo(false))
	assert.Equal(t, sdtypes.UnwindInfoStop, codeFrame{cfa: -16}.unwindInfo(true))
}

// TestFollowAnyCode: a file that calls itself musl can hold anything.
func TestFollowAnyCode(t *testing.T) {
	rnd := rand.New(rand.NewSource(1)) //nolint:gosec
	for range 200 {
		code := make([]byte, rnd.Intn(4096))
		rnd.Read(code)
		funcs := []libpf.Symbol{{Address: 0x1000}, {Address: 0x1000 + libpf.SymbolValue(rnd.Intn(4096)), Size: 1 << 62}}
		followCode(code, 0x1000, funcs, codeFrame{cfa: 8}, followX86)
		followCode(code, 0x1000, funcs, codeFrame{}, followARM)
	}
	// as many functions as its symbol table can have, each as long as all of the code
	code, funcs := make([]byte, maxMuslText), make([]libpf.Symbol, maxMuslFuncs)
	for i := range funcs {
		funcs[i] = libpf.Symbol{Address: libpf.SymbolValue(0x1000 + 4*i), Size: 1 << 62}
	}
	for i := range code {
		code[i] = 0x90 // nop
	}
	start := time.Now()
	followCode(code, 0x1000, funcs, codeFrame{cfa: 8}, followX86)
	assert.Less(t, time.Since(start), 30*time.Second) // about 1 s; without the limits it takes hours
}
