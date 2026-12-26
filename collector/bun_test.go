package main

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"math/rand/v2"
	"net"
	"net/http"
	"os"
	"os/exec"
	"runtime"
	"strings"
	"testing"
	"time"
	"unique"
	"unsafe"

	"github.com/cilium/ebpf"
	"github.com/cilium/ebpf/features"

	"go.opentelemetry.io/ebpf-profiler/libpf"
)

// The functions of a Bun app, with nothing of ours in it: its CPU time and what waited for the network, against its own clock.
func TestKernelBun(t *testing.T) {
	needBPF(t)
	bun, err := exec.LookPath("bun")
	if err != nil {
		t.Skip("needs bun")
	}
	listen := func() (net.Listener, int) {
		l, err := net.Listen("tcp4", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { l.Close() })
		return l, l.Addr().(*net.TCPAddr).Port
	}
	hl, hp := listen()
	go func() {
		_ = http.Serve(hl, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { time.Sleep(20 * ms); fmt.Fprint(w, "12 left") }))
	}()
	ledger := func() int {
		l, port := listen()
		go func() {
			for c, err := l.Accept(); err == nil; c, err = l.Accept() {
				go func() {
					for in := bufio.NewReader(c); ; {
						if _, err := in.ReadString('\n'); err != nil {
							return
						}
						time.Sleep(10 * ms)
						fmt.Fprint(c, "40")
					}
				}()
			}
		}()
		return port
	}

	bunNames.Store(nil)
	r := newTraceReporter(0)
	r.np = newNetProbe("http://192.0.2.1:7070", r.onDur, func(what string, err error) { t.Error(what, err) })
	r.cpu = newCPUSampler(499, false, false, nil)
	trc := startTracerAt(t, r, 499)
	enable(t, trc, r.np.extProbe)
	trc.BeforeSample = r.cpu.countUnread(t.Context(), trc.GetEbpfMaps()["pid_page_to_mapping_info"])
	if err := errors.Join(trc.AttachTracer(nil), trc.EnableProfiling()); err != nil {
		t.Fatal(err)
	}
	b := bunNames.Load()
	if b == nil {
		t.Fatal("no names for Bun: see above")
	}
	waits := features.HaveBPFLinkUprobeMulti() == nil
	if err := b.follow(r.np); (err == nil) != waits {
		t.Fatal(err)
	}

	cmd := exec.Command(bun, "testdata/bun.ts", fmt.Sprint(hp), fmt.Sprint(ledger()), fmt.Sprint(ledger()))
	cmd.Stderr = os.Stderr
	in, _ := cmd.StdinPipe()
	out, _ := cmd.StdoutPipe()
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = cmd.Process.Kill(); _ = cmd.Wait() })
	lines := bufio.NewReader(out)
	line := func() string {
		l, err := lines.ReadString('\n')
		if err != nil {
			t.Fatal(err)
		}
		return l
	}
	flush := func() (cpu, net map[string]float64) { // by function, in ms
		time.Sleep(time.Second)
		for _, h := range b.answered(time.Now().Add(time.Second), true) {
			r.addRound(h)
		}
		for _, e := range r.j.settle(time.Now(), true, r.np.sweep) {
			r.unwoundNot(e)
		}
		sum := func(ss []series, per float64) map[string]float64 {
			by := map[string]float64{}
			for _, s := range ss {
				for _, x := range s.prof.Sample {
					for _, l := range x.Location { // innermost first
						if f := l.Line[0].Function; strings.HasSuffix(f.Filename, "testdata/bun.ts") {
							by[fmt.Sprintf("%s:%d", f.Name, l.Line[0].Line)] += float64(x.Value[0]) * per
							break
						}
					}
				}
			}
			return by
		}
		return sum(r.cpu.flush(time.Now(), time.Second), 1000.0/499), sum(r.net.flush(time.Now(), time.Second), 1e-6)
	}
	if l := line(); l != "ready\n" {
		t.Fatal(l)
	}
	for range 10 { // until the collector knows the functions
		fmt.Fprintln(in)
		line()
		if cpu, wait := flush(); cpu["priceCart:12"] > 0 && (!waits || wait["fetchStock:17"] > 0 && wait["askLedger:26"] > 0) {
			break
		}
	}
	for range 10 { // a slow machine is still at the samples of the rounds before
		if cpu, _ := flush(); len(cpu) == 0 {
			break
		}
	}
	fmt.Fprintln(in)
	var took map[string]float64
	if err := json.Unmarshal([]byte(line()), &took); err != nil {
		t.Fatal(err)
	}
	cpu, wait := flush()
	t.Logf("app: %v\nCPU: %v\nwaits: %v", took, cpu, wait)
	for fn, got := range map[string]float64{"hashOrder": cpu["hashOrder:7"], "priceCart": cpu["priceCart:12"]} {
		if want := took[fn]; got < want*0.85 || got > want*1.15 {
			t.Errorf("%s was busy for %.0f ms, measured %.0f", fn, want, got)
		}
	}
	if !waits {
		return
	}
	for fn, got := range map[string]float64{"fetchStock": wait["fetchStock:17"], "askLedger": wait["askLedger:26"]} {
		if want := took[fn]; got < want*0.85 || got > want*1.02 {
			t.Errorf("%s waited for %.0f ms, measured %.0f", fn, want, got)
		}
	}
}

// An app that does next to nothing, at the rate of an install: its functions are known all the same, and soon.
func TestKernelBunIdle(t *testing.T) {
	needBPF(t)
	bun, err := exec.LookPath("bun")
	if err != nil {
		t.Skip("needs bun")
	}
	l, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	go func() { _ = http.Serve(l, http.NotFoundHandler()) }()
	file := t.TempDir() + "/idle.js"
	if err := os.WriteFile(file, []byte(`
const work = (n) => { let s = 0; for (const e = performance.now() + n; performance.now() < e; ) s++; return s }
const price = (n) => work(n), total = (n) => price(n) + work(n), order = (n) => total(n) + price(n)
async function tick() { await (await fetch(process.argv[2])).text(); order(0.2) }
setInterval(tick, 500)`), 0o644); err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(bun, file, "http://"+l.Addr().String())
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = cmd.Process.Kill(); _ = cmd.Wait() }()
	time.Sleep(3 * time.Second) // it has started, which is work

	bunNames.Store(nil)
	r := newTraceReporter(0)
	r.np = newNetProbe("http://192.0.2.1:7070", r.onDur, func(what string, err error) { t.Error(what, err) })
	r.cpu = newCPUSampler(cpuHz, false, false, nil)
	trc := startTracerAt(t, r, cpuHz)
	enable(t, trc, r.np.extProbe)
	trc.BeforeSample = r.cpu.countUnread(t.Context(), trc.GetEbpfMaps()["pid_page_to_mapping_info"])
	if err := errors.Join(trc.AttachTracer(nil), trc.EnableProfiling()); err != nil {
		t.Fatal(err)
	}
	b := bunNames.Load()
	if b == nil {
		t.Fatal("no names for Bun: see above")
	}
	waits := features.HaveBPFLinkUprobeMulti() == nil
	if err := b.follow(r.np); (err == nil) != waits {
		t.Fatal(err)
	}
	began := time.Now()
	for known := false; !known; time.Sleep(100 * ms) {
		if time.Since(began) > 2*time.Minute {
			t.Fatal("its functions are not known after two minutes")
		}
		b.mu.Lock()
		p := b.procs[uint32(cmd.Process.Pid)]
		known = p != nil && p.ready && (!waits || p.exe.enter != 0)
		b.mu.Unlock()
	}
	t.Logf("known after %v", time.Since(began).Round(100*ms))
}

// The hook rests when it runs too often, and not because two ticks came at once.
func TestKernelBunGuard(t *testing.T) {
	needBPF(t)
	hits, err := ebpf.NewMap(&ebpf.MapSpec{Type: ebpf.PerCPUArray, KeySize: 4, ValueSize: 8, MaxEntries: 1})
	if err != nil {
		t.Fatal(err)
	}
	defer hits.Close()
	start := time.Now()
	w := &bunWaits{hits: hits, at: start}
	for _, x := range []struct {
		after time.Duration
		hits  uint64 // on each CPU, so far
		rests bool
	}{{time.Second, 10, false}, {time.Second + ms, 30, false}, {2 * time.Second, 50, false}, {3 * time.Second, 50 + 3*bunHitsMax, true}} {
		n := make([]uint64, ebpf.MustPossibleCPU())
		for i := range n {
			n[i] = x.hits
		}
		if err := hits.Put(uint32(0), n); err != nil {
			t.Fatal(err)
		}
		if w.guard(start.Add(x.after)); w.rest.IsZero() == x.rests {
			t.Errorf("after %v with %d hits: rests until %v", x.after, x.hits, w.rest)
		}
	}
}

func TestBunNameBefore(t *testing.T) {
	for text, want := range map[string]string{
		`const total = `:                      "total",
		`const total = async `:                "total",
		`{ price: function `:                  "price",
		`this.#load = async (a, b = f(1)) =>`: "#load",
		`items.map(`:                          "items.map(...)",
		`app.get("/cart/:id", auth, async `:   `app.get("/cart/:id", ...)`,
		`setTimeout(x => x, `:                 "setTimeout(...)",
		`[1, `:                                "<anonymous>",
		`return `:                             "<anonymous>",
		`return (async `:                      "<anonymous>",
		``:                                    "<anonymous>",
	} {
		if got := nameBefore(text); got != want {
			t.Errorf("%q: %q, want %q", text, got, want)
		}
	}
}

// A function without any name is told by the one around it.
func TestBunAround(t *testing.T) {
	for text, want := range map[string]string{
		"export function withRequestId(fetch) {\n  return async (request) => ":                                "withRequestId",
		"function f() {\n}\nexport async function g(a = h(1)) {\n  if (a) {\n    const b = 1;\n\n    return ": "g",
		"class Pool {\n  a() {\n  }\n  async connect(url) {\n    for (const u of url) {\n      (async () => ": "connect",
		"const make = (a) => {\n  other(() => {\n    return ":                                                 "make",
		"const o = {\n  open: async function() {\n    return ":                                                "open",
		"on(\"x\", function(a) {\n  return ":                                                                  "",
		"function f() {\n}\nreturn ":                                                                          "",
		"":                                                                                                    "",
	} {
		if got := around(text); got != want {
			t.Errorf("%q: %q, want %q", text, got, want)
		}
	}
}

// The line of an async function is the one with its name, however long the list of its parameters.
func TestBunHead(t *testing.T) {
	for text, want := range map[string]int{
		"async function sell(a, b = f(1)) {":       14,
		"const sell = async (a) => {":              7,
		"const sell = async a => {":                5,
		"items.map(async (a) => a":                 7,
		"async function sell(\n  \U0001f600a\n) {": 10,
		"function sell(":                           0, // not async: it begins with the parameters
		"items.map((":                              0,
		"const price = (":                          0,
	} {
		if got := headLen(text); got != want {
			t.Errorf("%q: %d, want %d", text, got, want)
		}
	}
}

// What Bun makes of a source file has other lines: no types, no comments, other quotes, statements of the top level moved.
func TestBunLines(t *testing.T) {
	src := "// prices \U0001f600\nimport { db } from './db';\ntype Cart = {\n  n: number;\n};\n\n/* the\n   total */\nexport function total(c: Cart): number {\n  return c.n * 19;\n}\n\n" +
		"export const name = (c: Cart): string => 'é' + c.n;\nexport class Shop {\n  private left = 3;\n\n  async sell(c: Cart): Promise<void> {\n    await db.put(c);\n  }\n}\n"
	running := "export function total(c) {\n  return c.n * 19;\n}\nexport const name = (c) => \"é\" + c.n;\nexport class Shop {\n  left = 3;\n  async sell(c) {\n    await db.put(c);\n  }\n}\nimport { db } from \"./db\";\n"
	f := align(running, src)
	for at, want := range map[string]int{"function total": 9, "return c.n": 10, "(c) =>": 13, "sell(c)": 17, "await": 18, "import": 2} {
		if got := f.line(len([]rune(running[:strings.Index(running, at)]))); got != want {
			t.Errorf("%s: line %d, want %d", at, got, want)
		}
	}
	if got := linesOf("a\n\U0001f600\nb").line(5); got != 3 {
		t.Errorf("line %d, want 3", got)
	}
}

func TestBunVotes(t *testing.T) {
	a, b, c := uniqueFrame("a"), uniqueFrame("b"), uniqueFrame("c")
	for _, x := range []struct {
		v             bunVotes
		known, likely bool // likely: of b
	}{
		{bunVotes{n: map[frame]float64{a: 9, b: 1}}, true, false},
		{bunVotes{n: map[frame]float64{a: 5, b: 4}}, true, true},
		{bunVotes{n: map[frame]float64{a: 3, b: 3, c: 3}}, false, false},
		{bunVotes{n: map[frame]float64{a: 3, b: 3, c: 3}, posted: true}, true, true},
	} {
		if x.v.known() != x.known || x.v.likely(b) != x.likely {
			t.Errorf("%v: known %v, likely %v", x.v.n, x.v.known(), x.v.likely(b))
		}
	}
	v, n := bunVotes{n: map[frame]float64{a: 6, b: 4, c: 1}, given: map[frame]float64{}}, map[frame]int{}
	for range 100 {
		n[v.pick()]++
	}
	if n[a] < 58 || n[a] > 62 || n[a]+n[b] != 100 {
		t.Errorf("of 100 calls: %d, %d and %d", n[a], n[b], n[c])
	}
	if (*bunVotes)(nil).known() {
		t.Error("known without a vote")
	}
}

func uniqueFrame(name string) frame {
	return unique.Make(libpf.Frame{FunctionName: libpf.Intern(name)})
}

// The memory of an app can hold anything: here noise that points to itself, read as if it were the engine's.
func TestBunNoise(t *testing.T) {
	for seed := range uint64(300) {
		rnd := rand.New(rand.NewPCG(seed, 1))
		m := make([]uint64, 1<<14)
		lo := uint64(uintptr(unsafe.Pointer(&m[0])))
		all := span{lo, lo + 8*uint64(len(m))}
		for i := range m {
			switch rnd.IntN(6) {
			case 0, 1, 2:
				m[i] = lo + 8*rnd.Uint64N(uint64(len(m)))
			case 3:
				m[i] = rnd.Uint64()
			case 4:
				m[i] = rnd.Uint64N(300) | rnd.Uint64N(300)<<32
			}
		}
		p := &jscProc{jscMem: jscMem{pid: os.Getpid(), exe: all, code: all}, fns: map[jsKey]*jsFunc{}, files: map[jsText]*jsFile{}, snaps: map[jsCode]*compiled{}, class: map[uint32]string{}}
		p.jscOffsets = jscOffsets{classInfo: 8, owner: 16, jit: 24, source: 32, unlinked: 40, names: []uint64{8, 16}, body: 8, url: 16}
		for i := range 200 { // some are what the engine would have there
			p.class[uint32(m[rnd.IntN(len(m))])] = append(jsBlocks, jsExecutables...)[i%8]
		}
		if p.u64(lo) != m[0] {
			t.Fatal("cannot read its own memory")
		}
		at := func() uint64 { return lo + 8*rnd.Uint64N(uint64(len(m))) }
		var cells, funcs []uint64
		for range 40 {
			cells, funcs = append(cells, at()), append(funcs, at())
		}
		for range 40 {
			jit := at()
			if i := (jit-lo)/8 + 1; i+54 < uint64(len(m)) {
				m[i] = 4<<32 | rnd.Uint64N(2)<<32 | 1
			}
			c := p.snapshot(jit, p.keyOf(at()))
			c.at(at())
			p.funcOf(p.keyOf(at()), time.Now())
		}
		b := unsafe.Slice((*byte)(unsafe.Pointer(&m[0])), 8*len(m))
		for n := range 60 {
			starts := make([]byte, 4*(n/16+1))
			unpackExits(b[rnd.IntN(len(b)):], starts, n, lo, n%2 == 0, all, b)
		}
		p.findBase(all, cells)
		_ = p.find(cells, funcs)
		runtime.KeepAlive(m)
	}
}
