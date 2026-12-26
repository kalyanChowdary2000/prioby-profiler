// Copyright The OpenTelemetry Authors
// SPDX-License-Identifier: Apache-2.0

package elfunwindinfo // import "go.opentelemetry.io/ebpf-profiler/nativeunwind/elfunwindinfo"

import (
	"debug/elf"
	"encoding/binary"
	"math"
	"sort"
	"strings"

	"golang.org/x/arch/x86/x86asm"

	"go.opentelemetry.io/ebpf-profiler/libpf"
	"go.opentelemetry.io/ebpf-profiler/libpf/pfelf"
	sdtypes "go.opentelemetry.io/ebpf-profiler/nativeunwind/stackdeltatypes"
	"go.opentelemetry.io/ebpf-profiler/support"
)

// maxMuslText is the largest .text section followed: musl's is under 400 kB.
const maxMuslText = 1 << 20

// maxMuslFuncs is the most functions followed: musl has under 2,000, some of them under two names.
const maxMuslFuncs = 10_000

// codeFrame is a function's stack frame at one instruction. CFA is the caller's stack pointer.
type codeFrame struct {
	cfa  int32 // SP is CFA - cfa, or unknownSP
	fp   int32 // the caller's frame pointer is saved at CFA - fp; 0: it is still in its register
	ra   int32 // arm64: the return address is saved at CFA - ra; 0: it is still in LR
	base int32 // the frame pointer register is CFA - base; 0: not set by this function
}

// unknownSP: SP moved by a size that only the running program knows. The frame pointer still gives the frame.
const unknownSP = math.MinInt32

// push moves SP down by n bytes, or up if n is below 0.
func (f *codeFrame) push(n int32) {
	if f.cfa != unknownSP {
		f.cfa += n
	}
}

// known tells whether the caller can be found from the frame.
func (f *codeFrame) known() bool {
	return f.cfa != unknownSP || f.base != 0
}

// codeStep is what an instruction does to the flow.
type codeStep struct {
	size   int
	target uint64 // of a branch or a call, or an address that is taken; 0: none, or not known
	call   bool   // target is the start of a function
	taken  bool   // target may be the start of a function, or a label in this one
	last   bool   // the instruction after it is not reached from here
}

// followFunc returns the frame after the instruction at code[at:], which is at the address pc, and what it does.
// It reports false for one whose effect on the stack is not known.
type followFunc func(code []byte, at int, pc uint64, f codeFrame) (codeFrame, codeStep, bool)

// followMusl adds stack deltas for musl's code, and for that of libraries without any unwind table. musl has tables
// for a handful of functions only, so on Alpine a stack ended at each system call, malloc and memcpy, without its callers. The code is simple enough to follow it
// from each function's start through its branches. What is not reached this way (an indirect jump's targets) or not
// understood stays without deltas.
func (ee *elfExtractor) followMusl() error {
	text := ee.file.Section(".text")
	if text == nil || text.Size > maxMuslText || !noTables(ee) && !isMusl(ee.file) {
		return nil
	}
	var start codeFrame
	var follow followFunc
	switch ee.file.Machine {
	case elf.EM_X86_64:
		start, follow = codeFrame{cfa: 8}, followX86
	case elf.EM_AARCH64:
		follow = followARM
	default:
		return nil
	}
	code, err := text.Data(maxMuslText)
	if err != nil {
		return err
	}
	var funcs []libpf.Symbol
	if err := ee.file.VisitDynamicSymbols(func(sym libpf.Symbol) bool {
		if at := uint64(sym.Address) - text.Addr; at < text.Size {
			funcs = append(funcs, sym)
		}
		return len(funcs) < maxMuslFuncs
	}); err != nil {
		return err
	}
	tables := ee.intervals.Blocks
	for _, bb := range followCode(code, text.Addr, funcs, start, follow) {
		if !overlaps(tables, bb) {
			ee.intervals.Add(bb)
		}
	}
	ee.intervals.Sort()
	return nil
}

// noTables tells whether the file is an arm64 library without a single unwind table, like the network and file
// libraries of Java 8 and 11.
func noTables(ee *elfExtractor) bool {
	return ee.file.Machine == elf.EM_AARCH64 && ee.file.Type == elf.ET_DYN && len(ee.intervals.Blocks) == 0
}

// isMusl tells whether the file is musl's C library, which is its dynamic loader too.
func isMusl(ef *pfelf.File) bool {
	if name, err := ef.DynString(elf.DT_SONAME); err == nil && len(name) > 0 && name[0] != "" {
		return strings.HasPrefix(name[0], "libc.musl-")
	}
	sym, err := ef.LookupSymbol("__dls3") // upstream's has no SONAME
	return err == nil && sym.Address != 0
}

// overlaps tells whether one of blocks, which are sorted, has an address of bb.
func overlaps(blocks []*sdtypes.BasicBlock, bb sdtypes.BasicBlock) bool {
	i := sort.Search(len(blocks), func(i int) bool { return blocks[i].Start >= bb.End })
	return i > 0 && bb.Start < blocks[i-1].End
}

// followCode returns the stack deltas of the code that is reached from the functions funcs: a basic block for each
// function's stretch of it.
func followCode(code []byte, addr uint64, funcs []libpf.Symbol, start codeFrame, follow followFunc) (out []sdtypes.BasicBlock) {
	type place struct {
		at uint64
		f  codeFrame
	}
	inFunc := make([]uint16, len(code)) // which of funcs, from 1, has the byte
	for i, fn := range funcs {
		// up to a function that is there already: a file can have many that are each as long as all of its code
		for at := uint64(fn.Address) - addr; at < min(uint64(fn.Address)-addr+fn.Size, uint64(len(code))) && inFunc[at] == 0; at++ {
			inFunc[at] = uint16(i + 1)
		}
	}
	isStart := make([]bool, len(code))
	frames, sizes := make([]codeFrame, len(code)), make([]uint8, len(code))
	// The first round finds the functions that have no symbol, by the calls to them. The second then stops where a
	// function begins: the code before it ended with a call that does not return.
	for range 2 {
		clear(sizes)
		var todo, taken []place
		add := func(at uint64) {
			if at < uint64(len(code)) {
				isStart[at] = true
				todo = append(todo, place{at, start})
			}
		}
		for _, fn := range funcs {
			add(uint64(fn.Address) - addr)
		}
		for len(todo)+len(taken) > 0 {
			if len(todo) == 0 { // last: it can be a label inside a function without a symbol, which is then known already
				todo, taken = taken, nil
			}
			p := todo[len(todo)-1]
			todo = todo[:len(todo)-1]
			for p.at < uint64(len(code)) && sizes[p.at] == 0 && (!isStart[p.at] || p.f == start) {
				f, step, ok := follow(code, int(p.at), addr+p.at, p.f)
				if !ok {
					break
				}
				frames[p.at], sizes[p.at] = p.f, uint8(step.size)
				switch at := step.target - addr; {
				case step.target == 0 || at >= uint64(len(code)):
				case step.call:
					add(at)
				case step.taken && (inFunc[at] == 0 || isStart[at]):
					taken = append(taken, place{at, start})
				case step.taken && inFunc[at] != inFunc[p.at]:
				default:
					todo = append(todo, place{at, f})
				}
				if step.last {
					break
				}
				p.at, p.f = p.at+uint64(step.size), f
			}
		}
	}
	for at := 0; at < len(code); {
		if sizes[at] == 0 {
			at++
			continue
		}
		bb := sdtypes.BasicBlock{Start: addr + uint64(at)}
		for first := at; at < len(code) && sizes[at] != 0 && (at == first || !isStart[at]); at += int(sizes[at]) {
			bb.Deltas.Add(uint32(at-first), frames[at].unwindInfo(start.cfa == 0))
		}
		bb.End = addr + uint64(min(at, len(code)))
		out = append(out, bb)
	}
	return out
}

// unwindInfo is the frame as a stack delta, the same as unwind tables would give.
func (f codeFrame) unwindInfo(arm bool) sdtypes.UnwindInfo {
	info := sdtypes.UnwindInfo{BaseReg: support.UnwindRegSp, Param: f.cfa}
	switch {
	case f.cfa == unknownSP:
		info.BaseReg, info.Param = support.UnwindRegFp, f.base
	case f.cfa < 0 || !arm && f.cfa < 8: // above the return address: a new thread's first code, which nothing called
		return sdtypes.UnwindInfoStop
	}
	switch {
	case arm && f.ra == 0:
		info.AuxBaseReg = support.UnwindRegLr
	case arm:
		info.AuxBaseReg, info.AuxParam = support.UnwindRegCfa, -f.ra
		if f.fp == f.ra+8 {
			info.Flags = support.UnwindFlagFrame
		}
	case f.fp != 0:
		info.AuxBaseReg, info.AuxParam = support.UnwindRegCfa, -f.fp
	}
	return info
}

func followX86(code []byte, at int, pc uint64, f codeFrame) (codeFrame, codeStep, bool) {
	code = code[at:]
	if len(code) >= 4 && binary.LittleEndian.Uint32(code) == 0xfa1e0ff3 { // endbr64
		return f, codeStep{size: 4}, true
	}
	in, err := x86asm.Decode(code, 64)
	if err != nil {
		return f, codeStep{}, false
	}
	step := codeStep{size: in.Len}
	next := pc + uint64(in.Len)
	if rel, ok := in.Args[0].(x86asm.Rel); ok {
		step.target = next + uint64(int64(rel))
	}
	imm, isImm := in.Args[1].(x86asm.Imm)
	mem, isMem := in.Args[1].(x86asm.Mem)
	if in.Op == x86asm.LEA && isMem && mem.Base == x86asm.RIP { // a function that is called through a pointer, or data
		step.target, step.call = next+uint64(mem.Disp), true
	}
	switch {
	case in.Op == x86asm.PUSH || in.Op == x86asm.PUSHFQ:
		f.push(8)
		if in.Args[0] == x86asm.RBP && f.fp == 0 {
			f.fp = f.cfa
		}
	case in.Op == x86asm.POP || in.Op == x86asm.POPFQ:
		if in.Args[0] == x86asm.RBP && f.fp == f.cfa {
			f.fp, f.base = 0, 0
		}
		f.push(-8)
	case in.Op == x86asm.LEAVE && f.base != 0:
		f = codeFrame{cfa: f.base - 8}
	case in.Op == x86asm.CALL:
		step.call = true
	case in.Op == x86asm.RET || in.Op == x86asm.JMP || in.Op == x86asm.HLT || in.Op == x86asm.UD2:
		step.last = true
	case in.Op == x86asm.CMP || in.Op == x86asm.TEST:
	case in.Args[0] == x86asm.RBP:
		f.base = 0
		if in.Op == x86asm.MOV && in.Args[1] == x86asm.RSP && f.cfa != unknownSP {
			f.base = f.cfa
		}
	case in.Args[0] != x86asm.RSP:
	case in.Op == x86asm.SUB && isImm:
		f.push(int32(imm))
	case in.Op == x86asm.ADD && isImm:
		f.push(-int32(imm))
	case in.Op == x86asm.MOV && in.Args[1] == x86asm.RBP && f.base != 0:
		f.cfa = f.base
	case in.Op == x86asm.LEA && mem.Index == 0 && mem.Base == x86asm.RSP:
		f.push(-int32(mem.Disp))
	case in.Op == x86asm.LEA && mem.Index == 0 && mem.Base == x86asm.RBP && f.base != 0:
		f.cfa = f.base - int32(mem.Disp)
	default:
		f.cfa = unknownSP
	}
	return f, step, f.known()
}

func followARM(code []byte, at int, pc uint64, f codeFrame) (codeFrame, codeStep, bool) {
	if at+4 > len(code) {
		return f, codeStep{}, false
	}
	const sp, fp, lr = 31, 29, 30
	in, step := binary.LittleEndian.Uint32(code[at:]), codeStep{size: 4}
	rd, rn, rt2 := in&31, in>>5&31, in>>10&31
	// signed is the number of n bits at bit lo of the instruction
	signed := func(lo, n uint) int32 { return int32(in<<(32-lo-n)) >> (32 - n) }
	// access stores or loads registers at [SP + off].
	access := func(store bool, off int32, regs ...uint32) {
		for i, r := range regs {
			slot := f.cfa - off - int32(8*i)
			switch {
			case f.cfa == unknownSP:
			case r == lr && store:
				f.ra = slot
			case r == lr && slot == f.ra:
				f.ra = 0
			case r == fp && store:
				f.fp = slot
			case r == fp && slot == f.fp:
				f.fp, f.base = 0, 0
			}
		}
	}
	load := in&(1<<22) != 0
	switch {
	case in&0xfc000000 == 0x14000000: // b
		step.target, step.last = pc+uint64(int64(signed(0, 26))*4), true
	case in&0xfc000000 == 0x94000000: // bl
		step.target, step.call = pc+uint64(int64(signed(0, 26))*4), true
	case in&0xff000000 == 0x54000000 || in&0x7e000000 == 0x34000000: // b.cond, cbz, cbnz
		step.target = pc + uint64(int64(signed(5, 19))*4)
	case in&0x7e000000 == 0x36000000: // tbz, tbnz
		step.target = pc + uint64(int64(signed(5, 14))*4)
	case in&0xfffffc1f == 0xd65f0000 || in&0xfffffc1f == 0xd61f0000 || in&0xffe00000 == 0xd4200000 || in>>16 == 0: // ret, br, brk, udf
		step.last = true
	case in&0x9f000000 == 0x90000000 && at+8 <= len(code): // adrp, with the add of the low bits after it
		if add := binary.LittleEndian.Uint32(code[at+4:]); add&0xffc00000 == 0x91000000 && add>>5&31 == rd {
			page := int64(signed(5, 19))<<2 | int64(in>>29&3)
			step.target, step.taken = pc&^0xfff+uint64(page<<12)+uint64(add>>10&0xfff), true
		}
	case in&0x9f000000 == 0x10000000: // adr
		step.target, step.taken = pc+uint64(int64(signed(5, 19))<<2|int64(in>>29&3)), true
	case rn == sp && in&0xff800000 == 0xa9800000: // stp, ldp x, x, [sp, #n]!
		f.push(-signed(15, 7) * 8)
		access(!load, 0, rd, rt2)
	case rn == sp && in&0xff800000 == 0xa8800000: // stp, ldp x, x, [sp], #n
		access(!load, 0, rd, rt2)
		f.push(-signed(15, 7) * 8)
	case rn == sp && in&0xff800000 == 0xa9000000: // stp, ldp x, x, [sp, #n]
		access(!load, signed(15, 7)*8, rd, rt2)
	case rn == sp && in&0xfe800000 == 0x6c800000: // stp, ldp d, d that move SP
		f.push(-signed(15, 7) * 8)
	case rn == sp && in&0xfe800000 == 0xac800000: // stp, ldp q, q that move SP
		f.push(-signed(15, 7) * 16)
	case rn == sp && in&0xffa00c00 == 0xf8000c00: // str, ldr x, [sp, #n]!
		f.push(-signed(12, 9))
		access(!load, 0, rd)
	case rn == sp && in&0xffa00c00 == 0xf8000400: // str, ldr x, [sp], #n
		access(!load, 0, rd)
		f.push(-signed(12, 9))
	case rn == sp && in&0x3f200400 == 0x3c000400: // str, ldr of a vector register that move SP
		f.push(-signed(12, 9))
	case rn == sp && in&0xff800000 == 0xf9000000: // str, ldr x, [sp, #n]
		access(!load, int32(in>>10&0xfff)*8, rd)
	case in&0xbf800000 == 0x91000000: // add, sub with an immediate
		n := int32(in >> 10 & 0xfff)
		if in&(1<<22) != 0 {
			n <<= 12
		}
		if in&(1<<30) == 0 { // add
			n = -n
		}
		switch {
		case rd == sp && rn == sp:
			f.push(n)
		case rd == sp && rn == fp && f.base != 0:
			f.cfa = f.base + n
		case rd == sp:
			f.cfa = unknownSP
		case rd == fp && rn == sp && f.cfa != unknownSP:
			f.base = f.cfa + n
		case rd == fp:
			f.base = 0
		}
	case rd == sp && rn == sp && in&0xbfe00000 == 0x8b200000: // add, sub sp, sp, x: a frame too large for an immediate, or alloca
		n, ok := constantARM(code[:at], in>>16&31)
		if in&(1<<30) == 0 {
			n = -n
		}
		if f.push(n); !ok {
			f.cfa = unknownSP
		}
	case rd == sp && in&0xbfe00000 == 0x8b200000 || rd == sp && in&0x9f800000 == 0x92000000 && in>>29&3 != 3: // SP from another register, or aligned
		f.cfa = unknownSP
	}
	return f, step, f.known()
}

// constantARM returns the constant that one of the last instructions of code put into register r.
func constantARM(code []byte, r uint32) (n int32, ok bool) {
	for i := 1; i <= 8 && 4*i <= len(code); i++ {
		in := binary.LittleEndian.Uint32(code[len(code)-4*i:])
		if in&31 != r {
			continue
		}
		switch half := int32(in >> 5 & 0xffff); in &^ 0x1fffff {
		case 0xf2a00000: // movk x, #half, lsl #16
			n |= half << 16
		case 0xd2800000, 0x52800000: // mov x, #half
			return n | half, true
		default:
			return 0, false
		}
	}
	return 0, false
}
