package main

import (
	"os"
	"reflect"
	"slices"
	"strconv"
	"testing"
	"testing/synctest"
	"time"
	"unique"

	"go.opentelemetry.io/ebpf-profiler/libpf"
)

func TestFrameStats(t *testing.T) {
	s := newFrameStats()
	f := func(ty libpf.FrameType, name string) frame {
		return unique.Make(libpf.Frame{Type: ty, FunctionName: libpf.Intern(name)})
	}
	s.count(1, []frame{f(libpf.DotnetFrame, "Shop.ScoreOrders"), f(libpf.DotnetFrame, ""), f(libpf.NativeFrame, "")})
	s.count(1, []frame{f(libpf.RubyFrame, "(garbage collection)"), f(libpf.RubyFrame, "(running)"), f(libpf.RubyFrame, "save_receipt_sync")})
	if got := s.summary(); got != "dotnet=2/1 native=1/1 ruby-gc=2/0 ruby=1/0" {
		t.Fatalf("summary = %q", got)
	}
	if got := s.summary(); got != "none" {
		t.Fatalf("summary must reset, got %q", got)
	}
}

// A Go program whose stacks are addresses is told of, once, but not for the moment before the profiler has read a new one.
func TestNamelessOnce(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		n := nameless{looks: map[string]int{}, last: map[string]time.Time{}}
		// One look at another process of the same program (here a thread of ours: /proc/<tid> has the same exe) says nothing:
		// a health check is over before the profiler has read it, every time.
		tasks, _ := os.ReadDir("/proc/self/task")
		other := slices.IndexFunc(tasks, func(e os.DirEntry) bool { return e.Name() != strconv.Itoa(os.Getpid()) })
		n.check(libpf.FileID{}, reflect.ValueOf(TestNamelessOnce).Pointer(), tasks[other].Name())
		time.Sleep(11 * time.Second)
		for i, want := range []int{0, 0, 1, 1} {
			n.check(libpf.FileID{}, reflect.ValueOf(TestNamelessOnce).Pointer(), strconv.Itoa(os.Getpid()))
			if len(n.todo) != want {
				t.Fatalf("look %d: told %d times, want %d", i, len(n.todo), want)
			}
			time.Sleep(time.Duration(i) * 11 * time.Second)
		}
	})
}
