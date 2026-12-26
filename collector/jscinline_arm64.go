package main

import (
	"encoding/binary"
	"math/bits"
)

func insn(code []byte, i int) uint32 { return binary.LittleEndian.Uint32(code[4*i:]) }

func isCall(code []byte) bool { return len(code) >= 4 && insn(code, 0)&0xfc000000 == 0x94000000 }

func entranceBefore(code []byte, at int, ftl bool) int {
	k := at / 4
	for b := k; b > max(-1, k-12); b-- {
		if 4*b+4 > len(code) {
			continue
		}
		if ftl && insn(code, b) == 0xa9bf43f0 || !ftl && b < k && (b == 0 || insn(code, b-1)&0xfc000000 == 0x14000000) { // stp x16, x16, [sp, -16]!; after a branch
			return 4 * b
		}
	}
	return at
}

// logical is the value of the bitmask immediate of an ORR.
func logical(x uint32) (uint32, bool) {
	n, r, s := x>>22&1, x>>16&63, x>>10&63
	l := bits.Len32(n<<6|^s&63) - 1
	if l < 1 {
		return 0, false
	}
	e := uint32(1) << l
	s, r = s&(e-1), r&(e-1)
	ones := uint64(1)<<(s+1) - 1
	v := (ones>>r | ones<<(e-r)) & (uint64(1)<<e - 1)
	for ; e < 64; e *= 2 {
		v |= v << e
	}
	return uint32(v), true
}

// scanCode64 finds the branches to exits, the stores of a call site (its number, an index of origins) and the loops.
func scanCode64(code []byte, lo uint64, exits []exit, origins []uint64) (found []exit, loops []span) {
	to := make(map[uint64]uint64, len(exits))
	for _, e := range exits {
		to[e.at] = e.origin
	}
	var val [32]uint32 // what a register was last set to
	var set [32]bool
	for i := range len(code) / 4 {
		x, pc := insn(code, i), lo+4*uint64(i)
		rd, branch := x&31, int64(0)
		switch {
		case x&0xff000010 == 0x54000000, x&0x7e000000 == 0x34000000: // b.cond; cbz, cbnz
			branch = int64(int32(x<<8) >> 13)
		case x&0x7e000000 == 0x36000000: // tbz, tbnz
			branch = int64(int32(x<<13) >> 18)
		case x&0xfc000000 == 0x14000000: // b
			branch = int64(int32(x<<6) >> 6)
		case x&0x7f800000 == 0x52800000: // movz
			val[rd], set[rd] = (x>>5&0xffff)<<(16*(x>>21&1)), true
		case x&0x7f800000 == 0x72800000: // movk
			s := 16 * (x >> 21 & 1)
			val[rd] = val[rd]&^(0xffff<<s) | (x>>5&0xffff)<<s
		case x&0x7f8003e0 == 0x320003e0: // mov, as orr with the zero register
			val[rd], set[rd] = logical(x)
		case x&0xffffffe0 == 0xb80243a0, x&0xffffffe0 == 0xb90027a0: // str w, [fp, 36]
			if site := val[rd]; rd == 31 || set[rd] {
				if rd == 31 {
					site = 0
				}
				if int(site) < len(origins) {
					found = append(found, exit{origins[site], pc})
				}
			}
		default:
			switch x >> 24 & 0x1f {
			case 0x10, 0x11, 0x0a, 0x0b, 0x12, 0x13:
				set[rd] = false
			}
		}
		if x&0xff000010 == 0x54000000 || x&0x7e000000 == 0x34000000 || x&0x7e000000 == 0x36000000 || x&0xfc000000 == 0x14000000 {
			t := pc + uint64(4*branch)
			if o, ok := to[t]; ok {
				found = append(found, exit{o, pc})
			} else if lo <= t && t <= pc {
				loops = append(loops, span{t, pc})
			}
		}
	}
	return found, loops
}

// Where native code enters JavaScript: add sp, sp, 16; blr x0; sub sp, sp, 16. The return address is enterRet into it, its call callLen long.
const (
	enterCode = "\xff\x43\x00\x91\x00\x00\x3f\xd6\xff\x43\x00\xd1"
	enterRet  = 8
	callLen   = 4
)

// callSize: a return address less this is in the call.
const callSize = 4
