package main

import (
	"errors"
	"strings"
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

func TestHostChecks(t *testing.T) {
	all := "CapEff:\t000001ffffffffff\n"
	good := host{osrelease: "6.8.0", status: all, arch: "arm64", exists: func(string) bool { return true }}
	var out []string
	if !report(hostChecks(good, true), func(l string) { out = append(out, l) }) {
		t.Fatalf("good host failed: %v", out)
	}
	for _, l := range out {
		if !strings.HasPrefix(l, "ok") {
			t.Errorf("good host: %s", l)
		}
	}

	// Old kernel, no BTF, own PID namespace, only CAP_SYS_ADMIN, no uprobe_multi.
	bad := host{osrelease: "5.4.0", status: "CapEff:\t0000000000200000\n", arch: "amd64", pid1Self: true,
		exists: func(p string) bool { return p == "/sys/kernel/debug/tracing/events" }, uprobeMulti: errors.New("not supported"),
		kprobeWrite: errors.New("permission denied")}
	out = nil
	if report(hostChecks(bad, true), func(l string) { out = append(out, l) }) {
		t.Fatal("bad host passed")
	}
	txt := strings.Join(out, "\n")
	for _, want := range []string{"FAIL  kernel 5.4.0", "FAIL  BTF", "ok    tracefs", "FAIL  host PID namespace",
		"ok    CAP_BPF", "ok    CAP_CHECKPOINT_RESTORE", "warn  CAP_SYS_PTRACE", "warn  architecture amd64", "call counting is turned off", "warn  schedstat",
		"warn  kernel 5.15+ (for -lock)", "warn  kernel 6.4+ (for -runq)", "warn  tracefs kprobe_events writable: -lock, -fileio and -in add return probes there, and cannot: permission denied"} {
		if !strings.Contains(txt, want) {
			t.Errorf("missing %q in:\n%s", want, txt)
		}
	}
	// Without SYS_ADMIN, CHECKPOINT_RESTORE is required.
	out = nil
	report(hostChecks(host{osrelease: "6.8", status: "CapEff:\t0000000000000000\n", exists: func(string) bool { return true }}, false), func(l string) { out = append(out, l) })
	if txt := strings.Join(out, "\n"); !strings.Contains(txt, "FAIL  CAP_CHECKPOINT_RESTORE") {
		t.Errorf("no caps: %s", txt)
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

func TestKernelMinimumsPerFlag(t *testing.T) {
	for rel, want := range map[string]string{"5.10.0": "warn warn", "5.15.0": "ok warn", "6.1.0": "ok warn", "6.4.0": "ok ok", "7.0": "ok ok"} {
		var lock, runq string
		for _, c := range hostChecks(host{osrelease: rel, exists: func(string) bool { return true }}, false) {
			v := map[bool]string{true: "ok", false: "warn"}[c.ok]
			switch c.name {
			case "kernel 5.15+ (for -lock)":
				lock = v
			case "kernel 6.4+ (for -runq)":
				runq = v
			}
		}
		if got := lock + " " + runq; got != want {
			t.Errorf("%s: -lock, -runq %s, want %s", rel, got, want)
		}
	}
}
