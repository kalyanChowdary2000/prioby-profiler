package main

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/cilium/ebpf"
	"github.com/cilium/ebpf/asm"
	"github.com/cilium/ebpf/features"
	"golang.org/x/sys/unix"
)

// One line of the host report (prioby -check), or of what does not work now (/status). A failed fatal check stops the
// collector at start.
type check struct {
	name, detail string
	ok, fatal    bool
	info         bool   // nothing is missing: a fact, or what a flag that is not given would need
	part         string // what the collector does not start when it fails
}

// host is what the checks read, so the tests can fake it.
type host struct {
	osrelease, status, arch string
	exists                  func(string) bool
	pid1Self                bool   // the collector is PID 1: it runs in its own PID namespace
	pidNested               bool   // the host's PID namespace is not the kernel's first (kind, k3d, Docker in Docker)
	profile                 string // the AppArmor or SELinux profile the collector runs under; "": none
	outside                 error  // reading a process outside that profile
	memlock                 error  // raising the locked-memory limit
	perf                    error  // opening a perf event, which every probe and the CPU samples need
	paranoid                int    // kernel.perf_event_paranoid
	uprobeMulti, lock, runq error  // what the kernel lacks for Go calls and -calls, -lock, -runq
	kprobeWrite             error  // opening tracefs kprobe_events for writing (return probes with room for many threads)
}

func readHost() host {
	rel, _ := os.ReadFile("/proc/sys/kernel/osrelease")
	st, _ := os.ReadFile("/proc/self/status")
	lsm, _ := os.ReadFile("/proc/self/attr/current")
	_, outside := os.Readlink("/proc/1/exe")
	par, _ := os.ReadFile("/proc/sys/kernel/perf_event_paranoid")
	paranoid, _ := strconv.Atoi(strings.TrimSpace(string(par)))
	h := host{
		osrelease: strings.TrimSpace(string(rel)),
		status:    string(st),
		arch:      runtime.GOARCH,
		exists:    func(p string) bool { _, err := os.Stat(p); return err == nil },
		pid1Self:  os.Getpid() == 1,
		pidNested: nestedPIDNS(),
		profile:   strings.TrimRight(string(lsm), "\n\x00"),
		outside:   outside,
		// first: before 5.11 the kernel charges every eBPF map to it, and the profiler raises it on every kernel
		memlock:     unix.Setrlimit(unix.RLIMIT_MEMLOCK, &unix.Rlimit{Cur: unix.RLIM_INFINITY, Max: unix.RLIM_INFINITY}),
		perf:        openPerf(),
		paranoid:    paranoid,
		uprobeMulti: features.HaveBPFLinkUprobeMulti(),
		lock:        features.HaveProgramHelper(ebpf.Kprobe, asm.FnTaskPtRegs),
		runq:        features.HaveProgramHelper(ebpf.Kprobe, asm.FnTaskStorageGet),
		kprobeWrite: kprobeEventsWritable(),
	}
	if h.runq == nil && !h.exists("/proc/self/schedstat") {
		h.runq = errors.New("CONFIG_SCHED_INFO=y")
	}
	return h
}

// openPerf opens a perf event of every process on CPU 0 and closes it.
func openPerf() error {
	fd, err := unix.PerfEventOpen(&unix.PerfEventAttr{Type: unix.PERF_TYPE_SOFTWARE, Config: unix.PERF_COUNT_SW_CPU_CLOCK}, -1, 0, -1, unix.PERF_FLAG_FD_CLOEXEC)
	if err != nil {
		return err
	}
	return unix.Close(fd)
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

// pidNS is the inode of our PID namespace if it is not the kernel's first one (PROC_PID_INIT_INO): then the PIDs
// the kernel gives eBPF are not the ones in /proc (bpf/pid.h). Else 0.
func pidNS() uint32 {
	var st syscall.Stat_t
	if syscall.Stat("/proc/self/ns/pid", &st) != nil || st.Ino == 0xEFFFFFFC {
		return 0
	}
	return uint32(st.Ino)
}

func nestedPIDNS() bool { return pidNS() != 0 }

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
	capDACOverride       = 1
	capDACReadSearch     = 2
	capSysPtrace         = 19
	capSysAdmin          = 21
	capSyslog            = 34
	capPerfmon           = 38
	capBPF               = 39
	capCheckpointRestore = 40
)

// unconfined: Docker and Kubernetes give every container a profile on hosts with AppArmor (Ubuntu, Debian).
const unconfined = "run prioby without its security profile (Docker: security_opt apparmor=unconfined; Kubernetes: appArmorProfile type Unconfined)"

// hostChecks: what Prioby needs from the host (SECURITY.md, docs/install.md), in order, for the flags in use. What another
// flag would need is there as info.
func hostChecks(h host, use func(flag string) bool) []check {
	var cs []check
	maj, min, ok := kernelVersion(h.osrelease)
	cs = append(cs, check{name: "kernel " + h.osrelease, fatal: true, ok: ok && (maj > 5 || maj == 5 && min >= 10),
		detail: "needs Linux 5.10 or newer"})
	cs = append(cs, check{name: "BTF (/sys/kernel/btf/vmlinux)", fatal: true, ok: h.exists("/sys/kernel/btf/vmlinux"),
		detail: "the kernel must be built with CONFIG_DEBUG_INFO_BTF=y (most distributions since 2021)"})
	tracefs := "mount the host's /sys/kernel/debug (Docker: -v /sys/kernel/debug:/sys/kernel/debug)"
	if h.pidNested {
		tracefs += "; if that is mounted, the node itself has none (k3d): docker exec <node> mount -t debugfs none /sys/kernel/debug"
	}
	cs = append(cs, check{name: "tracefs", fatal: true,
		ok: h.exists("/sys/kernel/tracing/events") || h.exists("/sys/kernel/debug/tracing/events"), detail: tracefs})
	pidns := "host PID namespace"
	if h.pidNested {
		pidns += " (nested, as in kind: PIDs are translated)"
	}
	cs = append(cs, check{name: pidns, fatal: true, ok: !h.pid1Self,
		detail: "run with the host's PIDs (Docker: --pid=host; Kubernetes: hostPID: true), or no app is seen"})
	admin, ptrace := hasCap(h.status, capSysAdmin), hasCap(h.status, capSysPtrace)
	perfmon := admin || hasCap(h.status, capPerfmon)
	for _, c := range []struct {
		name      string
		ok, fatal bool
		withoutIt string
	}{
		{"CAP_BPF", admin || hasCap(h.status, capBPF), true, "eBPF programs cannot load"},
		{"CAP_PERFMON", perfmon, true, "kernel probes cannot attach"},
		{"CAP_CHECKPOINT_RESTORE", admin || hasCap(h.status, capCheckpointRestore), true, "Java, .NET and Python frames would stay unnamed"},
		{"CAP_SYSLOG", hasCap(h.status, capSyslog), true, "the kernel hides where its functions are, and the profiler does not start"},
		{"CAP_SYS_RESOURCE", h.memlock == nil, true, "the limit on locked memory cannot be raised, and eBPF programs do not load"},
		{"CAP_SYS_PTRACE", ptrace, false, "other processes cannot be read: functions have no names, and Go calls are not timed"},
		{"CAP_DAC_READ_SEARCH", hasCap(h.status, capDACReadSearch) || hasCap(h.status, capDACOverride), false, "programs in folders that only their own user may read have no function names"},
	} {
		cs = append(cs, check{name: c.name, fatal: c.fatal, ok: c.ok,
			detail: "add it (Docker: --cap-add " + strings.TrimPrefix(c.name, "CAP_") + "); without it " + c.withoutIt})
	}
	if perfmon { // without it no kernel opens one
		refused := "a seccomp profile or SELinux refuses them"
		if h.paranoid > 2 && !errors.Is(h.perf, unix.EPERM) { // Debian's kernels, and Ubuntu's before February 2026, then want CAP_SYS_ADMIN and say EACCES; seccomp says EPERM
			refused = fmt.Sprintf("this kernel refuses them, because kernel.perf_event_paranoid is %d. On the host: echo kernel.perf_event_paranoid=2 | sudo tee /etc/sysctl.d/99-prioby.conf && sudo sysctl -p /etc/sysctl.d/99-prioby.conf", h.paranoid)
		}
		cs = append(cs, check{name: "perf events, for CPU samples and kernel probes", fatal: true, ok: !errors.Is(h.perf, fs.ErrPermission), detail: refused})
	}
	if ptrace { // without it nothing outside can be read, whatever the profile
		cs = append(cs, check{name: "programs outside prioby's own security profile", ok: !errors.Is(h.outside, fs.ErrPermission),
			detail: "on the host itself and in containers with another profile or none, functions have no names and Go calls are not timed: " + h.profile + " hides those programs: " + unconfined})
	}
	cs = append(cs, check{name: "architecture " + h.arch, ok: true})

	const need = "needs Linux "
	uprobes := h.uprobeMulti
	if uprobes != nil {
		uprobes = fmt.Errorf(need+"6.6 or newer (uprobe_multi): %w", uprobes)
	} else if h.pidNested { // its events carry the kernel's PIDs, which /proc here does not show: calls would be lost or mislabelled
		uprobes = errors.New("not possible where the node's PIDs are not the kernel's own (kind, k3d, Docker in Docker)")
	}
	calls := h.uprobeMulti
	if calls != nil {
		calls = uprobes
	}
	lock, runq, room := h.lock, h.runq, h.kprobeWrite
	if room != nil {
		fix := "mount the host's /sys/kernel/debug, not read-only"
		if errors.Is(room, fs.ErrPermission) {
			fix = unconfined
		}
		room = fmt.Errorf("no return probes: %w: %s", room, fix)
	}
	if lock != nil {
		lock = fmt.Errorf(need+"5.15 or newer (bpf_task_pt_regs): %w", lock)
	} else {
		lock = room
	}
	if runq != nil {
		runq = fmt.Errorf(need+"6.4 or newer (bpf_task_storage_get in a kprobe) with CONFIG_SCHED_INFO=y: %w", runq)
	}
	few := max(10, 2*runtime.NumCPU()) // the kernel's room without tracefs
	for _, c := range []struct {
		flag, what string
		err        error
		part       string
		without    string
	}{
		{"net", "Go's gRPC and HTTP calls under the function that makes them", uprobes, partGo, "they show under Go's own connection goroutines"},
		{"fsync", "disk waits of many threads at once", room, "", fmt.Sprintf("only about %d threads in fsync at once are timed, the others are counted as lost", few)},
		{"unix", "calls over Unix sockets of many threads at once", room, "", fmt.Sprintf("only about %d threads that wait for an answer at once are timed", few)},
		{"lock", "lock waits", lock, partLock, "not measured"},
		{"lock", "waits for Go's sync.Mutex and RWMutex", uprobes, partGo, "not measured"},
		{"fileio", "file reads and writes", room, partFileio, "not measured"},
		{"runq", "waits for a CPU", runq, partRunq, "not measured"},
		{"chan", "Go channel waits", uprobes, partGo, "not measured"},
		{"gc", "Go's GC pauses", uprobes, partGo, "not measured"},
		{"calls", "call counts", calls, partCalls, "not counted"},
	} {
		k := check{name: c.what + " (-" + c.flag + ")", ok: c.err == nil, info: !use(c.flag), part: c.part}
		if c.err != nil {
			k.detail = c.without + ": " + c.err.Error()
		}
		cs = append(cs, k)
	}
	return cs
}

// measures: what a probe measures, by its sample type, in the words of hostChecks.
var measures = map[string]string{"net_wait": "network calls (-net)", "fsync_wait": "disk waits (-fsync)", "lock_wait": "lock waits (-lock)",
	"fileio_wait": "file reads and writes (-fileio)", "runq_wait": "waits for a CPU (-runq)", "offcpu_wait": "waits off the CPU (-off-cpu)", "request_time": "incoming requests (-in)"}

// The parts that hostChecks can find impossible here.
const partGo, partLock, partFileio, partRunq, partCalls = "go", "lock", "fileio", "runq", "calls"

// report prints the checks; it returns false if a fatal one failed.
func report(cs []check, print func(string)) bool {
	good := true
	for _, c := range cs {
		switch {
		case c.ok:
			print("ok    " + c.name)
		case c.info:
			print("info  " + c.name + ": " + c.detail)
		case c.fatal:
			good = false
			print("FAIL  " + c.name + ": " + c.detail)
		default:
			print("warn  " + c.name + ": " + c.detail)
		}
	}
	return good
}

// runningLines is what the collector that runs here (-metrics) says of itself now: whether it writes, and what does not work.
// The checks in cs have been printed.
func runningLines(ctx context.Context, cs []check) []string {
	for _, a := range []string{"localhost:9464", "prioby:9464"} { // this pod or host; the Compose file's service
		var st struct {
			Version, Node string
			LastWrite     int64
			Checks        []checkJSON
		}
		actx, cancel := context.WithTimeout(ctx, 3*time.Second)
		err := getJSON(actx, httpClient, "http://"+a+"/status", "", &st)
		cancel()
		if err != nil || st.Version == "" {
			continue
		}
		wrote := "has written nothing yet"
		if st.LastWrite > 0 {
			wrote = fmt.Sprintf("wrote to Parca %d s ago", time.Now().Unix()-st.LastWrite)
		}
		out := []string{fmt.Sprintf("info  running collector (%s, prioby %s, node %s): %s", a, st.Version, st.Node, wrote)}
		for _, c := range st.Checks {
			if c.Status != "ok" && !slices.ContainsFunc(cs, func(k check) bool { return k.name == c.Name }) {
				out = append(out, "warn  running collector: "+c.Name+": "+c.Detail)
			}
		}
		return out
	}
	return []string{"info  running collector: none answers at localhost:9464 or prioby:9464 (-metrics)"}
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
