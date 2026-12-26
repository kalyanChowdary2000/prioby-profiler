package expression // Prioby's own test: what it changed in this package, so that the next import of upstream keeps it.

import "testing"

// Each "add rax, rax" of a program doubles the parts of the sum in rax: 30 of them took all memory.
func TestSumStaysSmall(t *testing.T) {
	v := Named("rax")
	for range 1000 {
		v = Add(v, v)
	}
	if o, ok := v.(*op); ok && len(o.operands) > 64 {
		t.Errorf("%d parts", len(o.operands))
	}
}
