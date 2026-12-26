package main

import (
	"bytes"
	"errors"
	"io/fs"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"testing"
	"time"
	"unique"

	"github.com/google/pprof/profile"

	"go.opentelemetry.io/ebpf-profiler/libpf"
	"go.opentelemetry.io/ebpf-profiler/process"
	"go.opentelemetry.io/ebpf-profiler/reporter"
	"go.opentelemetry.io/ebpf-profiler/tracer"
)

// shortSrc runs for 50 ms, asks a server something once, and ends.
const shortSrc = `#include <arpa/inet.h>
#include <stdlib.h>
#include <unistd.h>
__attribute__((noinline)) int ask(int s) { char b[8]; return write(s, "hello", 5) == 5 && read(s, b, 8) > 0; }
__attribute__((noinline)) int job(int s) { return ask(s) + 1; }
int main(int n, char **arg) {
	struct sockaddr_in a = {.sin_family = AF_INET, .sin_port = htons(atoi(arg[1])), .sin_addr.s_addr = htonl(INADDR_LOOPBACK)};
	int s = socket(AF_INET, SOCK_STREAM, 0);
	usleep(50000);
	return connect(s, (void *)&a, sizeof a) || job(s) != 2;
}
`

func buildShort(t *testing.T) string {
	t.Helper()
	cc, err := exec.LookPath("cc")
	if err != nil {
		t.Skip("no C compiler")
	}
	exe := filepath.Join(t.TempDir(), "short")
	if err := os.WriteFile(exe+".c", []byte(shortSrc), 0o600); err != nil {
		t.Fatal(err)
	}
	if out, err := exec.Command(cc, "-O1", "-fno-omit-frame-pointer", exe+".c", "-o", exe).CombinedOutput(); err != nil {
		t.Fatalf("%v\n%s", err, out)
	}
	return exe
}

// onDisk is a process with one file.
type onDisk struct {
	process.Process
	path string
}

func (p onDisk) OpenMappingFile(*process.RawMapping) (fs.File, error) { return os.Open(p.path) }

// A program that has ended before its stack is read keeps the names of its functions, and all of these names together
// have a limit.
func TestNamesOfEndedProgram(t *testing.T) {
	s := newSymbols()
	fileOf := func(name string) libpf.FrameMappingFile {
		return libpf.NewFrameMappingFile(libpf.FrameMappingFileData{FileName: libpf.Intern(name)})
	}
	for i := range 5 {
		s.small[fileOf("old"+strconv.Itoa(i))] = &smallFile{names: make([]byte, maxSmall/4), used: time.Now().Add(time.Duration(i-10) * time.Hour)}
	}
	file := fileOf("short")
	s.ReportExecutable(&reporter.ExecutableMetadata{MappingFile: file, Process: onDisk{path: buildShort(t)}})
	x := s.small[file]
	if x == nil {
		t.Fatal("its names were not read")
	}
	if s.small[fileOf("old0")] != nil || s.small[fileOf("old1")] != nil || s.small[fileOf("old2")] == nil {
		t.Errorf("not the ones unused for longest were forgotten: %d files left", len(s.small))
	}
	i := slices.IndexFunc(x.idx.syms, func(y symAt) bool { return x.name(y.lo) == "main" })
	if i < 0 {
		t.Fatal("no main")
	}
	mapping := libpf.NewFrameMapping(libpf.FrameMappingData{File: file})
	at := func(a uint64) frame {
		return unique.Make(libpf.Frame{Type: libpf.NativeFrame, AddressOrLineno: libpf.AddressOrLineno(a), Mapping: mapping})
	}
	main, none := at(x.idx.syms[i].lo+4), at(1<<40)
	s.see(1<<30, []frame{main, none}) // no process has this PID
	s.resolve()
	if got := s.lines(main); len(got) != 1 || got[0] != (line{"main", noFile, 0}) {
		t.Errorf("main shows as %v", got)
	}
	if got := s.lines(none); len(got) != 1 || got[0].fn != "[short]" {
		t.Errorf("an address in no function shows as %v", got)
	}
}

// The names have a limit. When it is reached, the stacks at hand and those that come again keep theirs.
func TestNamesInUseStay(t *testing.T) {
	s := newSymbols()
	file := libpf.NewFrameMappingFile(libpf.FrameMappingFileData{FileName: libpf.Intern("lib")})
	mapping := libpf.NewFrameMapping(libpf.FrameMappingData{File: file})
	at := func(a uint64) frame {
		return unique.Make(libpf.Frame{Type: libpf.NativeFrame, AddressOrLineno: libpf.AddressOrLineno(a), Mapping: mapping})
	}
	s.known[place{file, 1}], s.known[place{file, 2}] = []line{{"used", noFile, 0}}, []line{{"unused", noFile, 0}}
	for i := range 3 {
		for j := range uint64(maxKnown) {
			s.known[place{file, 1<<20 + j}] = []line{{"other", noFile, 0}}
		}
		s.resolve()
		if got := s.lines(at(1))[0].fn; got != "used" {
			t.Errorf("full %d times: it shows as %s", i+1, got)
		}
		s.see(1<<30, []frame{at(1)}) // no process has this PID
	}
	if got := s.lines(at(2))[0].fn; got != "[lib]" {
		t.Errorf("the one that no stack used shows as %s", got)
	}
	if n := len(s.known) + len(s.older); n > 2*maxKnown {
		t.Errorf("%d addresses kept", n)
	}
}

// Programs that run for a moment and make one call: it is counted under the program's name and its functions.
func TestKernelShortPrograms(t *testing.T) {
	needBPF(t)
	exe := buildShort(t)
	l, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	go func() {
		for {
			c, err := l.Accept()
			if err != nil {
				return
			}
			go func() {
				defer c.Close()
				b := make([]byte, 8)
				if n, err := c.Read(b); err == nil {
					_, _ = c.Write(b[:n])
					_, _ = c.Read(b)
				}
			}()
		}
	}()
	r := newTraceReporter(0)
	trc := startTracer(t, r)
	ran := make(chan []string, 9)
	if err := readStarts(t.Context(), func(pid libpf.PID, _ bool) { trc.ForceProcessPID(pid) }, func(pids []string) { ran <- pids }); err != nil {
		t.Fatal(err)
	}
	stays := exec.Command("sleep", "30")
	if err := stays.Start(); err != nil {
		t.Fatal(err)
	}
	defer stays.Process.Kill()
	r.np = newNetProbe("http://192.0.2.1:7070", r.onDur, func(what string, err error) { t.Logf("%s: %v", what, err) })
	enable(t, trc, r.np.extProbe)
	time.Sleep(time.Second)
	const n = 20
	_, port, _ := net.SplitHostPort(l.Addr().String())
	for range n {
		if out, err := exec.Command(exe, port).CombinedOutput(); err != nil {
			t.Fatalf("%v %s", err, out)
		}
	}
	time.Sleep(time.Second)
	for _, e := range r.j.settle(time.Now(), true, r.np.sweep) {
		r.unwoundNot(e)
	}
	syms.resolve()
	var all, named, nameless int64
	for _, s := range r.net.flush(time.Now(), time.Second) {
		if s.labels["dport"] != port {
			continue
		}
		for _, x := range s.prof.Sample {
			c := x.Value[len(x.Value)-1]
			all += c
			if s.labels["comm"] != "short" {
				nameless += c
			}
			for _, l := range x.Location {
				if slices.ContainsFunc(l.Line, func(l profile.Line) bool { return l.Function.Name == "job" }) {
					named += c
				}
			}
		}
	}
	t.Logf("%d calls and connects, %d without their program, %d calls under job", all, nameless, named)
	// Not all 20: the profiler reads one program after another, and a large one that starts meanwhile holds it up. Read at
	// their first stack, none of them has a name.
	if all != 2*n || nameless > n || named < n/2 {
		t.Errorf("want %d, of which %d calls are under job", 2*n, n)
	}
	for late := time.After(readAgain + 2*time.Second); ; { // the one that still runs is looked at again, for the probes of its functions
		select {
		case pids := <-ran:
			if slices.Contains(pids, strconv.Itoa(stays.Process.Pid)) {
				return
			}
		case <-late:
			t.Fatal("a program that still runs was not looked at again")
		}
	}
}

// One program after another is read soon after its start, but not more than readsPerSec in a second, and none of runc.
func TestWhatIsReadEarly(t *testing.T) {
	var b budget
	for i := range readsPerSec {
		if !b.left(7) {
			t.Fatalf("only %d reads in a second", i)
		}
		b.n++
	}
	if b.left(7) || !b.left(8) {
		t.Error("the limit does not hold for one second")
	}
	if _, err := os.Stat("/proc/self/exe"); err != nil {
		t.Skip("no /proc")
	}
	pid := strconv.Itoa(os.Getpid())
	if !worthReading(pid) || worthReading("0") {
		t.Error("a program that runs is not read, or one that does not is")
	}
	own, _ := os.ReadFile("/proc/self/comm")
	if err := os.WriteFile("/proc/self/comm", []byte("runc:[2:INIT]"), 0); err != nil {
		t.Fatal(err)
	}
	defer os.WriteFile("/proc/self/comm", bytes.TrimSpace(own), 0)
	if worthReading(pid) {
		t.Error("runc is read")
	}
}

// Processes that are forked and end within some milliseconds: the profiler drops the first sample of each, which is often its only one.
func TestKernelForks(t *testing.T) {
	needBPF(t)
	const hz = 199
	r := newTraceReporter(0)
	trc := startTracerAt(t, r, hz)
	r.cpu = newCPUSampler(hz, false, false, func() error {
		trc.BeforeSample = r.cpu.countUnread(t.Context(), trc.GetEbpfMaps()["pid_page_to_mapping_info"])
		return errors.Join(trc.AttachTracer(nil), trc.EnableProfiling())
	})
	if err := r.cpu.check(false); err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command("/bin/sh", "-c", "n=0; while [ $n -lt 300 ]; do (i=0; while [ $i -lt 10000 ]; do i=$((i+1)); done); n=$((n+1)); done")
	if err := cmd.Run(); err != nil {
		t.Fatal(err)
	}
	time.Sleep(time.Second)
	used := cmd.ProcessState.UserTime() + cmd.ProcessState.SystemTime()
	var all, nameless int64
	for _, s := range r.cpu.flush(time.Now(), time.Second) {
		if s.labels["comm"] != "sh" {
			continue
		}
		for _, x := range s.prof.Sample {
			all += x.Value[0]
			if x.Location[0].Line[0].Function.Name == "[not unwound]" {
				nameless += x.Value[0]
			}
		}
	}
	want := used.Seconds() * 1e9 / float64(tracer.SamplePeriod(hz))
	t.Logf("300 processes of %v each: %d samples of %.0f, %d without a function", used/300, all, want, nameless)
	if got := float64(all); got < 0.8*want || got > 1.2*want {
		t.Errorf("%d samples, want %.0f", all, want)
	}
}

// A program that starts in a container is one start of it, each time; one of the host is none.
func TestStarts(t *testing.T) {
	s, pid := newStarts(), strconv.Itoa(os.Getpid())
	s.add([]string{pid, pid, "4194999"}) // no process has the last one
	got := s.flush(time.Now(), 10*time.Second)
	if k := procKey(uint32(os.Getpid())); k.Container == "" {
		if len(got) != 0 {
			t.Errorf("%d series of a program outside containers", len(got))
		}
		return
	}
	if len(got) != 1 || got[0].labels["__name__"] != "prioby_start" || len(got[0].prof.Sample) != 1 || got[0].prof.Sample[0].Value[0] != 2 {
		t.Errorf("want one series with 2 starts, got %v", got)
	}
}
