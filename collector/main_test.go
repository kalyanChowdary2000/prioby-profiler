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
	r := &traceReporter{fs: newAgg("prioby_fsync", "fsync_wait", "nanoseconds"), fr: newFrameStats(), waits: map[string]*waitProbe{"fileio_wait": fio}}
	var tr libpf.Trace
	tr.Frames.Append(&libpf.Frame{FunctionName: libpf.Intern("main.save")})
	meta := func(typ string, vs ...uint64) *samples.TraceEventMeta {
		return &samples.TraceEventMeta{Comm: libpf.NewCommFromString("app"), ContainerID: libpf.Intern("c1"), PID: 7,
			ProfileType: &samples.TypeMetadata{SampleTypes: []samples.SampleType{{Type: typ}}}, ContextValues: vs}
	}
	for _, m := range []*samples.TraceEventMeta{
		meta("fsync_wait", 5e6),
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
		{r.fs.flush(time.Unix(0, 0), time.Second), "prioby_fsync", "", 5e6, 1},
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
