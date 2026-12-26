package main

import (
	"flag"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"slices"
	"strings"
	"testing"
	"time"

	"go.opentelemetry.io/ebpf-profiler/libpf"
	"go.opentelemetry.io/ebpf-profiler/reporter/samples"
	"go.opentelemetry.io/ebpf-profiler/tracer"
)

// ReportTraceEvent sends each trace to its kind's aggregate by sample type, with the value, op and process labels.
func TestReportTraceEventDispatch(t *testing.T) {
	fio := &waitProbe{agg: newAgg("prioby_fileio", "fileio_wait", "nanoseconds"), ops: []string{"read", "write"}, st: fileioStream, recv: map[fastKey]fastVal{}}
	fs := &waitProbe{agg: newAgg("prioby_fsync", "fsync_wait", "nanoseconds"), st: fsyncStream, recv: map[fastKey]fastVal{}}
	r := &traceReporter{fr: newFrameStats(), waits: map[string]*waitProbe{"fileio_wait": fio, "fsync_wait": fs}}
	var tr libpf.Trace
	tr.Frames.Append(&libpf.Frame{FunctionName: libpf.Intern("main.save")})
	meta := func(typ string, vs ...uint64) *samples.TraceEventMeta {
		return &samples.TraceEventMeta{Comm: libpf.NewCommFromString("app"), ContainerID: libpf.Intern("c1"), PID: 1 << 30, // no such process: the tracer's labels
			ProfileType: &samples.TypeMetadata{SampleTypes: []samples.SampleType{{Type: typ}}}, ContextValues: vs}
	}
	for _, m := range []*samples.TraceEventMeta{
		meta("fsync_wait", 24<<57|5_000_000), // e 24: a wait under 2^24 ns picked by the budget
		meta("fileio_wait", 1<<63|3_000_000), // op bit set: a write
		meta("cpu", 1),                       // not ours: ignored
		meta("fsync_wait"),                   // no value: ignored
	} {
		if err := r.ReportTraceEvent(&tr, m); err != nil {
			t.Fatal(err)
		}
	}
	if r.traces.Load() != 2 {
		t.Fatalf("traces %d, want 2", r.traces.Load())
	}
	for _, c := range []struct {
		out       []series
		name, op  string
		ns, count int64
	}{
		{fs.flush(time.Unix(0, 0), time.Second, false), "prioby_fsync", "", 5e6, 1},
		{fio.flush(time.Unix(0, 0), time.Second, false), "prioby_fileio", "write", 3e6, 1},
	} {
		if len(c.out) != 1 {
			t.Fatalf("%s: %d series", c.name, len(c.out))
		}
		l, s := c.out[0].labels, c.out[0].prof.Sample
		if l["__name__"] != c.name || l["comm"] != "app" || l["container_id"] != "c1" || l["op"] != c.op ||
			len(s) != 1 || s[0].Value[0] != c.ns || s[0].Value[1] != c.count || s[0].Location[0].Line[0].Function.Name != "main.save" {
			t.Errorf("%s: labels %v samples %v", c.name, l, s[0].Value)
		}
	}
}

// The waits of one process are one series, under the process's name: a trace carries the name of its thread.
func TestSeriesByProcess(t *testing.T) {
	fs := &waitProbe{agg: newAgg("prioby_fsync", "fsync_wait", "nanoseconds"), st: fsyncStream, recv: map[fastKey]fastVal{}}
	r := &traceReporter{fr: newFrameStats(), waits: map[string]*waitProbe{"fsync_wait": fs}}
	var tr libpf.Trace
	tr.Frames.Append(&libpf.Frame{FunctionName: libpf.Intern("main.save")})
	for _, thread := range []string{"http-nio-8080-e", "scheduling-1"} {
		if err := r.ReportTraceEvent(&tr, &samples.TraceEventMeta{Comm: libpf.NewCommFromString(thread), PID: libpf.PID(os.Getpid()),
			ProfileType:   &samples.TypeMetadata{SampleTypes: []samples.SampleType{{Type: "fsync_wait"}}},
			ContextValues: []uint64{24<<57 | 5_000_000}}); err != nil {
			t.Fatal(err)
		}
	}
	want := procKey(uint32(os.Getpid())).Comm
	if out := fs.flush(time.Unix(0, 0), time.Second, false); len(out) != 1 || out[0].labels["comm"] != want || len(out[0].prof.Sample) != 1 || out[0].prof.Sample[0].Value[1] != 2 {
		t.Errorf("%d series (want 1), comm %q (want %q), samples %v (want one of 2 calls)", len(out), out[0].labels["comm"], want, out[0].prof.Sample)
	}
}

// CPU samples: every language's as parca_agent; while a stock agent runs, none, or with -ruby-cpu Ruby's alone as prioby_cpu.
func TestCPUSamples(t *testing.T) {
	var rb, gol libpf.Trace
	rb.Frames.Append(&libpf.Frame{Type: libpf.RubyFrame, FunctionName: libpf.Intern("Shop#checkout")})
	gol.Frames.Append(&libpf.Frame{Type: libpf.GoFrame, FunctionName: libpf.Intern("main.work")})
	m := &samples.TraceEventMeta{Comm: libpf.NewCommFromString("app"), ContainerID: libpf.Intern("c1"), PID: 1 << 30, // no such process: the tracer's labels
		ProfileType: &samples.TypeMetadata{SampleTypes: []samples.SampleType{{Type: "samples", Unit: "count"}}}}
	starts := 0
	attach := func() error { starts++; return nil }
	period := int64(tracer.SamplePeriod(cpuHz))
	for _, c := range []struct {
		name        string
		hz          int
		auto, ruby  bool
		agent       bool
		want        string // name:function=values
		wantStarted int
	}{
		{"alone", cpuHz, true, false, false, "parca_agent main.work=[1] Shop#checkout=[2]", 1},
		{"auto beside the agent", cpuHz, true, false, true, "", 0},
		{"a rate beside the agent", cpuHz, false, false, true, "parca_agent main.work=[1] Shop#checkout=[2]", 1},
		{"-ruby-cpu beside the agent", cpuHz, true, true, true, fmt.Sprintf("prioby_cpu Shop#checkout=[2 %d]", 2*period), 1},
		{"-cpu 0 -ruby-cpu", 0, false, true, false, fmt.Sprintf("prioby_cpu Shop#checkout=[2 %d]", 2*period), 1},
	} {
		starts = 0
		r := &traceReporter{fr: newFrameStats(), cpu: newCPUSampler(c.hz, c.auto, c.ruby, attach)}
		if err := r.cpu.check(c.agent); err != nil || starts != c.wantStarted {
			t.Fatalf("%s: started %d times, want %d (%v)", c.name, starts, c.wantStarted, err)
		}
		for _, tr := range []*libpf.Trace{&rb, &rb, &gol} {
			if err := r.ReportTraceEvent(tr, m); err != nil {
				t.Fatal(err)
			}
		}
		got := ""
		for _, s := range r.cpu.flush(time.Unix(0, 0), time.Second) {
			if s.labels["comm"] != "app" || s.labels["container_id"] != "c1" || s.prof.PeriodType.Type != "cpu" || s.prof.PeriodType.Unit != "nanoseconds" || s.prof.Period != period ||
				s.prof.SampleType[0].Type != "samples" || len(s.prof.SampleType) != len(s.prof.Sample[0].Value) {
				t.Errorf("%s: labels %v types %v period %v", c.name, s.labels, s.prof.SampleType, s.prof.PeriodType)
			}
			var fns []string
			for _, x := range s.prof.Sample {
				fns = append(fns, fmt.Sprintf("%s=%v", x.Location[0].Line[0].Function.Name, x.Value))
			}
			slices.SortFunc(fns, func(a, b string) int { return strings.Compare(b, a) })
			got += s.labels["__name__"] + " " + strings.Join(fns, " ")
		}
		if got != c.want {
			t.Errorf("%s: got %q, want %q", c.name, got, c.want)
		}
	}
	// a sample in code that the program compiled while running (Bun, Deno, PyPy) has only the unwinder's error: its time counts
	var jit libpf.Trace
	jit.Frames.Append(&libpf.Frame{Type: libpf.UnknownFrame.Error(), AddressOrLineno: 1})
	r := &traceReporter{fr: newFrameStats(), cpu: newCPUSampler(cpuHz, true, false, attach)}
	if err := r.ReportTraceEvent(&jit, m); err != nil {
		t.Fatal(err)
	}
	if ss := r.cpu.flush(time.Unix(0, 0), time.Second); len(ss) != 1 || ss[0].prof.Sample[0].Location[0].Line[0].Function.Name != "[not unwound]" || ss[0].prof.Sample[0].Value[0] != 1 {
		t.Errorf("a sample without a stack: %v", ss)
	}
	// runc starts a container, and each health check in it, from inside: its time counts, its functions are not the app's
	rm := *m
	rm.Comm = libpf.NewCommFromString("runc:[2:INIT]")
	if err := r.ReportTraceEvent(&gol, &rm); err != nil {
		t.Fatal(err)
	}
	if ss := r.cpu.flush(time.Unix(0, 0), time.Second); len(ss) != 1 || ss[0].prof.Sample[0].Location[0].Line[0].Function.Name != "[runc]" || ss[0].prof.Sample[0].Location[0].Line[0].Function.Filename != noFile || ss[0].prof.Sample[0].Value[0] != 1 {
		t.Errorf("a sample of runc: %v", ss)
	}
	c := newCPUSampler(cpuHz, true, false, attach) // the agent goes, comes back
	starts = 0
	for _, agent := range []bool{true, false, true, false} {
		if err := c.check(agent); err != nil || (c.agg(&gol, false) == nil) != agent {
			t.Fatalf("agent %v: %v", agent, err)
		}
	}
	if starts != 1 {
		t.Errorf("perf events opened %d times", starts)
	}
	for v, want := range map[string]string{"auto": "19 true", "": "19 true", "0": "0 false", "99": "99 false"} {
		if hz, auto, err := cpuFlag(v); err != nil || fmt.Sprint(hz, auto) != want {
			t.Errorf("-cpu %q: %d %v %v", v, hz, auto, err)
		}
	}
	if _, _, err := cpuFlag("yes"); err == nil {
		t.Error("-cpu yes must fail")
	}
}

// -server with a slash at its end is the same server: Parca sends //api/... on to /api/..., and no redirect is followed.
func TestServerAddressSlash(t *testing.T) {
	writes := 0
	mux := http.NewServeMux() // it redirects as Parca does
	mux.HandleFunc("/parca/api/profiles/writeraw", func(w http.ResponseWriter, _ *http.Request) {
		writes++
		_, _ = io.WriteString(w, "{}")
	})
	srv := httptest.NewServer(mux)
	defer srv.Close()
	args, flags := os.Args, flag.CommandLine
	defer func() { os.Args, flag.CommandLine = args, flags }()
	for i, slash := range []string{"", "/"} {
		flag.CommandLine = flag.NewFlagSet("prioby", flag.PanicOnError)
		os.Args = []string{"prioby", "-ping", "-server", srv.URL + "/parca" + slash}
		if code := run(); code != 0 || writes != i+1 {
			t.Errorf("%q at the end: exit code %d, %d writes", slash, code, writes)
		}
	}
}
