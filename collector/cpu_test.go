package main

import (
	"maps"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"

	"go.opentelemetry.io/ebpf-profiler/tracer"
)

// Work that repeats at a fixed rate has its share of the samples in every minute, whatever the rate and whenever it began. With
// exactly 19 samples a second it had half of that or twice as much, for as long as it ran.
func TestFixedRates(t *testing.T) {
	const share = 0.05 // of the time
	period := float64(tracer.SamplePeriod(cpuHz)) / 1e9
	for _, rate := range []float64{0.5, 1, 2, 5, 7.5, 10, 16, 20, 25, 50, 60, 100, 125, 250, 1000} {
		for begin := 0.0; begin < 1; begin += 0.07 {
			n, hit := 0, 0
			for at := 0.0; at < 60; at += period {
				if _, part := math.Modf(at*rate + begin); part < share {
					hit++
				}
				n++
			}
			if got := float64(hit) / float64(n); got < 0.8*share || got > 1.2*share {
				t.Errorf("%v times a second: %.1f%% of the samples, want %.0f%%", rate, 100*got, 100*share)
			}
		}
	}
}

// The rate that the user asks for is the one that is sampled and written, also one below the default.
func TestCPURate(t *testing.T) {
	for hz, want := range map[int]float64{0: cpuHz, 1: 1, 10: 10, 97: 97, 1000: 1000} {
		if p := newCPUSampler(hz, false, false, nil).period; math.Abs(1e9/float64(p)-want) > 0.5 {
			t.Errorf("-cpu %d: a sample every %v", hz, time.Duration(p))
		}
	}
}

// A process that calls itself parca-agent is one only with the right to sample every process of the host.
func TestMaySample(t *testing.T) {
	const host, own = "         0          0 4294967295\n", "         0       1000          1\n"
	status := func(caps string) string {
		return "Name:\tparca-agent\nCapInh:\t0000000000000000\nCapPrm:\t" + caps + "\nCapEff:\t" + caps + "\n"
	}
	for _, c := range []struct {
		name, status, ids string
		want              bool
	}{
		{"an agent, privileged", status("000001ffffffffff"), host, true},
		{"with CAP_SYS_ADMIN", status("0000000000200000"), host, true},
		{"with CAP_PERFMON and CAP_BPF", status("000000c000000000"), host, true},
		{"root in a container", status("00000000a80425fb"), host, false},
		{"an ordinary user", status("0000000000000000"), host, false},
		{"root of its own user namespace", status("000001ffffffffff"), own, false},
		{"it has ended", "", "", false},
	} {
		if got := maySample(c.status, c.ids, host); got != c.want {
			t.Errorf("%s: %v", c.name, got)
		}
	}
}

// An app that takes the agent's name does not end the CPU samples.
func TestAgentRuns(t *testing.T) {
	sleep, err := exec.LookPath("sleep")
	if err != nil || agentRuns() {
		t.Skipf("a Parca agent runs here, or there is no sleep (%v)", err)
	}
	link := filepath.Join(t.TempDir(), "parca-agent") // the name of the process
	if err := os.Symlink(sleep, link); err != nil {
		t.Fatal(err)
	}
	cmd := &exec.Cmd{Path: link, Args: []string{"sleep", "60"}}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = cmd.Process.Kill(); _ = cmd.Wait() }()
	time.Sleep(100 * time.Millisecond) // until it has its name
	status, _ := os.ReadFile("/proc/self/status")
	if got, want := agentRuns(), maySample(string(status), "", ""); got != want { // it has this test's rights
		t.Errorf("agentRuns: %v, want %v", got, want)
	}
}

// A sample taken before its process was read goes to the process's own stacks, or stands alone, under the container of the process
// that forked it. One of runc is not the app's, whose PID it has.
func TestUnreadSamples(t *testing.T) {
	defer func(old *procCache) { procs = old }(procs)
	procs = newProcCache()
	const postmaster, backend, app, gone = 1<<30 + 1, 1<<30 + 2, 1<<30 + 3, 1<<30 + 4 // no process has these PIDs
	procs.m[postmaster] = seriesKey{Comm: "postgres", Container: "db", PID: postmaster}
	procs.m[app] = seriesKey{Comm: "app", Container: "shop", PID: app}
	c := newCPUSampler(cpuHz, true, false, func() error { return nil })
	work := []frame{marker("work")}
	c.all.addW(procs.m[app], work, 1, 1, 1)
	c.addUnread(app, postmaster, "app")
	c.addUnread(app, postmaster, "runc:[2:INIT]")
	c.addUnread(backend, postmaster, "backend")
	c.addUnread(gone, 1<<30+5, "gone")
	c.agent.Store(true)
	c.addUnread(backend, postmaster, "backend") // the agent has it
	got := map[string]int64{}
	for _, s := range c.flush(time.Unix(0, 0), time.Second) {
		for _, x := range s.prof.Sample {
			got[s.labels["container_id"]+" "+s.labels["comm"]+" "+x.Location[0].Line[0].Function.Name] += x.Value[0]
		}
	}
	if want := map[string]int64{"shop app work": 2, "shop app [runc]": 1, "db backend [not unwound]": 1, " gone [not unwound]": 1}; !maps.Equal(got, want) {
		t.Errorf("got %v, want %v", got, want)
	}
}
