package main

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"runtime"
	"testing"
	"time"
	"unique"

	"go.opentelemetry.io/ebpf-profiler/libpf"
)

// busyWindow is what one flush window leaves behind on a busy host: 200 series of 20 processes in 10 containers, with 5
// stacks of 40 frames each: native, runtime and kernel ones.
func busyWindow() []series {
	a := newAgg("prioby_net", "net_wait", "nanoseconds")
	for s := range 200 {
		k := seriesKey{Comm: fmt.Sprint("app-", s%20), PID: int64(1000 + s%20), Container: fmt.Sprintf("%064d", s%10), Proto: "tcp", DPort: uint16(5432 + s%3), Le: 1 << (16 + s/20)}
		for st := range 5 {
			fs := make([]frame, 0, 40)
			for f := range 40 {
				switch {
				case f < 10:
					fs = append(fs, kernelFrame(fmt.Sprint("__arm64_sys_kernel_function_", f)))
				case f < 20:
					fs = append(fs, nativeFrame("libc.so.6", uint64(0x4000+64*f+st)))
				default:
					fs = append(fs, unique.Make(libpf.Frame{Type: libpf.HotSpotFrame, FunctionName: libpf.Intern(fmt.Sprintf("com.example.shop.Service%d.method%d", s%20, f+st)),
						SourceFile: libpf.Intern("Service.java"), SourceLine: libpf.SourceLineno(100 + f)}))
				}
			}
			a.addW(k, fs, 1e6, 1e6, 1)
		}
		a.addRest(k, 5e6, 9)
	}
	return a.flush(time.Unix(100, 0), 10*time.Second)
}

// BenchmarkWrite: one window from its profiles to Parca's answer.
func BenchmarkWrite(b *testing.B) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		fmt.Fprint(w, "{}")
	}))
	defer srv.Close()
	s, ss := &sender{server: srv.URL, max: 30, m: &metrics{}}, busyWindow()
	b.ReportAllocs()
	for b.Loop() {
		s.send(context.Background(), ss)
	}
	if s.m.writeErrors.Load() > 0 {
		b.Fatal("a write failed")
	}
}

// BenchmarkFlush: the same with the labels, and the profiles built from the window's stacks.
func BenchmarkFlush(b *testing.B) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		fmt.Fprint(w, "{}")
	}))
	defer srv.Close()
	s := &sender{server: srv.URL, max: 30, m: &metrics{}}
	known := fakeSource{}
	for i := range 10 {
		known[fmt.Sprintf("%064d", i)] = map[string]string{"container": fmt.Sprint("shop-", i)}
	}
	mc := newMetaCache(known)
	b.ReportAllocs()
	for b.Loop() {
		ss := busyWindow()
		addLabels(context.Background(), ss, "n1", mc, true)
		s.send(context.Background(), ss)
	}
}

// BenchmarkOutage: the heap that 30 windows take while Parca is down, and the time each of them costs then.
func BenchmarkOutage(b *testing.B) {
	heap := func() uint64 {
		var m runtime.MemStats
		runtime.GC()
		runtime.GC()
		runtime.ReadMemStats(&m)
		return m.HeapAlloc
	}
	srv := httptest.NewServer(http.NotFoundHandler())
	srv.Close() // refuses connections
	for b.Loop() {
		before := heap()
		s := &sender{server: srv.URL, max: 30, m: &metrics{}}
		for range 30 {
			s.send(context.Background(), busyWindow())
		}
		b.ReportMetric(float64(heap()-before)/(1<<20), "heap-MiB")
		if len(s.pending) != 30 {
			b.Fatal(len(s.pending))
		}
	}
}
