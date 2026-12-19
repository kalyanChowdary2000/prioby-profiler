package main

import (
	"fmt"
	"os"
	"runtime"
	"strconv"
	"strings"
	"syscall"

	"github.com/cilium/ebpf/features"
)

// One line of the host report (prioby -check). A failed fatal check stops the collector at start.
type check struct {
	name, detail string
	ok, fatal    bool
}

// host is what the checks read, so the tests can fake it.
type host struct {
	osrelease, status, arch string
	exists                  func(string) bool
	pid1Self                bool // the collector is PID 1: it runs in its own PID namespace
	pidNested               bool // the host's PID namespace is not the kernel's first (kind, k3d, Docker in Docker)
	uprobeMulti             error
	kprobeWrite             error // opening tracefs kprobe_events for writing (-lock, -fileio, -in make kretprobes there)
}

func readHost() host {
	rel, _ := os.ReadFile("/proc/sys/kernel/osrelease")
	st, _ := os.ReadFile("/proc/self/status")
	return host{
		osrelease:   strings.TrimSpace(string(rel)),
		status:      string(st),
		arch:        runtime.GOARCH,
		exists:      func(p string) bool { _, err := os.Stat(p); return err == nil },
		pid1Self:    os.Getpid() == 1,
		pidNested:   nestedPIDNS(),
		uprobeMulti: features.HaveBPFLinkUprobeMulti(),
		kprobeWrite: kprobeEventsWritable(),
	}
}

// kprobeEventsWritable opens kprobe_events for appending and closes it, writing nothing (O_TRUNC would
// remove every kprobe event on the host). An LSM (AppArmor, SELinux) or a read-only mount fails here.
func kprobeEventsWritable() error {
	var err error
	for _, dir := range []string{"/sys/kernel/tracing", "/sys/kernel/debug/tracing"} {
		var f *os.File
		if f, err = os.OpenFile(dir+"/kprobe_events", os.O_WRONLY|os.O_APPEND, 0); err == nil {
			return f.Close()
		}
	}
	return err
}

// nestedPIDNS reports whether our PID namespace is not the kernel's first one (inode
// PROC_PID_INIT_INO): then the PIDs the kernel gives eBPF are not the ones in /proc.
func nestedPIDNS() bool {
	var st syscall.Stat_t
	return syscall.Stat("/proc/self/ns/pid", &st) == nil && st.Ino != 0xEFFFFFFC
}

// kernelVersion parses "6.8.0-45-generic" to 6, 8.
func kernelVersion(rel string) (int, int, bool) {
	f := strings.FieldsFunc(rel, func(r rune) bool { return r < '0' || r > '9' })
	if len(f) < 2 {
		return 0, 0, false
	}
	maj, e1 := strconv.Atoi(f[0])
	min, e2 := strconv.Atoi(f[1])
	return maj, min, e1 == nil && e2 == nil
}

const (
	capSysPtrace         = 19
	capSysAdmin          = 21
	capSysResource       = 24
	capSyslog            = 34
	capPerfmon           = 38
	capBPF               = 39
	capCheckpointRestore = 40
)

// hostChecks: what Prioby needs from the host (SECURITY.md, docs/install.md).
func hostChecks(h host, wantCalls bool) []check {
	var cs []check
	maj, min, ok := kernelVersion(h.osrelease)
	cs = append(cs, check{name: "kernel " + h.osrelease, fatal: true, ok: ok && (maj > 5 || maj == 5 && min >= 10),
		detail: "needs Linux 5.10 or newer"})
	cs = append(cs, check{name: "BTF (/sys/kernel/btf/vmlinux)", fatal: true, ok: h.exists("/sys/kernel/btf/vmlinux"),
		detail: "the kernel must be built with CONFIG_DEBUG_INFO_BTF=y (most distributions since 2021)"})
	cs = append(cs, check{name: "tracefs", fatal: true,
		ok:     h.exists("/sys/kernel/tracing/events") || h.exists("/sys/kernel/debug/tracing/events"),
		detail: "mount the host's /sys/kernel/debug (Docker: -v /sys/kernel/debug:/sys/kernel/debug)"})
	pidns := "host PID namespace"
	if h.pidNested {
		pidns += " (nested, as in kind: PIDs are translated)"
	}
	cs = append(cs, check{name: pidns, fatal: true, ok: !h.pid1Self,
		detail: "run with the host's PIDs (Docker: --pid=host; Kubernetes: hostPID: true), or no app is seen"})
	admin := hasCap(h.status, capSysAdmin)
	for _, c := range []struct {
		name        string
		bit         uint
		adminCovers bool
		fatal       bool
		withoutIt   string
	}{
		{"CAP_BPF", capBPF, true, true, "eBPF programs cannot load"},
		{"CAP_PERFMON", capPerfmon, true, true, "kernel probes cannot attach"},
		{"CAP_CHECKPOINT_RESTORE", capCheckpointRestore, true, true, "Java, .NET and Python frames would stay unnamed"},
		{"CAP_SYS_PTRACE", capSysPtrace, false, false, "other processes' memory cannot be read: runtime frames stay unnamed"},
		{"CAP_SYSLOG", capSyslog, false, false, "kernel symbol addresses are hidden"},
		{"CAP_SYS_RESOURCE", capSysResource, false, false, "the locked-memory limit cannot be raised on older kernels"},
	} {
		cs = append(cs, check{name: c.name, fatal: c.fatal, ok: hasCap(h.status, c.bit) || c.adminCovers && admin,
			detail: "add it (Docker: --cap-add " + strings.TrimPrefix(c.name, "CAP_") + "); without it " + c.withoutIt})
	}
	cs = append(cs, check{name: "architecture " + h.arch, ok: h.arch == "arm64",
		detail: "tested on arm64 only; amd64 builds but has not been run on a real host yet"})
	callsOK := h.uprobeMulti == nil
	d := "-calls needs uprobe_multi (Linux 6.6 or newer)"
	if !callsOK {
		d += fmt.Sprintf(": %v", h.uprobeMulti)
		if wantCalls {
			d += "; call counting is turned off"
		}
	}
	cs = append(cs, check{name: "uprobe_multi (for -calls)", ok: callsOK, detail: d})
	cs = append(cs, check{name: "schedstat (for -runq)", ok: h.exists("/proc/self/schedstat"),
		detail: "-runq reads the kernel's run-queue time, which needs CONFIG_SCHED_INFO=y"})
	cs = append(cs, check{name: "kernel 5.15+ (for -lock)", ok: ok && (maj > 5 || maj == 5 && min >= 15),
		detail: "-lock reads a thread's registers in eBPF (bpf_task_pt_regs, Linux 5.15); older kernels: -lock is skipped"})
	cs = append(cs, check{name: "kernel 6.4+ (for -runq)", ok: ok && (maj > 6 || maj == 6 && min >= 4),
		detail: "-runq keeps per-task state from a kprobe (Linux 6.4); older kernels: -runq is skipped"})
	d = "-lock, -fileio and -in add return probes there"
	if h.kprobeWrite != nil {
		d = fmt.Sprintf("%s, and cannot: %v (an AppArmor or SELinux profile, or a read-only /sys/kernel/debug, blocks it; those flags are then skipped)", d, h.kprobeWrite)
	}
	cs = append(cs, check{name: "tracefs kprobe_events writable", ok: h.kprobeWrite == nil, detail: d})
	return cs
}

// report prints the checks; it returns false if a fatal one failed.
func report(cs []check, print func(string)) bool {
	good := true
	for _, c := range cs {
		switch {
		case c.ok:
			print("ok    " + c.name)
		case c.fatal:
			good = false
			print("FAIL  " + c.name + ": " + c.detail)
		default:
			print("warn  " + c.name + ": " + c.detail)
		}
	}
	return good
}

// hasCap reports whether the CapEff line of a /proc/<pid>/status text has the capability bit set.
func hasCap(status string, bit uint) bool {
	for _, l := range strings.Split(status, "\n") {
		if v, ok := strings.CutPrefix(l, "CapEff:"); ok {
			n, err := strconv.ParseUint(strings.TrimSpace(v), 16, 64)
			return err == nil && n&(1<<bit) != 0
		}
	}
	return false
}
