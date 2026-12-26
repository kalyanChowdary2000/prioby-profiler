// Copyright The OpenTelemetry Authors
// SPDX-License-Identifier: Apache-2.0

package expression // import "go.opentelemetry.io/ebpf-profiler/asm/expression"

func Add(vs ...Expression) Expression {
	oss := make(operands, 0, len(vs)+1)
	v := uint64(0)
	for _, it := range vs {
		if o, ok := it.(*op); ok && o.typ == opAdd {
			for _, jit := range o.operands {
				if imm, immOk := jit.(*immediate); immOk {
					v += imm.Value
				} else {
					oss = append(oss, jit)
				}
			}
		} else {
			if imm, immOk := it.(*immediate); immOk {
				v += imm.Value
			} else {
				oss = append(oss, it)
			}
		}
	}
	if len(oss) == 0 {
		return Imm(v)
	}
	if v != 0 {
		oss = append(oss, Imm(v))
	}
	if len(oss) == 1 {
		return oss[0]
	}
	if len(oss) > 64 { // each "add rax, rax" of a program doubles them; no pattern has more than a few
		return Named("a sum of too many parts")
	}
	return newOp(opAdd, oss)
}
