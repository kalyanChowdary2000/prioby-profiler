package main

import "encoding/binary"

func rel32(code []byte, i int) int64 { return int64(int32(binary.LittleEndian.Uint32(code[i:]))) }

func isCall(code []byte) bool { return len(code) >= 5 && code[0] == 0xe8 }

// entranceBefore: the entrance sets the number of the exit, then jumps; at is behind the jump or at it.
func entranceBefore(code []byte, at int, ftl bool) int {
	jump := at
	if at >= 5 && code[at-5] == 0xe9 {
		jump = at - 5
	}
	for _, set := range []string{"\x68....", "\x6a.", "\x41\xbe....", "\x45\x31\xf6"} { // push imm; mov r14d, imm; xor r14d, r14d
		if from := jump - len(set); from >= 0 && code[from] == set[0] && (set[1] == '.' || code[from+1] == set[1]) {
			return from
		}
	}
	return at
}

// scanCode64 finds the branches to exits, the stores of a call site (its number, an index of origins) and the loops. The instructions
// are not decoded: a branch of the engine has always four bytes of distance, and that the four bytes of anything else lead to an exit
// is as good as impossible.
func scanCode64(code []byte, lo uint64, exits []exit, origins []uint64) (found []exit, loops []span) {
	to := make(map[uint64]uint64, len(exits))
	for _, e := range exits {
		to[e.at] = e.origin
	}
	for i := 0; i+7 <= len(code); i++ {
		n := 0 // bytes before the distance
		switch c := code[i]; {
		case c == 0xe9: // jmp
			n = 1
		case c == 0x0f && code[i+1]&0xf0 == 0x80: // jcc
			n = 2
		case c == 0xc7 && code[i+1] == 0x45 && code[i+2] == 0x24: // mov dword [rbp+36], imm32
			if site := binary.LittleEndian.Uint32(code[i+3:]); int(site) < len(origins) {
				found = append(found, exit{origins[site], lo + uint64(i)})
			}
		}
		if n == 0 {
			continue
		}
		pc := lo + uint64(i)
		t := pc + uint64(n+4) + uint64(rel32(code, i+n))
		if o, ok := to[t]; ok {
			found = append(found, exit{o, pc})
		} else if lo <= t && t <= pc {
			loops = append(loops, span{t, pc})
		}
	}
	return found, loops
}

// Where native code enters JavaScript: add rsp, 16; call rdi; sub rsp, 16. The return address is enterRet into it, its call callLen long.
const (
	enterCode = "\x48\x83\xc4\x10\xff\xd7\x48\x83\xec\x10"
	enterRet  = 6
	callLen   = 2
)

// callSize: a return address less this is in the call.
const callSize = 1
