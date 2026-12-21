package main

import (
	"testing"
	"time"

	"go.opentelemetry.io/ebpf-profiler/libpf"
	"go.opentelemetry.io/ebpf-profiler/reporter/samples"
)

// ReportTraceEvent sends each trace to its kind's aggregate by sample type, with the value, op and process labels.
func TestReportTraceEventDispatch(t *testing.T) {
	fio := &waitProbe{agg: newAgg("prioby_fileio", "fileio_wait", "nanoseconds"), ops: []string{"read", "write"}, st: fileioStream}
	fs := &waitProbe{agg: newAgg("prioby_fsync", "fsync_wait", "nanoseconds"), st: fsyncStream}
	r := &traceReporter{fr: newFrameStats(), waits: map[string]*waitProbe{"fileio_wait": fio, "fsync_wait": fs}}
	var tr libpf.Trace
	tr.Frames.Append(&libpf.Frame{FunctionName: libpf.Intern("main.save")})
	meta := func(typ string, vs ...uint64) *samples.TraceEventMeta {
		return &samples.TraceEventMeta{Comm: libpf.NewCommFromString("app"), ContainerID: libpf.Intern("c1"), PID: 7,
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
		{fs.flush(time.Unix(0, 0), time.Second), "prioby_fsync", "", 5e6, 1},
		{fio.flush(time.Unix(0, 0), time.Second), "prioby_fileio", "write", 3e6, 1},
	} {
		if len(c.out) != 1 {
			t.Fatalf("%s: %d series", c.name, len(c.out))
		}
		l, s := c.out[0].labels, c.out[0].prof.Sample
		if l["__name__"] != c.name || l["comm"] != "app" || l["container_id"] != "c1" || l["pid"] != "7" || l["op"] != c.op ||
			len(s) != 1 || s[0].Value[0] != c.ns || s[0].Value[1] != c.count || s[0].Location[0].Line[0].Function.Name != "main.save" {
			t.Errorf("%s: labels %v samples %v", c.name, l, s[0].Value)
		}
	}
}

// -ruby-cpu: perf-event CPU samples (no context value) count only for traces with a Ruby frame, sent as prioby_cpu.
func TestRubyCPUSamples(t *testing.T) {
	var rb, gol libpf.Trace
	rb.Frames.Append(&libpf.Frame{Type: libpf.RubyFrame, FunctionName: libpf.Intern("Shop#checkout")})
	gol.Frames.Append(&libpf.Frame{Type: libpf.GoFrame, FunctionName: libpf.Intern("main.work")})
	m := &samples.TraceEventMeta{Comm: libpf.NewCommFromString("ruby"), ContainerID: libpf.Intern("c1"), PID: 9,
		ProfileType: &samples.TypeMetadata{SampleTypes: []samples.SampleType{{Type: "samples", Unit: "count"}}}}
	off := &traceReporter{fr: newFrameStats()}
	if err := off.ReportTraceEvent(&rb, m); err != nil { // -ruby-cpu off: ignored
		t.Fatal(err)
	}
	r := &traceReporter{fr: newFrameStats(), cpu: newAgg("prioby_cpu", "samples", "count")}
	for _, tr := range []*libpf.Trace{&rb, &rb, &gol} {
		if err := r.ReportTraceEvent(tr, m); err != nil {
			t.Fatal(err)
		}
	}
	out := cpuSeries(r.cpu.flush(time.Unix(0, 0), time.Second))
	if len(out) != 1 {
		t.Fatalf("%d series", len(out))
	}
	p, l := out[0].prof, out[0].labels
	if l["__name__"] != "prioby_cpu" || l["comm"] != "ruby" || l["container_id"] != "c1" || len(p.Sample) != 1 ||
		p.Sample[0].Value[0] != 2 || p.Sample[0].Value[1] != 2*(int64(1e9)/cpuHz) || p.Sample[0].Location[0].Line[0].Function.Name != "Shop#checkout" ||
		p.SampleType[0].Type != "samples" || p.SampleType[1].Type != "cpu" || p.SampleType[1].Unit != "nanoseconds" || p.PeriodType.Type != "cpu" || p.PeriodType.Unit != "nanoseconds" {
		t.Errorf("labels %v types %v %v period %v samples %v", l, p.SampleType[0], p.SampleType[1], p.PeriodType, p.Sample[0].Value)
	}
}
