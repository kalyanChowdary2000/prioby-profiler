package main

import (
	"errors"
	"io/fs"
	"regexp"
	"strings"
	"syscall"
	"testing"
)

func TestKernelVersion(t *testing.T) {
	for rel, want := range map[string][2]int{"6.8.0-45-generic": {6, 8}, "5.10.0": {5, 10}, "7.0.0-linuxkit": {7, 0}, "6.6.87.2-microsoft-standard-WSL2": {6, 6}} {
		maj, min, ok := kernelVersion(rel)
		if !ok || maj != want[0] || min != want[1] {
			t.Errorf("%s: got %d.%d %v", rel, maj, min, ok)
		}
	}
	if _, _, ok := kernelVersion("junk"); ok {
		t.Error("junk parsed")
	}
}

func every(string) bool { return true }

func reportLines(h host, use func(string) bool) (string, bool) {
	var out []string
	good := report(hostChecks(h, use), func(l string) { out = append(out, l) })
	return strings.Join(out, "\n"), good
}

func TestHostChecks(t *testing.T) {
	const all = "CapEff:\t000001ffffffffff\n"
	good := host{osrelease: "6.8.0", status: all, arch: "arm64", exists: func(string) bool { return true }}
	txt, ok := reportLines(good, every)
	if !ok || strings.Contains(txt, "warn") || strings.Contains(txt, "info") {
		t.Fatalf("good host:\n%s", txt)
	}

	// Old kernel, no BTF, own PID namespace, only CAP_SYS_ADMIN, nothing that newer kernels have.
	no := errors.New("not supported")
	bad := host{osrelease: "5.4.0", status: "CapEff:\t0000000000200000\n", arch: "amd64", pid1Self: true,
		exists: func(p string) bool { return p == "/sys/kernel/debug/tracing/events" }, uprobeMulti: no, lock: no, runq: no, memlock: syscall.EPERM,
		kprobeWrite: syscall.EROFS}
	txt, ok = reportLines(bad, every)
	if ok {
		t.Fatal("bad host passed")
	}
	for _, want := range []string{"FAIL  kernel 5.4.0", "FAIL  BTF", "ok    tracefs", "FAIL  host PID namespace",
		"ok    CAP_BPF", "ok    CAP_CHECKPOINT_RESTORE", "warn  CAP_SYS_PTRACE", "FAIL  CAP_SYSLOG", "FAIL  CAP_SYS_RESOURCE", "warn  CAP_DAC_READ_SEARCH",
		"ok    architecture amd64",
		"warn  Go's gRPC and HTTP calls under the function that makes them (-net): they show under Go's own connection goroutines: needs Linux 6.6",
		"warn  lock waits (-lock): not measured: needs Linux 5.15", "warn  waits for a CPU (-runq): not measured: needs Linux 6.4",
		"warn  file reads and writes (-fileio): not measured: no return probes: read-only file system: mount the host's /sys/kernel/debug"} {
		if !strings.Contains(txt, want) {
			t.Errorf("missing %q in:\n%s", want, txt)
		}
	}
	// docs/install.md's docker run: Docker's own capabilities, with DAC_OVERRIDE, and the six.
	good.status = "CapEff:\t000001c4a90c25fb\n"
	if txt, ok = reportLines(good, every); !ok || strings.Contains(txt, "warn") {
		t.Errorf("docker run without --cap-drop:\n%s", txt)
	}
	// Without SYS_ADMIN, CHECKPOINT_RESTORE is required.
	txt, _ = reportLines(host{osrelease: "6.8", status: "CapEff:\t0000000000000000\n", exists: func(string) bool { return true }}, every)
	if !strings.Contains(txt, "FAIL  CAP_CHECKPOINT_RESTORE") {
		t.Errorf("no caps: %s", txt)
	}
}

// What only a flag that is not given needs is no warning, and what the collector cannot do is said for the flags that are.
func TestHostChecksByFlag(t *testing.T) {
	ubuntu := host{osrelease: "7.0.0-34-generic", status: "CapEff:\t000001c401080004\n", arch: "arm64", exists: func(string) bool { return true },
		profile: "docker-default (enforce)", outside: &fs.PathError{Op: "readlink", Path: "/proc/1/exe", Err: syscall.EACCES}, kprobeWrite: syscall.EACCES}
	txt, ok := reportLines(ubuntu, func(f string) bool { return f == "net" || f == "fsync" })
	warns := regexp.MustCompile("(?m)^(warn|FAIL) .*$").FindAllString(txt, -1)
	if !ok || len(warns) != 2 || !strings.Contains(warns[0], "docker-default (enforce) hides those programs: run prioby without its security profile (Docker: security_opt apparmor=unconfined") || !strings.Contains(warns[1], "disk waits of many threads at once (-fsync)") ||
		!strings.Contains(txt, "\ninfo  lock waits (-lock): not measured") || !strings.Contains(txt, "\nok    Go channel waits (-chan)") {
		t.Errorf("Docker on Ubuntu, -net -fsync: %q in:\n%s", warns, txt)
	}
	kind := host{osrelease: "7.0", status: "CapEff:\t000001ffffffffff\n", arch: "arm64", exists: func(string) bool { return true }, pidNested: true}
	if txt, _ = reportLines(kind, every); !strings.Contains(txt, "warn  Go channel waits (-chan): not measured: not possible where the node's PIDs") || !strings.Contains(txt, "ok    call counts (-calls)") {
		t.Errorf("kind:\n%s", txt)
	}
	kind.exists = func(p string) bool { return p == "/sys/kernel/btf/vmlinux" } // k3d: nothing mounts debugfs in the node
	if txt, ok = reportLines(kind, every); ok || !strings.Contains(txt, "FAIL  tracefs: ") || !strings.Contains(txt, "docker exec <node> mount -t debugfs") {
		t.Errorf("k3d:\n%s", txt)
	}
}

// Debian's kernels, and Ubuntu's before February 2026, refuse perf events to CAP_PERFMON.
func TestHostChecksPerfEvents(t *testing.T) {
	h := host{osrelease: "6.1.0-59-amd64", status: "CapEff:\t000001c401080004\n", arch: "amd64", exists: func(string) bool { return true }, perf: syscall.EACCES, paranoid: 3}
	if txt, ok := reportLines(h, every); ok || strings.Count(txt, "FAIL") != 1 || !strings.Contains(txt, "kernel.perf_event_paranoid is 3. On the host: echo kernel.perf_event_paranoid=2 | sudo tee") {
		t.Errorf("Debian:\n%s", txt)
	}
	seccomp := h
	seccomp.perf = syscall.EPERM
	h.paranoid = 2
	for _, h := range []host{h, seccomp} {
		if txt, ok := reportLines(h, every); ok || !strings.Contains(txt, "FAIL  perf events, for CPU samples and kernel probes: a seccomp profile or SELinux refuses them") {
			t.Errorf("%v with %d:\n%s", h.perf, h.paranoid, txt)
		}
	}
	h.perf = syscall.ENODEV // no CPU 0
	if txt, ok := reportLines(h, every); !ok {
		t.Errorf("no CPU 0:\n%s", txt)
	}
	h.status, h.perf = "CapEff:\t0000018401080004\n", syscall.EACCES // the missing capability is what to say
	if txt, ok := reportLines(h, every); ok || !strings.Contains(txt, "FAIL  CAP_PERFMON") || strings.Contains(txt, "perf events") {
		t.Errorf("without CAP_PERFMON:\n%s", txt)
	}
}

func TestValidate(t *testing.T) {
	calls, err := validate("http://parca:7070", " main.scoreOrders, score_orders ", 10e9)
	if err != nil || len(calls) != 2 || calls[0] != "main.scoreOrders" || calls[1] != "score_orders" {
		t.Fatalf("got %v %v", calls, err)
	}
	for _, c := range []struct {
		server, calls string
		every         int64
	}{{"parca:7070", "", 10e9}, {"ftp://x", "", 10e9}, {"http://", "", 10e9}, {"http://p:7070", "", 1e8}, {"http://p:7070", "a,,b", 10e9}, {"http://p:7070", "a b", 10e9}} {
		if _, err := validate(c.server, c.calls, timeDur(c.every)); err == nil {
			t.Errorf("accepted %+v", c)
		}
	}
}
