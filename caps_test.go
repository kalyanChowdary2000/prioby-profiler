package main

import "testing"

func TestHasCap(t *testing.T) {
	// 0x10000200000: bits 21 (SYS_ADMIN) and 40 (CHECKPOINT_RESTORE).
	st := "Name:\tfwcollector\nCapInh:\t0000000000000000\nCapEff:\t0000010000200000\n"
	if !hasCap(st, capCheckpointRestore) || !hasCap(st, capSysAdmin) || hasCap(st, 19) {
		t.Fatal("wrong bits from CapEff")
	}
	if hasCap("CapEff:\tzz\n", 0) || hasCap("Name:\tx\n", 0) {
		t.Fatal("bad or missing CapEff must be false")
	}
}
