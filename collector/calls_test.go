package main

import (
	"io"
	"maps"
	"os"
	"os/exec"
	"slices"
	"testing"
	"time"

	"github.com/cilium/ebpf/link"

	"go.opentelemetry.io/ebpf-profiler/libpf"
)

func TestSymbolMatches(t *testing.T) {
	for _, c := range []struct {
		sym, name string
		want      bool
	}{
		{"main.scoreOrders", "main.scoreOrders", true},             // Go
		{"main.scoreOrders.deferwrap1", "main.scoreOrders", false}, // Go closure
		{"_RNvCsgaqmX6HDRaF_7tm_rust6handle", "handle", true},      // Rust v0 (tm-rust release build)
		{"_RNvCsgaqmX6HDRaF_7tm_rust10reply_json", "reply_json", true},
		{"_RNvCsgaqmX6HDRaF_7tm_rust10reply_json", "json", false},
		{"_RNvCsgaqmX6HDRaF_7tm_rust6handle.llvm.5709984615533104110", "handle", true},
		{"_ZN7tm_rust12score_orders17h0123456789abcdefE", "score_orders", true}, // Rust legacy
		{"_ZN7tm_rust12score_orders17h0123456789abcdefE", "orders", false},
		{"_RINvCs6PDbgKHWx1x_5tokio8block_onNCNvCsgaqmX6HDRaF_7tm_rust19list_products_async0EB17_", "list_products_async", false}, // generic
		{"score_orders", "score_orders", true},                                                                                    // C
	} {
		if got := symbolMatches(c.sym, c.name); got != c.want {
			t.Errorf("symbolMatches(%q, %q) = %v", c.sym, c.name, got)
		}
	}
}

// A look at one program says nothing about the others: with -flush 10m the last look at all of them is that old.
func TestScanOfOneProgram(t *testing.T) {
	old := time.Now().Add(-exeKept - time.Minute)
	c := &callCounter{links: map[string]link.Link{}, at: map[string][]probeAt{}, seen: map[string]time.Time{"1:1": old}}
	g := &grpcProbe{seen: map[string]time.Time{"1:1": old}, procs: map[uint32]grpcProc{1: {id: "1:1"}}}
	c.scan("0") // no such process
	g.scan("0")
	if len(c.seen) != 1 || len(g.seen) != 1 || len(g.procs) != 1 {
		t.Errorf("it let go of the others: %v, %v, %v", c.seen, g.seen, g.procs)
	}
	if c.scan(); c.seen["1:1"] == old {
		t.Error("a file that no process runs is kept")
	}
}

// What is known of a file stays for its next process, what is for a process that has ended does not.
func TestLetGo(t *testing.T) {
	now := time.Now()
	old := now.Add(-exeKept - time.Second)
	links := map[string]link.Link{"a": nil, "b": nil, "pid 1, c": nil, "pid 2, c": nil, "pid 3, d": nil}
	seen := map[string]time.Time{"a": now.Add(-time.Minute), "b": old, "c": now, "d": old}
	gone := letGo(links, seen, map[string]bool{"pid 1, c": true}, now)
	probed, files := slices.Sorted(maps.Keys(links)), slices.Sorted(maps.Keys(seen))
	if len(gone) != 3 || !slices.Equal(probed, []string{"a", "pid 1, c"}) || !slices.Equal(files, []string{"a", "c"}) {
		t.Errorf("%d let go, left are %v and %v", len(gone), probed, files)
	}
}

func TestCallDeltas(t *testing.T) {
	a, b, c, d := callKey{1, 0}, callKey{1, 1}, callKey{2, 0}, callKey{3, 0}
	last := map[callKey]uint64{a: 10, b: 5, c: 100, d: 7}
	now := map[callKey]uint64{a: 15, b: 5, c: 3, {4, 0}: 2} // a grew, b no calls, c evicted and counted again, d gone, new key
	got := callDeltas(last, now)
	want := map[callKey]uint64{a: 5, c: 3, {4, 0}: 2}
	if len(got) != len(want) {
		t.Fatalf("got %v, want %v", got, want)
	}
	for k, v := range want {
		if got[k] != v {
			t.Errorf("%v: got %d, want %d", k, got[k], v)
		}
	}
	if len(callDeltas(nil, map[callKey]uint64{a: 0})) != 0 {
		t.Error("a zero count is not a call")
	}
}

func TestProcCacheKeepsExitedProcess(t *testing.T) {
	c := newProcCache()
	self := uint32(os.Getpid())
	c.warm(self)
	if k := c.key(self); k.Comm == "" || k.PID != int64(self) {
		t.Fatalf("own process: %+v", k)
	}
	const gone = 1 << 30 // above pid_max: never a live process
	c.m[gone] = seriesKey{Comm: "worker", Container: "abc", PID: gone}
	if k := c.key(gone); k.Comm != "worker" || k.Container != "abc" {
		t.Fatalf("exited before the flush: %+v", k)
	}
	c.forget()
	if k := c.key(gone); k.Comm != "worker" {
		t.Fatal("forgotten at the first flush: a call of its last seconds may be counted at the next one")
	}
	c.forget()
	if _, ok := c.m[gone]; ok || len(c.gone) != 0 {
		t.Fatal("kept after the second flush")
	}
	if _, ok := c.m[self]; !ok {
		t.Fatal("a live process forgotten")
	}
}

// The last call of a process that exits, when its stack does not come: it is counted a flush later, still under the process's name.
func TestLastCallOfExitedProcess(t *testing.T) {
	defer func(old *procCache) { procs = old }(procs)
	procs = newProcCache()
	cmd := exec.Command("sleep", "60")
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	pid := uint32(cmd.Process.Pid)
	for i := 0; i < 500 && procKey(pid).Comm != "sleep"; i++ {
		time.Sleep(10 * time.Millisecond)
	}
	r := newTraceReporter(0)
	r.onDur(1, netEvent{dur: 1e6, pid: pid, dport: 5432}, false)
	_ = cmd.Process.Kill()
	_ = cmd.Wait()
	now := time.Now()
	flush := func(after time.Duration) []series {
		for _, e := range r.j.settle(now.Add(after), false, func(bool) map[uint64]bool { return nil }) {
			r.unwoundNot(e)
		}
		defer procs.forget()
		return r.net.flush(now, after)
	}
	if ss := flush(time.Second); len(ss) != 0 {
		t.Fatalf("counted before its stack could come: %v", ss[0].labels)
	}
	if ss := flush(11 * time.Second); len(ss) != 1 || ss[0].labels["comm"] != "sleep" {
		t.Errorf("want one series of sleep: %v", ss)
	}
}

// A start script whose last line is exec: from then on the process has the name of the program, not the shell's.
func TestProcCacheExec(t *testing.T) {
	cmd := exec.Command("sh", "-c", "read line; exec sleep 60")
	in, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer cmd.Process.Kill()
	pid := uint32(cmd.Process.Pid)
	named := func(want string) {
		t.Helper()
		for i := 0; i < 500 && procKey(pid).Comm != want; i++ {
			time.Sleep(10 * time.Millisecond)
		}
	}
	named("sh")
	c := newProcCache()
	sh, sleep := libpf.Intern("/bin/sh"), libpf.Intern("/bin/sleep")
	got := []string{c.runs(pid, libpf.NullString).Comm, c.runs(pid, sh).Comm}
	_, _ = io.WriteString(in, "go\n")
	named("sleep")
	got = append(got, c.runs(pid, sh).Comm, c.runs(pid, sleep).Comm, c.runs(pid, libpf.NullString).Comm) // the tracer needs a moment to see the exec
	_ = cmd.Process.Kill()
	_ = cmd.Wait()
	got = append(got, c.runs(pid, sh).Comm) // it has exited: nothing is there to read
	if want := []string{"sh", "sh", "sh", "sleep", "sleep", "sleep"}; !slices.Equal(got, want) {
		t.Errorf("got %q, want %q", got, want)
	}
	c.forget()
	if c.forget(); len(c.m)+len(c.exe)+len(c.gone) != 0 {
		t.Errorf("kept after the second flush: %v %v", c.m, c.exe)
	}
}

func TestUnitOf(t *testing.T) {
	for cgroup, want := range map[string]string{
		"0::/system.slice/shop.service\n": "shop.service",
		"0::/../shop.service\n":           "shop.service", // read in a container
		"0::/system.slice/system-postgresql.slice/postgresql@16-main.service\n":                 "postgresql@16-main.service",
		"0::/system.slice/shop.service/workers\n":                                               "shop.service", // a service with groups of its own
		"0::/user.slice/user-1000.slice/user@1000.service/app.slice/shop.service\n":             "shop.service",
		"0::/user.slice/user-1000.slice/session-358.scope\n":                                    "user-1000.slice",
		"0::/user.slice/user-1000.slice/user@1000.service/app.slice/vte-spawn-1.scope\n":        "user-1000.slice", // a terminal of a desktop
		"12:pids:/system.slice/shop.service\n1:name=systemd:/system.slice/shop.service\n0::/\n": "shop.service",    // cgroup v1
		"0::/init.scope\n": "", "0::/\n": "", "": "",
	} {
		if got := unitOf(cgroup); got != want || got != "" && !isUnit(got) {
			t.Errorf("%q: %q, want %q", cgroup, got, want)
		}
	}
}
