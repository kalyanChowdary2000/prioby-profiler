package main

import (
	"os/exec"
	"path/filepath"
	"runtime"
	"testing"
)

// TestProbesNative runs the probes' own C code against scenarios of what apps and their peers do (bpf/native): as normal
// programs, with stand-ins for the kernel. What only a kernel can tell (the verifier, the hooks) is scripts/bpf-smoke.sh's part.
func TestProbesNative(t *testing.T) {
	cc, err := exec.LookPath("clang")
	if err != nil {
		t.Skip("no clang")
	}
	arch := map[string]string{"amd64": "x86", "arm64": "arm64"}[runtime.GOARCH]
	for _, probe := range []string{"net", "in", "waits"} {
		t.Run(probe, func(t *testing.T) {
			t.Parallel()
			bin := filepath.Join(t.TempDir(), probe)
			if out, err := exec.Command(cc, "-O1", "-w", "-fsanitize=undefined", "-fsanitize-trap=undefined", "-fno-sanitize=alignment", "-DBPF_NO_KFUNC_PROTOTYPES",
				"-D__TARGET_ARCH_"+arch, "-Ibpf/native", "-Ibpf", "-o", bin, "bpf/native/"+probe+".c").CombinedOutput(); err != nil {
				t.Fatalf("%v\n%s", err, out)
			}
			if out, err := exec.Command(bin).CombinedOutput(); err != nil {
				t.Errorf("%v\n%s", err, out)
			}
		})
	}
}
