# NOTES: companion eBPF collector for stock Parca

> **History.** This page is a record and is not kept up to date: it describes older versions, with a Parca agent beside the collector. What is open today is in [gaps.md](gaps.md); how Prioby works today is in the [docs](../README.md).

Plan (master): [plan.md](plan.md). Repo: `prioby-profiler`.

Paths follow the `prioby-profiler` layout (plan.md D17, moved 2026-12-16): `collector/`, `deploy/`, `lab/tool-matrix/`, `lab/parca/`. Entries before that date were written in `ebpf/` and `research/tool-matrix-lab/`; their paths were rewritten, their content was not.

Names: the profile types were `fireweave_net`, `fireweave_fsync` and `fireweave_ping` until 2026-12-17 (plan.md D28), now `prioby_net`, `prioby_fsync`, `prioby_ping`; entries before that date keep the old names, as do the result files. Files moved on 2026-12-17 (D30): this file, `plan.md`, `IMPLEMENTATION.md` and `release-readiness.md` to `docs/project/`, `compare.mjs` to `tools/compare/`, the lab compose file to `lab/compose.yml`; older entries were rewritten to the new paths.

## Phase 0: pinned versions (2026-12-14)

These are the versions that the 8-language lab ran, and the latest releases on 2026-12-14.

| Repo | Pin | Commit |
|---|---|---|
| parca-dev/parca (server) | v0.30.1 | d9b8bc4f4304a451c300d9391d5904b110fc5627 |
| parca-dev/parca-agent | v0.52.1 | 37014a9f9e925b509c8fc86d23ddf04a5c12e956 |
| parca-dev/opentelemetry-ebpf-profiler (Parca's fork, not upstream OTel) | pseudo-version from go.mod | e145e0e53748f97a18d4692291520a827b10336a |

The `go.mod` lines in parca-agent v0.52.1:

```
47:	go.opentelemetry.io/ebpf-profiler v0.0.0-20260521154712-1c639f04d7da
213:replace go.opentelemetry.io/ebpf-profiler => github.com/parca-dev/opentelemetry-ebpf-profiler v0.0.202641-0.20261204014608-e145e0e53748
16:	github.com/cilium/ebpf v0.22.0
```

Go version: `go 1.26.0` (both parca and parca-agent).

Note: the agent uses Parca's fork of the OTel eBPF profiler (a `replace` line). If the collector imports the library (Phase 1 question 7), it must import the same fork and commit.

**Done (2026-12-15):** `collector/go.mod` uses this exact `replace` line, so `go.sum` checks the module hash and the build no longer reads the local clone. The module files are the same as the clone at e145e0e5 (`diff -r`; only nested modules and test data, which module zips leave out, differ).

## Who the collector is for

**Decided 2026-12-16: customer-facing — Prioby will be published** (plan.md D16). Distribution obligations in Phase 8 now apply; the publish checklist is plan.md P10.

The cost of either answer is now known: **app settings required: none.** In Phase 6, the collector named Java, .NET and Python functions in apps that were started with no perf-map or profiler settings (`tm-java-plain`, `tm-dotnet-plain`, `tm-python-plain`). So the decision no longer changes the build; it only changes support and licensing (Phase 8).

## Phase 1: data-path map (read from the pinned code, 2026-12-14)

Paths: S = parca/, A = parca-agent/, P = opentelemetry-ebpf-profiler/.

1. **eBPF C.** The unwinders are in P `support/ebpf/` (one file per runtime, plus `off_cpu.ebpf.c` and `generic_probe.ebpf.c`; prebuilt `tracer.ebpf.arm64` / `.amd64`). They are loaded by P `tracer/tracer.go:555-566`. A has one own C file, `probes/bpf/probe.bpf.c` (timing uprobes, no stack).
2. **Wire format.** arrow-v2 calls `ProfileStoreService.WriteArrow` (A `reporter/parca_reporter.go:1846`). The server handles it at S `pkg/profilestore/profilecolumnstore.go:272`. A's reporter maps only "samples" and "off_cpu" to type names and drops any other type (A `reporter/parca_reporter.go:476`). So a custom type cannot go through A's reporter.
3. **Type names: no fixed list.** The name is `name:sample_type:sample_unit:period_type:period_unit[:delta]`, built from the data (S `pkg/parcacol/querier.go:805-815`; WriteRaw: S `profilecolumnstore.go:202-208`). WriteRaw requires only the `__name__` label (S `pkg/normalizer/normalizer.go:508-530`). No part may contain ":".
4. **Names.** The runtime frames (HotSpot, .NET, Python, V8, Ruby, PHP, ...) are named **in the agent** by P `interpreter/*` (for example `interpreter/hotspot/instance.go:922`). Native frames go **unsymbolized** (address + build ID); the server names them at query time from uploaded debuginfo (S `pkg/parcacol/querier.go:1163-1229`, `pkg/symbolizer/symbolizer.go:194-222`). Nothing in S, A or P reads perf maps (grep: no `/tmp/perf`). The server accepts frames that already carry function names.
5. **Write API for the collector:** `POST /api/profiles/writeraw` (gRPC `parca.profilestore.v1alpha1.ProfileStoreService/WriteRaw`, S `proto/parca/profilestore/v1alpha1/profilestore.proto:14-19`). Payload: pprof (gzip accepted) plus series labels with `__name__`.
6. **Auth: none.** The gRPC server has only metrics and logging interceptors (S `pkg/server/server.go:105-118`). The bearer-token flags are client-side, for forwarding (S `pkg/parca/parca.go:127-128, 837-853`). Any sender is accepted. Risk for production: anything that can reach the port can write; put a proxy with auth in front.
7. **Library reuse: yes.**
   - `tracer.Probe` (P `tracer/probes.go:386-397`) plus `ProbeContext.RegisterCollectTrampoline(meta, ProbeKProbe)` (P `tracer/probes.go:266-370`): our own kprobe writes a u64 into `ext_probe_value` and tail-calls `kprobe__external` (P `support/ebpf/generic_probe.ebpf.c:56-67`), which unwinds the stack with the runtime unwinders.
   - The kprobe unwinder chain loads unconditionally (P `tracer/tracer.go:560-566`); the doc comment at P `tracer/probes.go:446-449` ("needs off-CPU") is out of date.
   - Import path: `go.opentelemetry.io/ebpf-profiler`, replaced by Parca's fork at e145e0e5.
   - What it costs: a second Tracer (with its own process manager) on the host; the API "MAY change at any time" (P `VERSIONING.md`).
   - Licenses: the Go code is Apache-2.0; the eBPF C is GPL-2.0 (P `support/ebpf/LICENSE`, `SEC("license") = "GPL"`). The collector binary embeds that eBPF C: **flag for Phase 8.**
   - Kernel: 5.10+ (P `collector/config/config_linux.go:168-172`), BTF, root or CAP_SYS_ADMIN.
8. **Scrape targets:** HTTP pprof endpoints only, from any language (S `pkg/scrape/scrape.go:602` uses `profile.ParseData`; config S `pkg/config/config.go:148-190`). No JFR or async-profiler formats. So Track B: Java and .NET have no path into Parca unless something serves pprof over HTTP.

**Recommendation:** a collector outside the agent can get Java/.NET/Python/Node names **without app settings** by importing P and using the trampoline. Native frames (Go, Rust) go to the server as address + build ID; the stock agent uploads their debuginfo.

## Phase 2: build shape

**Shape: a companion that imports Parca's fork of the OTel profiler** (P at e145e0e5) and uses `RegisterCollectTrampoline` (P `tracer/probes.go:266`). Reason: it is the only shape that names Java/.NET/Python without app settings, and the server accepts any sender at WriteRaw (S `pkg/server/server.go:105-118`).

- App settings that this shape requires: **none expected** (Phase 6 confirms).
- The send-side stack: our kprobe on `tcp_sendmsg` tail-calls the trampoline with a round ID as the value. Our own ring buffer carries `{round ID, duration}` when the round closes, and the collector joins the two.
- No fork. No server change.

## Phase 3: DB / network wait probe design (as built: collector/bpf/net.bpf.c)

- **Hooks:** kprobe `tcp_sendmsg`, kprobe + kretprobe `tcp_recvmsg`, kprobe `tcp_close`, kprobe `futex_wake_mark` (hand-off threads, below). They are kprobes, not fentry, because a tail call into `kprobe__external` needs the same program type (kprobe).
- **Round logic (ported from rawebpf/probes.bt):**
  - The first send after a reply starts a round.
  - The last reply bytes before the next send end it.
  - The return value is read as `int`, so -EAGAIN is not a reply.
  - `tcp_close` closes the round and deletes the socket.
- **Maps and limits:**
  - `rounds`: LRU hash, socket pointer → round, 65,536 entries (below 8 CPUs 8,192 per CPU). An evicted round is lost, never wrong.
  - `rsk`: LRU, thread → socket, 16,384 entries.
  - Ring buffer: 4 MiB (2 MiB up to 6 CPUs). When it is full, the round is lost and shows in the "unjoined" counter.
- **Client sockets only:** a socket whose local port is a listening port in its network namespace is a server's and is skipped. The `listeners` map (netns inode, port) is filled from `/proc/<pid>/net/tcp` and `tcp6`, one pid per namespace, at start and every 10 s; a kprobe on `inet_csk_listen_start` adds new listeners at once. Before 2026-12-17 the test was "local port in the ephemeral range", which timed gRPC servers on 50051 as clients. Shortcut: a closed listener stays in the map until LRU eviction.
- **HTTP/2:** the first send on a connection, and the first send after a reply, is checked for the client preface or HTTP/2 frame headers (RFC 9113 §4.1 rules: length, reserved bit, stream id per type). Such a connection is marked and never timed. Go gRPC clients are timed per call instead (`grpc.go`, see "Online Boutique (2026-12-17)").
- **Stack:** at the start of each round, the probe writes the round ID into `ext_probe_value` and tail-calls the trampoline. The profiler unwinds the **send-side** stack and names the runtime frames (Java, .NET, Python, Node, Ruby, Go from gopclntab). Native frames (Rust) go to the server as address + GNU build ID.
- **Duration:** the ring buffer carries `{round ID, send-to-last-reply ns, pid, dport}` when the round closes. The collector joins it to the stack by round ID (`join.go`, unit-tested). Either side can arrive first; unmatched halves expire after 30 s.
- **Sent to Parca** (WriteRaw, every 10 s):
  - `fireweave_net` with sample types `net_wait/nanoseconds` and `calls/count`;
  - labels `comm`, `pid`, `container_id`, `dport`.
- **Failure modes:**
  - No permission: the probe fails to load, and the collector exits with "probe … failed".
  - Kernel < 5.10: the tracer refuses to start.
  - Missing stack or unknown process: the round is lost (unjoined).
  - Parca unreachable: "write: …" is logged and that flush is dropped.
- **Per-language prediction:**
  - Named: Java, .NET (async and blocking), Python (normal and asyncio), Go DB, Rust.
  - App level only: Node (a library sends later), the Go HTTP client (a separate goroutine), Ruby and Bun (no names).

## Phase 4: build (collector/)

- **Code:**
  - `bpf/fsync.bpf.c`, `bpf/net.bpf.c`: our eBPF, GPL-2.0;
  - `probes.go`: `tracer.Probe` + trampoline;
  - `join.go`: round-ID join;
  - `profile.go`: pprof;
  - `writer.go`: WriteRaw;
  - `main.go`: the tracer runs **without perf sampling**;
  - `join_test.go`: self-test of the join and the pprof build.
- **Build:** `docker build -f collector/Dockerfile -t fwcollector .` from the repo root. It runs bpf2go (clang), `go test` and a static Go build. Go 1.26 is pinned; bpf2go is a `tool` in go.mod at cilium/ebpf v0.22.0.
- **Shortcut:** arm64 only (`bpf/vmlinux.h` is dumped from the lab kernel). For amd64, add a per-arch vmlinux.h.
- **Smoke test (fsync), passed:** Go app, 20 s. The collector named `saveReceiptSync` at 91% of the true time; stock Parca off-CPU 84%. It counted 2,954 of 2,979 calls.
- **Failure signatures:**
  - `load tracer: … check capabilities`: CAP_SYSLOG is missing.
  - `sched monitor: … neither debugfs nor tracefs are mounted`: mount /sys/kernel/debug.
  - Traces flow but Java/.NET/Python frames are unnamed: CAP_CHECKPOINT_RESTORE (or SYS_ADMIN) is missing. **This one is silent: no log line.**

## Phase 5: server acceptance (no server change)

- `fwcollector -ping` wrote `fireweave_ping`, and `GET /api/profiles/types` listed it at once.
- The real types are queryable through the same gRPC QueryService that the UI uses:
  - `fireweave_net:net_wait:nanoseconds:calls:count:delta` and `fireweave_net:calls:count:calls:count:delta`;
  - `fireweave_fsync:fsync_wait:nanoseconds:calls:count:delta` and `fireweave_fsync:calls:count:calls:count:delta`.
- Labels: `comm`, `pid`, `container_id` (the full Docker ID), `dport` (net only).

## Phase 6 + 7: acceptance on the judge (lab/tool-matrix/fw-judge.mjs)

**Run:** `results/fw-2026-12-14T13-44-33-815Z.json`. The collector was deployed with `lab/compose.yml` (no --privileged), 45 s per app, against each app's own `/stats`. The apps were started **with no profiler or perf-map settings**. Stock Parca (agent v0.52.1, off-CPU on) was scored from the same run. Raw eBPF is the earlier bpftrace run (it needed perf-map settings). A privileged run 25 minutes earlier (`fw-2026-12-14T13-19-25-210Z.json`) gave the same verdicts in every cell.

Threshold: found ≥ 10% of the true time, partly ≥ 1% or per app only (as in judge.mjs).

| Language | DB (collector / stock Parca / raw) | Network (collector / stock Parca / raw) | Disk time (collector / Parca / raw) | fsync calls counted / true |
|---|---|---|---|---|
| Java | ✓ 99% / ✓ 93% / ✓ 98% | per app / ✓ 87% / ✓ 99% | ✓ 93% / ✓ 94% / ✓ 88% | 1,179 / 1,179 |
| .NET async | **✓ 100%** / ✕ 0% / ✓ 99% | **✓ 100%** / ✕ 0% / ✓ 99% | ✓ 93% / ✓ 83% / ✓ 90% | 1,087 / 1,087 |
| .NET blocking | ✓ 100% / ✓ 88% / ✓ 100% | ✓ 100% / ✓ 85% / ✓ 100% | | |
| Go | **✓ 100%** / ✕ 0% / ✓ 99% | per app / ✕ / per app | ✓ 94% / ✓ 81% / ✓ 94% | 2,242 / 2,244 |
| Python | ✓ 94% / ✓ 56% / ✓ 92% | ✓ 99% / ✓ 56% / ✓ 99% | ✓ 87% / ✓ 52% / ✓ 89% | 1,147 / 1,147 |
| Python asyncio | **✓ 89%** / ✕ 0% / ✓ 70% | **✓ 97%** / ✕ 0% / ✓ 88% | | |
| Node.js | per app / ✕ / per app | per app / ✕ / per app | ✓ 94% / ✓ 83% / ✓ 91% | 2,206 / 2,206 |
| Rust blocking | ✓ 99% / ✓ 84% / ✓ 99% | ✓ 99% / ✓ 85% / per app | ✓ 93% / ✓ 103% / ✕ | 1,186 / 1,186 |
| Rust async | ✓ 100% / ✓ 80% / ✓ 100% | per app / ✓ 83% / ✓ 100% | | |
| Ruby | per app / ✕ / per app | per app / ✕ / per app | ✕ (per app count only) | 1,068 / 1,068 |
| Bun | per app / ✕ / per app | per app / ✕ / per app | ✕ (per app count only) | 2,245 / 2,246 |

**Gates:**
- **Phase 4: passed.** DB-wait names the function in Java, .NET, Python, Go and Rust (blocking and async). It shows only the app for Node, Ruby and Bun.
- **Phase 6: passed.** The collector beats stock Parca on DB exactly where Phase 3 predicted: Go, .NET async, Python asyncio (0% → 89–100%). It is equal or better everywhere else.
- **Phase 7: passed with two new limits.** Disk counts are exact per app in all 8 languages (99.9–100%).

**New limits found (not predicted):**
- **Java network: per app only.** The JDK HttpClient writes the request from its own executor thread (`SequentialScheduler` → `DelegatingExecutor`), so `getShippingQuote` is not on the send-side stack. Stock Parca off-CPU finds it (87%), because the calling thread blocks inside `getShippingQuote`. Raw eBPF named it (99%) the same way: off-CPU wait on the blocked caller thread, not send-side timing.
- **Rust async network: per app only.** hyper's connection task writes from a tokio worker thread. Stock Parca finds it at 83% and raw eBPF at 100%, both by off-CPU wait: the test app drives it with `block_on`, so the caller thread blocks. A real async server with no blocked thread would not show it this way.
- **Together:** collector + stock Parca name every DB and network problem except Go HTTP, Node.js, Ruby and Bun (per app only).
- **These two are not collector results; they need the agent's off-CPU recording.** The stock agent records waits only with `--off-cpu-threshold` > 0, and **the default is 0 (off)** (A `flags/flags.go:178`). The value is a **probability** (0–1) that a thread switch is recorded, not a time limit: the eBPF code drops the event when a random number is above it, with no minimum wait time (P `support/ebpf/off_cpu.ebpf.c:42`). The agent writes the raw wait time with no scaling (A `reporter/profiletypes.go:62`), so at 0.1 Parca shows about 10% of the real wait. Our lab agent ran with 1 (every event) in all runs.
- **Recommendation (review, 2026-12-15; owner to confirm): use the agent's off-CPU recording; do not add an off-CPU stage to the collector.** A collector stage would duplicate the agent and would still not find real async Rust (see accepted gaps).
- **Sampling test** (`lab/tool-matrix/results/offcpu-p{1,0.1,0.01}/`: Java + Rust, DB and network, 45 s each, same script; agent CPU from `docker stats` every ~7 s during the run, so idle seconds are included):

  | `--off-cpu-threshold` | agent CPU, % of one core: median (mean, max) | Parca value, % of real wait | × 1/p | function named |
  |---|---|---|---|---|
  | 1 | 8.2 (9.4, 26.8) | 80–144% | 80–144% | 6 of 6 |
  | 0.1 | 2.2 (3.2, 13.0) | 11–14% | 110–140% | 6 of 6 |
  | 0.01 | 1.1 (2.2, 20.0) | 1–3% | 100–300% | 6 of 6 |

  **Recommended setting: 0.1.** It uses about a quarter of the CPU of 1 and names the same functions; the time estimate (× 10) was within +40%. At 0.01 the names stay correct but the times are noise. Readers must know that the Parca values are 10% of the real wait. The judge's "≥ 10% of the true time" rule does not fit sampled data (at 0.01 it gives "!" although the function is correct). Not measured: other loads, a real node.

**What was wrong in my first runs, and fixed:**
1. The first full run had a ~3-minute gap in **stock Parca** data (all containers, 12:51–12:53:45, no agent or server log line). That is why .NET and Go showed 0% for stock Parca there. The next 3 runs had no gap. Cause unknown.
2. The judge window started 1 s before the load, but a flush is stamped with the start of its 10 s interval. Up to 10 s of data fell outside, so the first counts looked lossy (Node 85%). With the window opened one interval earlier, all counts are exact. An in-kernel counter that I added for this was not needed and was removed.

**Rust disk** is named (93%): the server symbolizes Rust's native frames from the debuginfo that the stock agent uploads, inline frames included. So the "needs DWARF" concern from the plan does not apply when the collector runs next to stock Parca.

## Track B: memory by Parca pull mode

- **Go: passed.** `job="tm-go"` scrapes `host.docker.internal:9103/debug/pprof` (`lab/parca/parca.yaml`). After 30 s of `/memory` load, `renderCatalogRows` held:
  - 97% of `memory:alloc_objects:count:space:bytes`;
  - 96% of `inuse_objects`;
  - 75% of `inuse_space`;
  - 64% of `alloc_space`.
- Labels: `job`, `instance`. App change: the one import line `_ "net/http/pprof"`.
- **Java, .NET: no path.** Phase 1 question 8 says that Parca scrapes only HTTP pprof (`pkg/scrape/scrape.go:602`).

## Phase 9: deploy and measured overhead (Docker Desktop VM, kernel 7.0, 15 CPUs; not a production node)

- **Deploy:** `docker compose -f lab/compose.yml up -d --build`.
- **Rollback:** `docker compose -f lab/compose.yml down`. Stock Parca does not depend on the collector.
- **Health:**
  - The container healthcheck runs `fwcollector -ping` every 5 min (proves the write path).
  - Log lines: `probe fsync_wait attached` / `probe net_wait attached` = OK; `probe … failed: …` = the collector exits; `write: …` = a flush was lost; `flushed N series; traces=… unjoined=…` every 10 s.
- **Minimum privileges (tested):**
  - capabilities BPF, PERFMON, SYS_PTRACE, SYS_RESOURCE, SYSLOG, CHECKPOINT_RESTORE;
  - `pid: host`, `cgroup: host`, /sys/kernel/debug mounted;
  - no --privileged, no SYS_ADMIN.
  - Each missing piece and its symptom are listed under Phase 4. Kernels older than 5.9: use SYS_ADMIN.
- **Resource use during load on 2 apps** (docker stats, 7 samples, % of one core):

  | | CPU | Memory |
  |---|---|---|
  | fwcollector | 3.9–8.6% (about 5%) | 214–228 MiB |
  | stock parca-agent (off-CPU on, `--off-cpu-threshold=1` = every event; the default is off) | 8–28% | 454–483 MiB |

- **App request rate, collector off vs on** (30 s, 8 workers, 2 rounds each): Go 7,488 → 7,546 (+0.8%), .NET 7,531 → 7,648 (+1.5%). No measurable cost; the difference is noise. The load is wait-heavy (DB, network, fsync); a CPU-bound app with very high send rates was not measured.
- **Log:** `lab/tool-matrix/results/run-fw-overhead.log`.

## Phase 8: licensing (not legal advice)

**Nothing copied.** None of the 51 significant lines of `collector/bpf/*.bpf.c` occur in `opentelemetry-ebpf-profiler/support/ebpf/*.{c,h}` or `parca-agent/probes/bpf/*.c` (line-by-line comparison, 2026-12-14). The probe logic is ported from our own `rawebpf/probes.bt`.

| Part of the fwcollector binary | License | Source |
|---|---|---|
| Our Go code (`collector/*.go`) | ours (none chosen yet) | this repo |
| Our eBPF C (`collector/bpf/*.bpf.c`, compiled in by bpf2go) | GPL-2.0 (`SPDX` header; `SEC("license") = "GPL"`, which the kernel requires for the GPL-only helpers and for tail-calling the profiler's GPL program) | this folder |
| OTel eBPF profiler, Parca fork e145e0e5, Go code | Apache-2.0 (`LICENSE`, plus third-party texts in `LICENSES/`) | `opentelemetry-ebpf-profiler/` |
| Profiler eBPF object `support/ebpf/tracer.ebpf.arm64` (embedded with `go:embed`) | GPL-2.0 (`support/ebpf/LICENSE`) | `opentelemetry-ebpf-profiler/support/ebpf/*.c` |
| cilium/ebpf v0.22.0 | MIT | Go module |
| google/pprof | Apache-2.0 | Go module |

**What we owe:**
- **Internal use only** (we run the binary on our own hosts): GPL-2.0 and Apache-2.0 obligations start on distribution, so nothing is owed. Keep the source and the pinned commits anyway.
- **If we distribute the binary or image** (for example, to customers):
  1. Give the complete corresponding source of both GPL-2.0 eBPF parts (our `bpf/*.bpf.c` and the fork's `support/ebpf` at e145e0e5, with the build scripts), or a written offer for it, valid for 3 years. Modified GPL files must say that they were changed.
  2. Include the Apache-2.0 license text and the third-party license texts from the fork's `LICENSES/` folder. The fork has no NOTICE file. **Correction (2026-12-16):** two modules linked into the binary do ship NOTICE files, `github.com/elastic/go-freelru` and `google.golang.org/grpc` (`GOOS=linux GOARCH=arm64 go list -deps`), so their NOTICE texts are owed.
  3. Include the MIT notice of cilium/ebpf.
- **Our Go code:** the profiler and parca-agent treat the Apache-2.0 user-space code as separate from the GPL eBPF programs that it loads into the kernel. We follow the same model, so our Go code can stay under a license that we choose. Ask counsel before relying on this for a commercial release.

## Follow-ups after review (2026-12-15)

- **Pin:** done, see Phase 0. Check run after the change: .NET and Python, all fwcollector cells Found, fsync 1038/1044 and 1075/1077 (`lab/tool-matrix/results/fw-checks/pin-check-2026-12-15.json`; kept out of `results/` so that the page keeps the 8-language run).
- **Fork bump procedure:** (1) take the `replace` line from the parca-agent release that we pin, or a newer fork commit; (2) put it in `collector/go.mod` and run `go mod tidy` with `GOOS=linux GOARCH=arm64`; (3) `docker compose -f lab/compose.yml up -d --build` (this runs `go generate`, `go test`, build); (4) run `node fw-judge.mjs` on all 8 targets and compare with the last `fw-*.json`; (5) record the new pin here. The parts of the fork that we use: `tracer.Probe`, `RegisterCollectTrampoline`, `NewTracer`, `StartMapMonitors`, `HandleTrace`, the `reporter` interfaces.
- **Silent failures, what shows them:**
  - a probe that does not attach: the process exits, and compose restarts it (restart loop);
  - full ring buffer: lost rounds show in the `unjoined` count of the flush log line;
  - missing CHECKPOINT_RESTORE (Java/.NET/Python names silently missing): **new start-up check**, the process exits with a message (tested: exit 1 without the capability);
  - broken naming for one runtime (for example after a runtime upgrade): **new frame counter**. Every 60 s the log gives `type=total/unnamed` for each frame type, for example `jvm=24488/0 dotnet=183574/0 cpython=453938/0 native=314734/314734`. A runtime whose count goes to 0 while its apps run, or whose frames become unnamed, has a broken unwinder. Native frames are always unnamed here: the server names them by build ID. In the final run, all runtime types had 0 unnamed frames, except 10–20 `v8js` frames per minute;
  - still shown only in the log line: lost profiles after a write error.
- **Probe attach failure: the process exits, by design.** We have two probes. A kernel without `tcp_sendmsg` or `vfs_fsync_range` is not a supported kernel, and a crash loop is visible; a half-working collector is not. No `--allow-partial` flag.
- **Kernel minimum: 5.10.** The profiler's own collector refuses older kernels (P `collector/config/config_linux.go:168-170`; README: "may require 5.10"). Our collector calls `NewTracer` directly, which does not check this, so 5.10 is a documented requirement, not a check. All capabilities in `compose.yml` exist from 5.9. Before 5.9, `/proc/<pid>/map_files` needed CAP_SYS_ADMIN (not CAP_SYS_PTRACE). Our start-up check accepts CHECKPOINT_RESTORE or SYS_ADMIN.
- **Stock agent permissions:** the lab agent runs `privileged: true`, as in Parca's own manifests. Its minimum capability set was not tested. It uses the same library, so it needs CHECKPOINT_RESTORE for the same reason.
- **No second CPU profiler:** the collector never calls `AttachTracer` or `EnableProfiling` (no perf sampling). The 220 MiB is the tracer's own maps and process data.
- **Provenance of the page:** the fwcollector table on the page comes from the final build (image `sha256:b58e3112…`, pin + start-up check + frame counter): `results/fw-2026-12-15T03-37-05-549Z.json` (8 languages) and `results/fw-2026-12-15T03-45-00-000Z-java-rerun.json` (Java). The page takes the newest run for each app. Verdicts are the same as in the earlier run in every cell.
- **Judge warm-up limit:** in the full run, Java was first, 30 s after the judge restarted both tools. Java fell to 46% (fwcollector DB) and 33% (stock Parca DB), with no unnamed jvm frames. The rerun without restart gave 99% and 94% again. Thus 30 s after a restart is sometimes too short for Java in both tools. The other 7 apps were within a few points of the earlier run.
- **Still open:** x86_64 and a second kernel (eBPF must run on a kernel of that architecture; this Mac cannot do it); overhead on a real node; a CI job and `git init` (this folder is not a git repo; the 3 bump commands above are the check).

## Bun track, B1 and B2 (2026-12-15; owner decision: no fork, Bun first)

**Headline: the `bun` binary has no unwind tables, so the profiler library cannot walk Bun stacks.** (1) **Root cause:** no `.eh_frame` or `.debug_frame` in `bun` → the library makes no unwind rules for it → every stack stops at the first `bun` frame, before any JavaScript. This explains the Bun results of the library-based tools (fwcollector, stock Parca). It does not explain bpftrace, which walked past that frame by frame pointers but had no names, or the Pyroscope Node library stopping Bun, which is a different problem. (2) **What already works:** JITDUMP output with 2 env vars, frame pointers in `bun`, and a frame-pointer walk that reaches JIT addresses. (3) **Cost of a fix:** a fork of the profiler library with two unwinder changes (a frame-pointer rule for ELF files without unwind tables, and frame-pointer unwinding through anonymous JIT memory), plus a **new** JITDUMP reader (none exists in the agent or the library), plus the 2 env vars in each Bun app. That is larger than the agent fork that we did not do. (4) **What a fix would not close:** Bun async DB and HTTP function names. That gap is independent: at wait time no stack holds the function, the same as Node.js. Thus Bun has two gaps, symbol names (fixable with the library fork) and async attribution (not fixable by sampling or by these probes). (5) **Version caveat:** tested with Bun 1.4.5 on arm64 only; a build with unwind tables changes the verdict. Re-check with `readelf -S bun | grep eh_frame` after each Bun upgrade.

Details:

- **B1 passed.** Bun 1.4.5 (lab image `bun-bun`) writes a JITDUMP file with two environment variables: `BUN_JSC_useJITDump=1` and `BUN_JSC_jitDumpDirectory=/tmp`. Result: `/tmp/jit-8-7.dump`, magic `DTiJ`, machine 0xb7 (aarch64), `hotLoop` records. JSC source: `OptionsList.h:149-152`, `PerfLog.cpp:165`. It is an app setting.
- **B2 failed: the library does not unwind Bun.** Every Bun stack from fwcollector and from the stock agent stops at the **first frame in the `bun` binary**. fsync: kernel → libc `fsync` → `bun+0x2c187a3` → end (`results/fw-checks/bun-b2-2026-12-15.json`, pprof from Parca). CPU: the deep stacks are kernel frames; the user part also ends at one `bun` frame. No stack has a JIT (anonymous) mapping.
- **Cause:** the `bun` binary has **no unwind tables**: no `.eh_frame`, `.eh_frame_hdr` or `.debug_frame` in 84 MB of `.text`; `.symtab` is 27 KB. The library makes unwind rules only from `.gopclntab`, `.eh_frame`, `.debug_frame` or a debug-link file (P `nativeunwind/elfunwindinfo/stackdeltaextraction.go:183-197`). Thus it has no rule for `bun` and stops.
- **Bun keeps frame pointers.** Raw eBPF (bpftrace walks frame pointers) went past that frame: disk `fsync → 0x2c187a4 → 0x2aba21c → …`, CPU `0x252b940 → 0xffff68f6bc5c → …` (JIT-like addresses) (`results/raw-2026-12-14T09-46-22-707Z.json`).
- **What a fix would need (not planned):** changes in the profiler library, which is a larger fork than the agent fork: (1) a frame-pointer rule for ELF files without unwind tables (the library already does this for Go, P `elfgopclntab.go:857`); (2) frame-pointer unwinding through anonymous JIT memory; (3) a JITDUMP reader that names those addresses; (4) the 2 env vars in each Bun app. Async DB and HTTP names stay missing after all of it (no stack at wait time).
- **Result: Bun stays an accepted gap.** fwcollector gives Bun per app: DB and network count and time per port, and exact fsync counts. No JITDUMP code was written.

## Ruby track (2026-12-16): why Ruby is not named on arm64

**Headline: a wrong offset in the profiler library makes every Ruby 3.3 stack on arm64 look like garbage collection.** This is a library bug, not a limit of eBPF. It affects fwcollector and the stock agent, because both use the same library.

- **What the stacks show:** every Ruby fsync stack ended in two placeholder frames, `(garbage collection)` → `(running)`, on 99.94% of the fsync time (tm-ruby-plain, Ruby 3.3.14, 30 s of `/disk`). The frame log counts these as named (`ruby=…/0`), so the counter did not show the problem.
- **Cause:** before it walks a Ruby stack, the eBPF code reads the `during_gc` bit from `rb_vm_t.gc.objspace` (P `support/ebpf/ruby_tracer.ebpf.c:87-118`). If the bit is set, it pushes only the GC placeholder. For Ruby 3.3 on arm64, the library uses offset **1320** (P `interpreter/ruby/ruby.go:1682`). The real offset is **1328**.
- **Evidence:**
  - Offset found from Ruby's own memory (pointer to a struct that starts with `GC.stat(:malloc_increase_bytes_limit)`): 1328 in the official `ruby:3.3.0`, `3.3.6`, `3.3.9`, `3.3.11` and `3.3.14` arm64 images; 1304 in `ruby:3.3.14` amd64, which is what the library uses there.
  - In the running app, the `during_gc` bit was set in 200 of 200 reads at 1320, and in 0 of 200 at 1328.
  - Every other Ruby version in the table has arm64 = amd64 + 24; only 3.3 has + 16.
  - Not fixed upstream: OTel main `ea51163f` and Parca fork main `e47674df` (2026-12-16) still have 1320.
- **Fix 1 tested (throwaway image):** the pinned library with only 1320 → 1328. The GC placeholders went away, but the stacks then ended at native `libruby` frames, with no Ruby frames and no error frame.

**Second problem: C-function frame on top of the Ruby stack (found with the library's eBPF debug output, `tracer.Config.VerboseMode` → `trace_pipe`).**

- **What the debug output shows** (one WEBrick thread, `server.rb:288-<tid>`): the native unwinder walks kernel → libc `fsync` → `libruby` frames 0–8, then reaches `rb_vm_exec` at frame 9 (`interpreter_offsets match 6`, `ruby: EC from TLS`). The Ruby unwinder reads the top control frame, which is the C function `IO#fsync`, and goes straight back to native (`unwind_native 9`). Native unwinding goes on to the thread start (libruby frames 10–12, libc 13–14) and ends. It never enters the interpreter again.
- **Cause:** for a C-function frame, `read_ruby_frame` saves the frame and switches to native unwinding (P `support/ebpf/ruby_tracer.ebpf.c:266-290`, "native resume"). The saved frame is pushed, and the Ruby walk continues, only when native unwinding reaches `rb_vm_exec` again. That is correct for a C function in the middle of the Ruby stack (for example `each` that yields to a block), because its native frames lie between two `rb_vm_exec` calls. It is wrong for the **top** frame: its native frames (`rb_io_fsync`, …) were already unwound before the Ruby unwinder started. So for every wait in a C method (`IO#fsync`, `PG::Connection#exec`, socket writes), the C frame and all Ruby frames are lost. The logic does not depend on the CPU type, so amd64 is probably affected too (not tested). Upstream OTel main `ea51163f` has the same code.
- **Workaround in the library, no code change:** `interp.Ruby.SkipNativeResume = true` (P `interpreter/ruby/config.go:13-16`). It pushes C-function frames inline and stops at the end of the Ruby stack. Cost: native frames below a C function in the middle of the stack are lost. Our probes do not use them. parca-agent v0.52.1 has no flag for this option.
- **Result with both fixes** (throwaway image: offset 1328 + `SkipNativeResume`; tm-ruby-plain, Ruby 3.3.14, 30 s per test, `loadgen.mjs` from a separate container; query window opened one flush interval early):

  | Ruby | Through the function | App's /stats | Calls |
  |---|---|---|---|
  | Disk `save_receipt_sync` | 4.71 s | 6.76 s (70%; /stats also times open, write, close) | 5,903 of 5,983 fsync calls (app counted 6,029) |
  | DB `list_products` (5432) | 46.4 s | 55.6 s (83%) | 7,222 of 7,225 rounds |
  | Network `get_shipping_quote` (8080) | 81.2 s | 81.8 s (99%) | 1,341 of 1,341 |

  Stack: `WEBrick … → Object#timed → Object#list_products → PG::Connection#exec → kernel`. The remaining ~1% are samples taken during real garbage collection (`(marking)`, `(sweeping)`).
- **What this changes:**
  - **Ruby is not a structural gap.** It needs two changes: (1) the arm64 offset in the library (upstream PR or fork), and (2) `SkipNativeResume` in our `collector/main.go` (one line, our code). On amd64 only (2) is probably needed (not tested). **(2) is done (2026-12-16, deployed image `sha256:e8cabfc7…`).** On this arm64 lab the deployed collector still shows the GC placeholders (15 s check, 2,976 calls) until (1) is fixed. **Regression check:** full 8-language judge on this image (`results/fw-2026-12-16T08-53-55-742Z.json`, agent `--off-cpu-threshold=1`, 0 load errors): all 60 verdicts (30 cells × fwcollector and stock Parca) are the same as in the previous build's runs, and no fwcollector percentage moved by more than 5 points. fsync counts stay exact (for example Go 2,258 / 2,260, Node.js 2,286 / 2,286).
  - **Stock Parca** cannot set `SkipNativeResume`, so it stays without Ruby names for waits until upstream changes the native-resume logic (push a top C-function frame inline on the first Ruby entry).
  - The SDK plan's Ruby phase (S4) is not needed.
  - The frame counter should count the GC placeholder frames separately, or the next failure of this kind stays silent.
  - The test image `fwcollector:ruby-skipresume-test` is kept; the build recipe is a scratch Dockerfile (pinned clone + `sed` on the two lines), not in this repo.

## Accepted gaps, scope, overhead

- **Network calls that come from another thread or from async code, with no blocked thread:** the function is not named by the collector or by the agent. This applies to real async Rust (hyper/tokio with no `block_on`), Go HTTP, Node.js, Ruby and Bun: per app only (port, count, time). Java network and the lab's async Rust are named only by the agent's off-CPU recording (see Phase 6 + 7).

See "Stated up front" in plan.md.

## Consolidation into prioby-profiler (2026-12-16; plan.md D17, IMPLEMENTATION.md Step 1)

- **Moved:** `companion/` → `collector/` with its git history (`git subtree`, from `ebpf.git` `308dfa9`); NOTES and `architecture.html` → `docs/`; `research/tool-matrix-lab` → `lab/tool-matrix/`; the results page → `lab/tools-by-language.html`; the Parca server + agent services of `parca-lab` → `lab/parca/` (project name `parca-lab` kept; the Medusa services belong to another experiment and stayed out); `coroot-lab` → `lab/coroot/`. `pyroscope-lab` was not moved: the judge uses its own `tm-pyroscope`, and the Java app downloads the Pyroscope agent at build time.
- **Judges:** the gRPC client and Parca protos now come from `lab/package.json` (`@grpc/grpc-js` 1.14.7, `@grpc/proto-loader` 0.7.15, the versions `custom_ui` used) and `lab/proto/`, not `custom_ui`.
- **Collector:** module path `github.com/kalyanChowdary2000/prioby-profiler/collector`; Docker build context is the repo root (`docker build -f collector/Dockerfile .`); deploy file `lab/compose.yml`.
- **Upstream checkouts:** `scripts/fetch-upstream.sh` checks out parca `d9b8bc4f`, parca-agent `37014a9`, profiler `e145e0e5` into the git-ignored `upstream/`.
- **Scrub:** local home paths in 14 result files were rewritten to `lab/tool-matrix/…` / `<old-lab>/…`.
- **Checks:** `npm ci` in `lab/` and the query proto load; `docker compose config` on all three compose files; collector image built from the repo root (runs `go generate`, `go test`); `fw-judge.mjs --no-restart --targets go-plain,python-plain` from `lab/tool-matrix/` against the running lab: all 24 tool verdicts (8 cells × fwcollector, stock Parca, raw eBPF) equal `fw-2026-12-16T08-53-55-742Z.json`; fsync 2,320 / 2,320 (Go), 1,066 / 1,066 (Python). Run file: `lab/tool-matrix/results/fw-checks/consolidation-check-2026-12-16.json`.
- **Not yet done:** the running lab containers were started from the old folders; they have not been recreated from `lab/parca`, `lab/tool-matrix` and `lab/compose.yml`. `ebpf.git` is not archived yet.

## P1: collector state verified (2026-12-16, IMPLEMENTATION.md Step 2)

Read-only check of `collector/` against the pins in `upstream/`.

1. **Profiler pin.** `collector/go.mod:6` and `upstream/parca-agent/go.mod:213` have the same line: `replace go.opentelemetry.io/ebpf-profiler => github.com/parca-dev/opentelemetry-ebpf-profiler v0.0.202641-0.20261204014608-e145e0e53748`. Match.
2. **eBPF licenses.** `collector/bpf/fsync.bpf.c:9` and `collector/bpf/net.bpf.c:14`: `char LICENSE[] SEC("license") = "GPL";`, both with `// SPDX-License-Identifier: GPL-2.0` on line 1. Match.
3. **Profile types.** `fireweave_ping` (`main.go:72`), `fireweave_fsync` and `fireweave_net` (`main.go:92`). No others. Match.
4. **Capability check.** `hasCap` (`main.go:194-202`) reads `CapEff` from `/proc/self/status`; `main.go:87` logs and **exits with code 1** if neither `CAP_CHECKPOINT_RESTORE` nor `CAP_SYS_ADMIN` is set (without them Java/.NET/Python frames would stay unnamed with no error). Match. (Line numbers as of Step 2; Step 4 added `-version` above them.)
5. **Network-round fixes.** Send starts or closes a round (`net.bpf.c:112-138`, `start_round` at 94); the reply is recorded on `kretprobe/tcp_recvmsg` (`net.bpf.c:152-167`); the return value is `int ret` (`net.bpf.c:153`, "a 64-bit read would not sign-extend -EAGAIN"); `tcp_close` closes the round and deletes it (`net.bpf.c:170-179`). Match.
6. **Registration points for a new profile type** (all in `collector/`):
   - the probe's sample type: `typeMeta("<sample_type>")` (`probes.go:59`, used at 72 and 106);
   - the routing switch on `SampleTypes[0].Type` in `ReportTraceEvent` (`main.go:42-52`);
   - an aggregator: `newAgg("<prioby_name>", "<sample_type>", "<unit>")` and a field in `traceReporter` (`main.go:26-31`, 92);
   - the flush call that collects every aggregator for one WriteRaw (`main.go:159`);
   - labels in `agg.flush` (`profile.go:161-168`): `__name__`, `comm`, `pid`, `container_id`, `dport`.
   No validation on our side; the Parca server accepts any type name. The judge queries types by name (`lab/tool-matrix/fw-judge.mjs`).

**Mismatch found:** only a stale path in a comment, `net.bpf.c:2` (`research/tool-matrix-lab/rawebpf/probes.bt`), fixed to `lab/tool-matrix/rawebpf/probes.bt`. No bug tickets.

## Step 1b: one judge, a reproducible lab (2026-12-16, plan D21, D24, D25)

- **Judged containers are compose services now.** The six one-off `docker compose run` containers were read with `docker inspect` and written as `plain`-profile services in `lab/tool-matrix/apps/<lang>/compose.yml`: `java-plain` (entrypoint `java`, no `-javaagent`), `dotnet-plain` (`CORECLR_ENABLE_PROFILING=0`, `LD_PRELOAD=""`), `go-plain` (`PYROSCOPE=off`, port 9113), `tm-python-plain` (`PY_ONCPU=true`, `PYROSCOPE=off`), `tm-ruby-plain` (`PYROSCOPE=off`), `node-noflags` (no perf-map flags). `tm-rust` and `tm-bun` were already services. Start one with `docker compose -f apps/<lang>/compose.yml up -d <service>`.
- **Agent setting recorded.** The judged agent ran with `--off-cpu-threshold=1`, set by an environment variable that was not in the repo. `lab/parca/.env` now holds `AGENT_OFF_CPU=1` and `AGENT_SAMPLING_HZ=19`.
- **Go memory.** Parca's `tm-go` scrape job pointed at port 9103 of the old Pyroscope-on `tm-go` container; the judged `tm-go-plain` had no memory data in Parca. New scrape job `tm-go-plain` → port 9113 (`lab/parca/parca.yaml`).
- **Pyroscope SDK in the apps (D25).** Go, Python, Ruby, Java, .NET and Bun have it switched off in the plain services. Node and Rust have no off switch: their agents run and their uploads fail with no server, as in the saved baseline.
- **`fw-judge.mjs` scores CPU and memory** for stock Parca (ported from `judge.mjs`, Parca rows only; same thresholds; window `[start − 1 s, end + 12 s]` as in `judge.mjs`). The collector cells for CPU and memory stay empty: it records waits only. Default `--kinds` is now all five.
- **Removed:** `lab/tool-matrix/judge.mjs` (also its `--raw` bpftrace mode, so `results/raw-*.json` are frozen too), the `tm-pyroscope` service, `lab/coroot/` (D24). Frozen results kept.
- **Lab recreated from the repo**: `lab/parca` (server + agent), the 8 judged apps, `lab/compose.yml`. All 8 apps answer `/stats`.
- **Check run** `lab/tool-matrix/results/fw-2026-12-16T10-26-37-143Z.json`, all 8 targets, all 5 kinds, 0 errors. Against `fw-2026-12-16T08-53-55-742Z.json` (waits, fwcollector and Parca) and the newest `judge-*.json` per target (Parca CPU and memory): 73 of 76 verdicts the same. Differences:
  - go-plain Parca memory ✕ → ✓ (99% of `inuse_objects`): expected, the new scrape job.
  - python-plain Parca DB async ✕ → partly (0% → 2% of the true time): at the 1% line.
  - rust Parca memory ✓ → partly (36% → 29%) in that run, which used the collector's early window (start − 11 s). With the `judge.mjs` window, `fw-2026-12-16T10-31-18-315Z.json` (Rust, all 5 kinds): ✓ 31%. Close to the 30% line.
- `tools-by-language.html` rebuilds (160/160 boxes).

## Rename to `prioby` (2026-12-16, plan D27)

Binary `/prioby`, image `prioby` (published later as `ghcr.io/kalyanchowdary2000/prioby`), container and compose project `prioby` (`lab/compose.yml`). The `-ping` health sample now has `comm="prioby"`. Profile types stay `fireweave_*` (D4). Earlier sections and results use the old name `fwcollector`. Deployed image `sha256:eebbb9fa…`; the judge restarts the container `prioby`.

Same image: P4 step 0, the frame log counts the library's GC placeholder frames as `<type>-gc` (`collector/stats.go`). On the unpatched library, 40 s of `/disk` + `/db` on `tm-ruby-plain` gave `ruby-gc=38446/0` and no `ruby=` frames at all: every Ruby frame is a placeholder.

## P4: Ruby names fixed in the collector (2026-12-16, IMPLEMENTATION.md Step 3)

- **Vendored profiler:** `third_party/opentelemetry-ebpf-profiler`, `git subtree add --squash` of Parca's fork at `e145e0e53748` (squash `42fa9f7b`, merge `92aececa`); identical to `upstream/opentelemetry-ebpf-profiler` (`diff -r`). Our patch is its own commit `19db4f57`: `interpreter/ruby/ruby.go:1682` `gc_objspace` 1320 → 1328 (Ruby 3.3, arm64 branch only). `collector/go.mod`: `replace go.opentelemetry.io/ebpf-profiler => ../third_party/opentelemetry-ebpf-profiler`; `go mod tidy` (GOOS=linux GOARCH=arm64) removed only the fork's two `go.sum` lines. The Dockerfile copies `third_party/` before `go mod download`. Image `sha256:ba6c8da2…`.
- **Frame log:** `ruby-gc=90/0 ruby=101493/0` (was `ruby-gc=38446/0` and no `ruby=` frames). GC placeholders are 0.09% of Ruby frames: real GC samples only.
- **Judge, `tm-ruby-plain`** (`results/fw-2026-12-16T10-40-34-141Z.json`, `--kinds disk,db,net`): disk ✓ 79% (1,142 of 1,156 fsync calls in `save_receipt_sync`), DB ✓ 84%, network ✓ 99%. Before: ✕ / per app / per app. NOTES Ruby track test image: 70 / 83 / 99%. **Gate met.**
- **Interpreter lock and the 5-kind load:** with `/cpu` and `/memory` in the same load (the default since Step 1b), Ruby disk was 34% (`fw-2026-12-16T10-38-58-436Z.json`, still ✓, 787 / 820 fsync calls named) and Python disk fell 85% → 59% (`fw-2026-12-16T10-26-37-143Z.json`). The other 6 languages stayed at 93–97%. The `/stats` time of the disk function then includes waiting for the GVL/GIL behind `/cpu` requests; fsync time does not change. Verdicts do not change; read Python and Ruby disk percentages from a `--kinds disk,db,net` run.
- **Stock Parca for Ruby stays at 0%** (CPU, disk, DB, network): the stock agent ships the unpatched library. Only our collector has the fix. An upstream PR would fix both.
- **Rebase cost per profiler release:** one line in one file (`interpreter/ruby/ruby.go`, Ruby 3.3 arm64 branch). Check whether upstream already fixed it before re-applying. Ruby 3.3 amd64 (1304) and other Ruby versions were not measured.
- **Ruby CPU from the collector, `-ruby-cpu` (2026-12-20, gap COV-5):** off by default. It attaches the vendored tracer's own perf sampling (`AttachTracer` + `EnableProfiling`, 19 Hz cpu-clock on every CPU) and keeps in `ReportTraceEvent` only the `samples` traces with a Ruby frame, sent as `prioby_cpu` with the Bun SDK's types (`samples`/`count` and `cpu`/`nanoseconds`, period 1e9/19), so compare and the app page use it in place of the agent's CPU as for Bun. The BPF sampler has no PID filter: every process on the host is unwound and dropped in user space if it has no Ruby frame, so the cost is about the agent's own CPU profiling. A Ruby-only filter would need a PID map checked in `native_tracer_entry` (a vendored BPF change) fed from the process manager, which learns PIDs only from traces: not done. Known limits: the page and compare still call it "JS CPU (Bun SDK)"; Ruby threads with no Ruby frame (native helper threads) are dropped; not yet run in the lab (accuracy and cost unmeasured).

## Step 4: x86_64 build and `-version` (2026-12-16)

- **eBPF for both arches:** `collector/bpf/vmlinux.h` is now a wrapper that includes `arm64/vmlinux.h` (the lab kernel dump, moved) or `x86/vmlinux.h` by `__TARGET_ARCH_*`, which bpf2go defines per `-target` (cilium/ebpf v0.22.0 `cmd/bpf2go/gen/target.go`: amd64 → x86). `x86/vmlinux.h` is `include/x86_64/vmlinux_6.19.h` from `github.com/libbpf/vmlinux.h` at `c32912840154` (generated from kernel BTF); CO-RE relocates offsets at load time. `probes.go`: `bpf2go -target amd64,arm64`.
- **`-version`:** `var version = "dev"`, set by `-ldflags "-X main.version=$VERSION"` (Dockerfile `ARG VERSION`).
- **Multi-arch image:** the build stage runs on the builder's arch (`--platform=$BUILDPLATFORM`) and cross-compiles with `GOARCH=$TARGETARCH`; tests run natively. `docker buildx build --platform linux/arm64,linux/amd64 --build-arg VERSION=v0.1.0-dev -f collector/Dockerfile .` built both; `/prioby` ELF machine `b7` (AArch64) and `3e` (x86-64); `-version` prints `v0.1.0-dev` on both (amd64 under emulation).
- **Not tested:** loading the x86 eBPF objects on an x86 kernel (needs an x86 node, Step 6 / P9).
- **Check (arm64 image `sha256:a9e6742f…`):** `fw-judge.mjs --targets go-plain,python-plain --kinds disk,db,net` (`results/fw-2026-12-16T10-45-38-512Z.json`): all 24 verdicts equal `fw-2026-12-16T08-53-55-742Z.json`; fsync 2,287 / 2,295 (Go), 994 / 996 (Python).

## Step 5: release files (2026-12-16, P10, D26, D27)

- Added `LICENSE` (Apache-2.0, text from the vendored profiler), `collector/bpf/LICENSE` (GPL-2.0, text from the profiler's `support/ebpf/LICENSE`), `GPL-SOURCE.md`, `README.md`, `SECURITY.md`, `docs/install.md`, `CHANGELOG.md` (v0.1.0, not released).
- **Third-party licenses** in `licenses/` (not `THIRD_PARTY/`: on a case-insensitive macOS file system that is the same folder as `third_party/`; a first script run deleted `third_party/` from the working tree, restored from git and checked with `diff -r`). `scripts/third-party.sh` runs `go list -deps` for linux/arm64 and linux/amd64 in `golang:1.26`: 42 modules. NOTICE files owed and copied: `github.com/elastic/go-freelru`, `google.golang.org/grpc`. The phase P10 table said 43 modules for arm64 only; the script's count is 42 across both arches (not re-checked which one differs).
- **Correction to the P1 section above:** a missing `CAP_CHECKPOINT_RESTORE` makes the collector exit with code 1 (plan §4.3 was right).
- **Install doc tested as written** (the local `prioby` image and `--network parca-lab_default` instead of the published image): probes attached, first flush after 10 s, `-ping` → `ping ok`, `-version` → `v0.1.0-dev`, and Parca's `/api/profiles/types` listed `fireweave_fsync`, `fireweave_net`, `fireweave_ping` after 15 s of `tm-go-plain` traffic.
- **Not done:** pushing `ghcr.io/kalyanchowdary2000/prioby`. It is published with the `v0.1.0` tag, after Steps 6–8.
- B6: the install doc recommends `--off-cpu-threshold=0.1` (NOTES sampling test); the lab judge keeps 1.

## P7: judge rerun after P4 (2026-12-16, IMPLEMENTATION.md Step 7)

Image `sha256:a9e6742f…` (P4 fix, `-version`). Full run, all 8 targets, all 5 kinds: `lab/tool-matrix/results/fw-2026-12-16T11-08-52-829Z.json`; wait-only run for Python and Ruby (interpreter-lock effect, see "P4"): `fw-2026-12-16T11-11-03-359Z.json`. 0 errors.

Delta against `fw-2026-12-16T08-53-55-742Z.json` (waits) and the newest saved `judge-*.json` per target (Parca CPU and memory): 71 of 76 verdicts the same.

| Target | Cell | Before | After | Why |
|---|---|---|---|---|
| ruby-plain | disk, collector | ✕ 0% | ✓ 79% (wait-only run; 28% in the 5-kind run) | P4 |
| ruby-plain | DB, collector | per app only | ✓ 84% (79%) | P4 |
| ruby-plain | network, collector | per app only | ✓ 99% (95%) | P4 |
| go-plain | memory, Parca | ✕ no profile | ✓ 100% `inuse_objects` | new `tm-go-plain` scrape job (Step 1b) |
| python-plain | DB async, Parca | ✕ 0% | partly, 1% | at the 1% line |

No regression. Ruby stock Parca stays ✕ everywhere (unpatched agent); Ruby CPU in Parca: 0% (`scoreOrders` not named), not part of the gate. Points to watch: .NET fsync calls named 992 of 1,068 in the 5-kind run (1,109 of 1,110 before; verdict ✓ 79%); Java had 2,273 requests (first target after the restart, the warm-up limit above).

## Step 8: docs and results page (2026-12-16)

- `docs/architecture.html`: name `prioby`, Ruby fixed (both library problems, 79/84/99%), library upgrade = `git subtree pull`, x86_64 builds but not run.
- `lab/tools-by-language.html` (rebuilt by `build-table.mjs`): the three-tool table is marked as frozen 2026-12-14 runs (D21); the Java/Parca/network note corrected (it forced "partly" and credited Pyroscope's lock hook; the later runs without Pyroscope found 87% through off-CPU data); the collector section uses the name `prioby`, Ruby found, capability check exits with an error, tested platform stated. The collector table now reads Ruby ✓ ✓ ✓.
- `plan.md` §1.3 and §4.4: Ruby named after P4.
- Not done: `v0.1.0` tag and image push. v0.1.0 = Steps 1–8 (D18) and Step 6 (real nodes, x86_64, second kernel) is not done.

## P11: stock agent CPU sampling rate (2026-12-16, IMPLEMENTATION.md Step 9, D19)

No code change: `--profiling-cpu-sampling-frequency` via `AGENT_SAMPLING_HZ` (`lab/parca`). Script `lab/tool-matrix/sampling-rate.mjs`; result `lab/tool-matrix/results/sampling/sampling-2026-12-16T11-26-52-716Z.json`. Per rate: agent recreated, 30 s settle, `fw-judge.mjs --kinds cpu` on go-plain, java-plain, python-plain (45 s each), then a burst test (one `/cpu` request per second for 60 s on tm-go-plain; `scoreOrders` ≈ 16 ms under this load, calibrated to 10 ms at start-up). Off-CPU threshold 1 throughout. Docker Desktop, kernel 7.0, arm64.

| Rate | Agent CPU, % of one core: median (max) | Agent memory, median | Samples sent / s | `scoreOrders` samples per 10 s window (burst test) | Server CPU median |
|---|---|---|---|---|---|
| 19 Hz | 9.2 (40.8) | 317 MiB | 45 | 2, 4, 3, 4, 2 | 3.4% |
| 100 Hz | 9.4 (47.3) | 405 MiB | 235 | 15, 17, 16, 17, 19 | 1.8% |
| 1000 Hz | 13.4 (46.9) | 1,079 MiB | 2,547 | 151, 153, 148, 152, 148 | 3.4% (max 607%) |

- **Lost samples:** the library defines `agent_errors_perf_event_lost` and `agent_errors_trace_event_lost` (`upstream/opentelemetry-ebpf-profiler/metrics/metrics.json`), but the agent's `:7071/metrics` did not export them at any rate. Not sure whether that means zero; not measured.
- **Server memory** grew 364 / 411 / 174 MiB during the three passes (in-memory store, 4 GiB limit; includes the judge's other data, so not a per-rate cost).
- **CPU verdicts:** Go ✓ (95, 96, 96%) and Python ✓ (92, 93%, ✓) at every rate. Java: ✓ 46% at 19 Hz, then ✕ 0% at 100 and 1000 Hz, **and ✕ also at 19 Hz** after the next agent recreate: not the rate. With the JVM restarted before the agent: ✓ 24% at 19 Hz and ✓ 65% at 1000 Hz (`results/sampling/java-*.json`).
- **Finding (stock agent):** after several agent restarts against the same running JVM, the agent stops naming that JVM's frames until the JVM restarts. Root cause not known. The judge restarts the agent on every run, so restart long-lived Java containers before a judge run if Java CPU shows 0%.
- **Reading:** 19 Hz still sees a 16 ms-per-second burst (2–4 samples per 10 s) but too few samples for a share in short windows; 100 Hz gives ~17 per window for +28% agent memory and the same median CPU; 1000 Hz gives ~150 for 3.4× memory, +45% median CPU and 56× the samples to store.
- **Proposed** (owner decision, D19 said "measure first"): default 19 Hz (the agent's own default); opt-in 100 Hz for services where short bursts matter; 1000 Hz only for short investigations.

## P13: Node SDK prototype (2026-12-16, IMPLEMENTATION.md Steps 11 and 17)

Code: `sdk/node/index.cjs` (no dependencies; prototype against the draft `docs/sdk/spec.md`). Loaded with `node --require`, off unless `PRIOBY_SDK_ENABLED=1`. Hooks `pg` `Pool`/`Client.prototype.query` and global `fetch`; captures the caller's stack at the call site (AsyncLocalStorage only marks nested calls so they are not counted twice); sums wait time per stack and sends a `prioby_async` pprof (`async_wait/nanoseconds`, `calls/count`) to Parca WriteRaw every 10 s. Lab service `node-sdk` (`tm-node-sdk`) in `lab/tool-matrix/apps/node/compose.yml`, same image and code as `node-noflags`. `fw-judge.mjs` scores the SDK as its own column ("prioby SDK") from `prioby_async` filtered by `container_id`.

Result `lab/tool-matrix/results/fw-2026-12-16T11-36-43-523Z.json` (`--targets node-noflags,node-sdk --kinds disk,db,net`, 45 s each, 0 errors):

| Cell | node-noflags (SDK off) | node-sdk (SDK on) |
|---|---|---|
| Requests in 45 s | 9,820 | 9,794 (−0.3%) |
| Disk, prioby collector | ✓ 93% | ✓ 94% (2263/2263 fsyncs) |
| DB / network, prioby collector | per app only | per app only (unchanged) |
| DB / network, stock Parca | ✕ 0% | ✕ 0% |
| DB `listProducts`, prioby SDK | — | **✓ 100%** of the true 118,117 ms |
| Network `getShippingQuote`, prioby SDK | — | **✓ 100%** of the true 234,239 ms |

- The gate passes for Node: the async functions are named, and the eBPF cells did not change.
- "100%" means the SDK time under the named function matches `/stats`. Both measure the same `await` from the app side, so this shows that the SDK names the function. It does not show the timing is independent.
- **Limits (prototype):** `pg` and `fetch` only (no `mysql2`, `undici` direct, `http.request`); memory below; `build-table.mjs` does not show SDK rows yet (Step 17 partial). One run, on one machine.
### Node memory (`prioby_memory`)

The SDK starts V8's sampling heap profiler in-process (`node:inspector`, `HeapProfiler.startSampling`, one sample per ~32 KiB, live objects only) and sends the tree each flush as `prioby_memory` (`inuse_space/bytes`, duration 0 = a snapshot; Parca treats duration ≠ 0 as delta, `upstream/parca/pkg/parcacol/querier.go`). `fw-judge.mjs` scores it with the Parca memory rule (≥30% of the profile through the function = found).

| Run (fresh container each, results in `lab/tool-matrix/results/`) | Load | Requests | `renderCatalogRows` share |
|---|---|---|---|
| `fw-2026-12-16T11-56-07-575Z.json` (all 5 kinds) | mixed | 11,214 (SDK off: 11,361, −1.3%) | **✓ 95%** |
| `sdk/node-cpu-memory-default.json` | `/cpu` + `/memory` | 7,446 | ✓ 95% |
| `sdk/node-cpu-memory-no-inlining.json` | same, `--no-turbo-inlining --no-maglev-inlining` | 7,282 (−2.2%) | ✓ 96% |
| `sdk/node-memory-only-30s-default.json`, `sdk/node-memory-only-45s-default.json` | `/memory` only | 22,337 / 38,724 | ! 24% / ! 29% |
| `sdk/node-memory-only-45s-no-inlining.json` | same, inlining off | 35,448 (−8.5%) | ✓ 96% |

- **Finding (V8):** the sampling heap profiler records only the outermost function of an optimized frame; a function inlined into its caller is lost. With `/memory` hot, V8 inlines `renderCatalogRows` into the route arrow `POST /memory`, which then gets the bytes. Reproduced outside the lab: Node 24.24 (lab image), async caller, 20,000 calls: 0% with default flags, 100% with inlining off (script in the session scratchpad, not kept).
- **Decision:** the SDK does not change V8 flags. A user who needs exact memory names on hot paths can run with `--no-turbo-inlining --no-maglev-inlining` (cost measured above: −2% mixed, −8.5% memory-only).

- SDK targets (`*-sdk`) run only when named with `--targets`; the default is the 8 SDK-off apps. Running all 14 at once overflowed the lab Parca store (4 GiB active memory): every cell came back 0% (`results/sdk/all-12-targets-store-evicted.json`). Run at most two pairs per judge run.

## P14: Python SDK (2026-12-16, IMPLEMENTATION.md Step 12)

Code: `sdk/python/prioby/` (standard library only). `python -m prioby app.py` (or `import prioby` in `sitecustomize`); off unless `PRIOBY_SDK_ENABLED=1`. Lab service `tm-python-sdk` (`fw-judge.mjs` target `python-sdk`): same image as python-plain, SDK mounted at `/sdk`.

- **Async:** wraps `asyncpg` (`connect`, `Connection.fetch/fetchrow/fetchval/execute/executemany/close`) and `aiohttp` (`ClientSession._request`, `ClientResponse.read`). The stack is taken when the wrapper coroutine starts, so its parent frame is the coroutine that awaited it.
- **Memory:** `tracemalloc`. Its frames carry file and line only; the SDK maps a line to its function by compiling the file once and walking the code objects (Python 3.12 inlines list comprehensions, so their lines belong to the function).

**Finding: `tracemalloc` cannot stay on.** It records every allocation and has no sampling. In the lab image (Python 3.12), a loop of `render_catalog_rows`:

| `tracemalloc` frames | ms per call | snapshot + statistics, 600k live objects |
|---|---|---|
| off | 3.2 | — |
| 1 | 31.4 (10×) | 0.8 s |
| 8 / 32 | 53.8 (17×) | 1.6–1.8 s |

With it always on, the app served 355 requests in 45 s instead of 8,825, and used ~100% CPU when idle (`results/sdk/python-tracemalloc-always-on.json`). So the SDK traces for a short window per flush (`TRACE_S`), takes the snapshot, and stops. The value is the live bytes of objects allocated in that window.

Runs (45 s, all kinds; SDK off = python-plain in the same run):

| Run | SDK off | SDK on | Memory (`render_catalog_rows`) | `list_products_async` | `get_shipping_quote_async` |
|---|---|---|---|---|---|
| traced 1 s of 10 (`results/fw-2026-12-16T12-13-40-506Z.json`) | 9,104 | 5,687 (−38%) | ✓ 90% | ✓ 91% | ✓ 90% |
| **traced 0.2 s of 10 (kept; `results/sdk/python-trace-0.2s.json`)** | 9,171 | 6,888 (**−25%**) | ✓ 77% | ✓ 92% | ✓ 93% |
| async hooks only, no tracing (`results/sdk/python-async-hooks-only-2.json`) | 9,121 | 8,661 (−5%) | — | ✓ 96% | ✓ 96% |

- The collector already names the Python async calls (✓ 61–94% in these runs), so for Python the SDK adds memory. Stock Parca has none for Python.
- −25% is the lab's worst case: `/memory` allocates 10,000 strings per call, and the app is GIL-bound under a closed-loop load. Not measured on a less allocation-heavy app.
- The SDK delays start-up by ~15 s in the lab container (imports `asyncpg` and `aiohttp` at start). Not measured precisely.
- **Open for the owner:** whether Python memory stays on by default with the SDK (as now) or becomes opt-in.

## P15: Ruby SDK (2026-12-16, IMPLEMENTATION.md Step 13)

Code: `sdk/ruby/lib/prioby.rb` (standard library only). `ruby -rprioby app.rb` with `RUBYLIB` on `sdk/ruby/lib`; off unless `PRIOBY_SDK_ENABLED=1`. Lab service `tm-ruby-sdk` (`fw-judge.mjs` target `ruby-sdk`), same image as ruby-plain.

- **Hooks:** `Module#prepend` on `PG::Connection` (`new`, `exec`, `exec_params`, `async_exec`, `query`, `close`) and `Net::HTTP` (`start` with a block, `request`); fiber-local flag against double counting. The lab's calls are blocking, so the collector already names them; the hooks matter under a fiber scheduler (not tested: no such app in the lab).
- **Memory:** `ObjectSpace.trace_object_allocations` for 0.2 s of every 10 s flush, then a heap walk for the objects traced in that window. An object keeps only its allocation file and line, so each sample has one frame: the method or block that owns the line (from `RubyVM::InstructionSequence.compile_file`). Allocation inside library code is not traced back to the app method that called it.
- Tracing cost (lab image, Ruby 3.3, `render_catalog_rows` loop): 9.9 → 30.1 ms per call (3×). Heap walk with 670k traced live objects: 0.3 s; with none traced: 0.02 s.

Result `lab/tool-matrix/results/fw-2026-12-16T12-27-26-636Z.json` (45 s, all kinds):

| Cell | ruby-plain (SDK off) | ruby-sdk (SDK on) |
|---|---|---|
| Requests | 4,875 | 4,884 (no measurable cost) |
| Collector disk / DB / network | 30% / 79% / 95% | 29% / 79% / 96% (unchanged) |
| Stock Parca, all 5 kinds | ✕ | ✕ |
| Memory `render_catalog_rows`, SDK | — | **✓ 97%** |
| DB `list_products` / network `get_shipping_quote`, SDK | — | ✓ 100% / ✓ 100% |

## P16: Java SDK (2026-12-16, IMPLEMENTATION.md Step 14)

Code: `sdk/java/src/prioby/Agent.java`, one class, no dependencies, built by `sdk/java/build.sh` (javac `--release 17` in `eclipse-temurin:21-jdk`) into `sdk/java/build/prioby.jar` (not committed). `-javaagent:prioby.jar`; off unless `PRIOBY_SDK_ENABLED=1`. Lab service `java-sdk` (`tm-java-sdk`, `fw-judge.mjs` target `java-sdk`), same image as java-plain.

No bytecode changes: everything comes from JFR, in-process (`jdk.jfr.consumer.RecordingStream`).
- **Network (`prioby_async`, kind `http`):** `HttpClient.send` parks the calling thread until the reply, while the socket is read on HttpClient's selector thread (why the collector shows per-app totals only for Java). `jdk.ThreadPark` events (threshold 1 ms, with stacks) whose stack holds `jdk.internal.net.http.HttpClientImpl.send` give the waiting method and the wait. Not covered: `sendAsync` with no later wait on the same thread.
- **Memory (`prioby_memory`):** `jdk.ObjectAllocationSample` (throttle 150/s, with stacks). This is the **allocation rate** (`alloc_space`, delta), not live bytes; JFR has no cheap live-heap sample with stacks.
- **DB:** not hooked. JDBC blocks on the calling thread and the collector names it (✓).

Result `lab/tool-matrix/results/fw-2026-12-16T12-31-53-181Z.json` (45 s, all kinds; both JVMs restarted before the run, NOTES "P11" agent finding):

| Cell | java-plain (SDK off) | java-sdk (SDK on) |
|---|---|---|
| Requests | 5,490 | 5,451 (−0.7%) |
| Network `getShippingQuote`, collector | ! per app only | ! 3% (unchanged) |
| Network, SDK | — | **✓ 99.5%** of the true 90,217 ms |
| Memory `renderCatalogRows`, SDK (allocation share) | — | **✓ 45%** (the rest: the JDK HTTP server and JDBC) |
| Memory, stock Parca | ✕ | ✕ |
| Disk / DB, collector | ✓ / ✓ | ✓ / ✓ |

## P17: .NET SDK (2026-12-16, IMPLEMENTATION.md Step 15)

Code: `sdk/dotnet/` (`StartupHook.cs`, `Sdk.cs`, `Prioby.csproj`), built by `sdk/dotnet/build.sh` (`dotnet publish` in `mcr.microsoft.com/dotnet/sdk:10.0`, then a self-check) into `sdk/dotnet/build/` (15 MB with dependencies; not committed). `DOTNET_STARTUP_HOOKS=/path/Prioby.dll`; off unless `PRIOBY_SDK_ENABLED=1`. Lab service `dotnet-sdk` (`tm-dotnet-sdk`, `fw-judge.mjs` target `dotnet-sdk`), same image as dotnet-plain.

- **Memory (`prioby_memory`, `alloc_space`):** a live EventPipe session on the app's own process (`Microsoft.Diagnostics.NETCore.Client` `DiagnosticsClient`), GC + JIT + Loader keywords; GC `AllocationTick` events (one per ~100 KB allocated, with the allocating stack) resolved to method names by `TraceLog.CreateFromEventPipeSession` with rundown at start (`Microsoft.Diagnostics.Tracing.TraceEvent` 4.0.2). Both libraries are MIT. Allocation rate, not live bytes. No line numbers.
- **Why not plain `EventListener`:** it receives runtime events on a dispatch thread, so `AllocationTick` carries the type name but not the allocating stack. Not tested in code.
- **Async:** not hooked. The collector already names the .NET async DB and HTTP waits (✓ 98–100% below).

Result `lab/tool-matrix/results/fw-2026-12-16T12-44-15-506Z.json` (45 s, all kinds):

| Cell | dotnet-plain (SDK off) | dotnet-sdk (SDK on) |
|---|---|---|
| Requests | 10,685 | 10,736 (no measurable cost) |
| Collector disk / DB / network / DB sync / network sync | 90 / 100 / 99 / 99 / 100% | 88 / 98 / 100 / 99 / 100% (unchanged) |
| Memory `RenderCatalogRows`, SDK (allocation share) | — | **✓ 96%** |
| Memory, stock Parca | ✕ | ✕ |
| Container memory after the run | 254 MiB | 309 MiB (+55 MiB) |
| Idle CPU | 0.1–0.2% | 0.5–3.4% |

## P18: Bun SDK (2026-12-16, IMPLEMENTATION.md Step 16)

The Node SDK runs unchanged under Bun 1.4.5: `bun --preload /sdk/index.cjs server.ts` (no separate `sdk/bun`). Bun supports `AsyncLocalStorage`, `Error.captureStackTrace` with call-site objects, and `require.resolve` from the app folder, and the lab Bun app uses the same `pg` and `fetch`. Lab service `bun-sdk` (`tm-bun-sdk`, `fw-judge.mjs` target `bun-sdk`), same image as `bun`.

- **Memory: not possible from the SDK.** Bun has `node:inspector` `Session`, but `HeapProfiler.startSampling` answers `Inspector error -32601: 'HeapProfiler.startSampling' wasn't found`. The SDK now detects that, logs `prioby: memory off: …` once and keeps the async part. Bun memory stays a gap (§3.2), as does the Pyroscope SDK's "Heap profiler is not enabled" crash (`apps/bun/pyroscope-crash.log`).

Result `lab/tool-matrix/results/fw-2026-12-16T12-47-59-457Z.json` (45 s, all kinds):

| Cell | bun (SDK off) | bun-sdk (SDK on) |
|---|---|---|
| Requests | 11,975 | 11,900 (−0.6%) |
| DB `listProducts` / network `getShippingQuote`, collector | ! per app only | ! per app only (unchanged) |
| DB / network, SDK | — | **✓ 100% / ✓ 100%** |
| Disk, CPU, memory | ✕ (collector and Parca: Bun names, P5) | ✕ (memory: no heap profiler) |

## P19: judge and results page for the SDKs (2026-12-16, IMPLEMENTATION.md Step 17)

`fw-judge.mjs` scores the `*-sdk` targets: `prioby_async` against `/stats` (same 10% rule as the collector) for the kinds each SDK covers, and `prioby_memory` with the Parca memory rule (≥30% of the profile). `build-table.mjs` adds a section "Test of the Prioby SDKs" with the cost per language from the same run.

Final paired run, each SDK target next to its SDK-off app, all kinds, 45 s each, two pairs per judge run:

| Pair | File (`lab/tool-matrix/results/`) | Requests off → on | SDK cells | Collector verdicts off → on |
|---|---|---|---|---|
| Java | `fw-2026-12-16T13-32-15-207Z.json` | 5,527 → 5,522 (−0.1%) | network ✓ 100%, memory ✓ 45% (allocated) | unchanged (network ! per app only both) |
| .NET | same | 10,825 → 10,628 (−1.8%) | memory ✓ 96% (allocated) | unchanged |
| Python | `fw-2026-12-16T13-23-22-745Z.json` | 9,142 → 7,409 (**−19%**) | async DB ✓ 94%, async network ✓ 94%, memory ✓ 71% (live) | unchanged (disk ratio 51% → 28%: the GIL effect of the SDK's load, still ✓) |
| Node | same | 10,811 → 11,058 (+2.3%) | DB ✓ 100%, network ✓ 100%, memory ✓ 95% (live) | unchanged |
| Ruby | `fw-2026-12-16T13-27-40-367Z.json` | 4,849 → 4,877 (+0.6%) | DB ✓ 100%, network ✓ 100%, memory ✓ 98% (live) | unchanged |
| Bun | same | 12,317 → 12,184 (−1.1%) | DB ✓ 100%, network ✓ 100%; memory none | unchanged |

- **Gate (P19):** SDK rows in the judge and on the page; no L1 verdict changed. Met.
- **Two failed attempts, kept in `results/sdk/`:** all 12 targets in one run overflowed the lab Parca store (every cell 0%, `all-12-targets-store-evicted.json`); a Java/.NET batch where the load on java-plain stalled for ~15 minutes after a JVM restart (434 requests, `java-dotnet-batch-java-plain-stalled.json`). Cause of the stall not found; the rerun right after was normal.
- Request differences of ±2% are within the spread of repeated SDK-off runs (Python: 8,825–9,171 in this session).

## P2: version label and compare script (2026-12-16, IMPLEMENTATION.md Step 19)

**Task 1: version label.** Before this step no profile carried a version: agent CPU profiles had `comm container cpu executable kernel_version node parca_component pid thread_id thread_name`, collector profiles `comm container_id dport pid`, SDK profiles `comm container_id kind pid` (the SDK's `version` label is set only when `PRIOBY_VERSION` is). The stock agent v0.52.1 needs no patch: its docker metadata exposes `__meta_docker_container_id` and `__meta_docker_container_label_<label>` for relabelling (`upstream/parca-agent/reporter/metadata/containermetadata.go:830`). Two relabel rules in `lab/parca/parca-agent.yaml` add `container_id` (joins agent profiles to collector and SDK profiles) and `version` (from the container's `org.opencontainers.image.version` label). After an agent restart both appear on CPU profiles; tm-rust showed `version="v1-a"`. Containers whose image does not set the label get the base image's value (`24.04`, `26.04` seen).

- Parca v0.30.1 `Values` ignores `match` (`upstream/parca/pkg/parcacol/querier.go:145`), so the script finds a container's ids and versions with `QueryRange` and `sum_by: [container_id, version]`. This also works after a redeploy, when the old container is gone (docker inspect would not).
- Parca's top table counts a function once per location in a stack, so a function twice in one stack is counted twice (`fmod` showed 163% of app CPU). It keeps only a location's first function, so inlined functions are missing (`score_orders`, `get_shipping_quote`, `save_receipt_sync` are inlined into `handle` in the Rust release build). The script uses the top table only to choose rows; each value is a stack-filtered total (`function_name equal`), the judge's method.

**Task 2: compare script.** `tools/compare/compare.mjs`. Run on tm-rust: window A = version `v1-a` (calibrated `CPU_ITERS=1037142`), window B = version `v1-b` redeployed with `CPU_ITERS=2074284` (twice the work per `/cpu` call), same 60 s load mix each. File: `lab/tool-matrix/results/compare/compare-tm-rust-2026-12-16T14-52-48-567Z.md`.

| Function | CPU ms A → B | Share of app CPU A → B | Waits A → B | App `/stats` (A) |
|---|---|---|---|---|
| score_orders | 14,632 → 24,421 | 83.0% → 87.9% | — | 2,842 → 2,197 `/cpu` requests |
| list_products | 684 → 737 | 3.9% → 2.7% | net: 9,558 → 7,542 calls, 15.39 → 15.43 ms per call | 147,937 ms total; collector 147,139 ms |
| get_shipping_quote | 1,105 → 1,105 | 6.3% → 4.0% | net: 4,957 → 3,676 calls, 60.73 → 60.85 ms per call | 4,963 calls, 302,863 ms; collector 4,957, 301,055 ms |
| save_receipt_sync | 105 → 158 | 0.6% → 0.6% | fsync: 2,871 → 2,241 calls, 0.84 → 1.08 ms per call | 2,875 requests |

- CPU per `/cpu` request from these numbers: 5.15 ms → 11.1 ms (2.2×, for 2× the iterations). The script cannot print this per call yet: CPU functions have no call count until P3 (`prioby_calls`).
- `list_products` makes two timed sends per request (9,558 for 4,751 requests); its time matches `/stats` within 0.6%.
- **Gate (P2):** the script runs against two windows of lab data and prints the table; the version label was missing, was added, and a fresh run shows it. Met.

## P3: uprobe call counter, `prioby_calls` (2026-12-16, IMPLEMENTATION.md Step 20)

**Design.**
1. *Attach:* a uprobe on the entry of each named function, found in the ELF symbol table of every executable a process runs (`/proc/<pid>/exe`, searched once per file, rescanned every flush). Names as Parca shows them: exact symbol (C, Go `main.scoreOrders`) or the last path element of a plain Rust function (legacy `_ZN…17h<hash>E` and v0 `_RNv…` mangling; generics not matched). **The Rust release build has no `score_orders` symbol:** it is inlined into `handle` (`nm`: only `_RNvCsgaqmX6HDRaF_7tm_rust6handle` and a few other `tm_rust` functions). The Go build keeps all four (`main.scoreOrders`, `main.listProducts`, `main.getShippingQuote`, `main.saveReceiptSync`).
2. *Map:* `LRU_PERCPU_HASH`, key (pid, function index), 16,384 entries; per-CPU, so no contention; the least recently used pair is evicted when full. Go reads it every flush and writes the difference from the last read.
3. *To Parca:* new type `prioby_calls` (`calls/count`, period `calls/count`), one frame named as in `-calls`, labels `comm`, `pid`, `container_id` (the tracer's own `process.GetProcessMeta`). One sample type only: `agg` drops its second `calls/count` value for this type.
4. *Join:* the compare script counts calls through the function with the same stack filter it uses for CPU, on the `container_id`s the agent saw (P2): B2 = CPU ns ÷ calls.

**Attach, as measured.** Single uprobes through `perf_event_open` failed with `permission denied` under the image's capabilities (BPF, PERFMON, SYS_PTRACE, SYS_RESOURCE, SYSLOG, CHECKPOINT_RESTORE; kprobes attach fine with them) and worked after adding `CAP_SYS_ADMIN`; the kernel check was not identified. One `uprobe_multi` link per file (kernel ≥ 6.6, function index as the attach cookie) works with the unchanged capabilities. `-calls` therefore needs kernel 6.6; the rest of prioby still needs 5.10.

**Bug found and fixed: double counting after a redeploy.** The first build keyed attached files by `stat` (dev, inode). After `tm-go-plain` was recreated from the same image, every count was exactly 2× `/stats` (4,250 for 2,125 calls): uprobes sit on the real file under overlayfs, which both containers share, while `stat` shows each container's own overlay device (`00:79` and `00:47` for one `node` binary in `tm-node-noflags` and `tm-node-sdk`, same inode 3397427; `/proc/<pid>/maps` shows the same overlay device, so it does not help). Files are now keyed by inode, size and mtime; links of files no process runs any more are closed. After the fix, two redeploys kept one link and counts matched.

**Counts against `/stats`** (Go, 45 s mixed load per window; files in `lab/tool-matrix/results/calls/` and `results/compare/compare-tm-go-plain-2026-12-16T15-19-09-999Z.md`):

| Function | Window A (v1-a) uprobe / true | Window B (v1-b, 2× `CPU_ITERS`) uprobe / true | CPU µs per call A → B | App's own ms per call A → B |
|---|---|---|---|---|
| main.scoreOrders | 2,102 / 2,102 | 2,100 / 2,099 | 6,485 → 13,734 (2.12×) | 7.05 → 15.06 (2.14×) |
| main.listProducts | 3,690 / 3,690 | 3,539 / 3,539 | 43 → 179 | — |
| main.getShippingQuote | 3,694 / 3,693 | 3,494 / 3,494 | 0 → 45 | — |
| main.saveReceiptSync | 2,216 / 2,216 | 2,199 / 2,199 | 71 → 72 | — |

- Rust: `handle` counted 11,173 calls for 11,164 load requests (`handle` also serves `/stats` and other requests). `score_orders` cannot be counted in this build.
- The small functions' CPU per call rests on 0–12 CPU samples at 19 Hz: noise. B2 is meaningful for functions with many samples.
- **Window boundaries:** prioby stamps each 10 s flush with its start. A first try started the next load 3 s after window A, and window A counted 4,037 `scoreOrders` calls for 2,171 true. Windows need ≥ 10 s without that load between them (install page).

**Probe cost** (Go `/cpu` only, 8 connections, 45 s, `-calls` with the four Go functions on vs off, alternating; files `go-cost-*.json`):

| Pair | On | Off | On vs off |
|---|---|---|---|
| 1 | 37,325 requests | 37,581 | −0.7% |
| 2 | 31,851 | 32,976 | −3.4% |

The two off runs differ by 12% between themselves, so at ~800 calls/s of a ~9 ms function the probe's cost is within the noise. The cost per call for much more frequent functions was not measured.

- **Regression check:** `fw-judge.mjs --targets go-plain,rust --seconds 30` after the change (`fw-2026-12-16T15-22-01-923Z.json`): every collector and stock-Parca verdict equals `fw-2026-12-16T11-08-52-829Z.json`.
- **Gate (P3):** "lab Rust app shows `scoreOrders` with calls/count in Parca" — **not met: the function has no symbol in the Rust release build.** Met for Go `main.scoreOrders` (counts equal `/stats`); compare script prints CPU per call for two windows; probe cost reported. Counting Rust `score_orders` needs an app change (`#[inline(never)]`, untested) or a different technique; owner decision.

## Data inventory of two example apps (2026-12-17)

Question: do we collect all the data from an app? `lab/tool-matrix/inventory.mjs` lists, for each app of a judge run, every profile type in Parca with data for it (agent `container`, collector/SDK `container_id`, Parca scrape `job`), its `version`, and what each type records through each of the app's functions, next to `/stats`. Run: both apps deployed as `v2`, collector with `-calls` on the five Go functions, `fw-judge.mjs --targets go-plain,node-sdk --seconds 45`, all kinds (`fw-2026-12-17T02-53-45-873Z.json`, `inventory-2026-12-17T02-53-45-873Z.json`). Verdicts equal the earlier runs.

| App, function (problem) | `/stats` | Recorded | Missing |
|---|---|---|---|
| Go `scoreOrders` (CPU) | 2,238 calls | agent CPU 11.4 s; `prioby_calls` 2,238 | — |
| Go `renderCatalogRows` (memory) | 2,177 calls | Go pprof scrape: 7.7 GB allocated, 474 MB in use; calls 2,177 | — |
| Go `saveReceiptSync` (disk) | 2,185 calls, 1,873 ms | `fireweave_fsync` 2,184 calls, 1,759 ms; calls 2,186 | — |
| Go `listProducts` (DB) | 3,672 calls, 113,788 ms | `fireweave_net` 113,417 ms (3,730 sends); calls 3,672 | — |
| Go `getShippingQuote` (HTTP) | 3,680 calls, 224,130 ms | calls 3,681; Go's own block profile (scrape) | **wait time per function from Prioby** (Go network, D23: per app only) |
| Node `scoreOrders` (CPU) | 1,739 calls | agent CPU 18.3 s | call count (JS: not built) |
| Node `renderCatalogRows` (memory) | 1,658 calls | SDK `prioby_memory` 829 MB (95%) | call count |
| Node `saveReceiptSync` (disk) | 1,702 calls, 1,472 ms | `fireweave_fsync` 1,702 calls, 1,355 ms | call count |
| Node `listProducts` (DB) | 2,848 calls, 102,104 ms | SDK `prioby_async` 2,848 calls, 102,021 ms | — (collector: per app only) |
| Node `getShippingQuote` (HTTP) | 2,917 calls, 195,357 ms | SDK `prioby_async` 2,917 calls, 195,119 ms | — (collector: per app only) |

- `version="v2"` is on the agent's types and the SDK's types; the collector's types have `container_id` only and get the version through the agent (compare script).
- The Node app's `fireweave_net` includes `dport=7070`: the SDK's own uploads to Parca, timed as app network waits.

## Release readiness fixes (2026-12-17, IMPLEMENTATION.md Step 21)

**Stock Parca at the shipped defaults.** The judge's stock-Parca column had used the agent at `--off-cpu-threshold=1`; `deploy/compose.yml` ships 0.1 at 19 Hz. Rerun of all 8 plain apps with the lab agent at 0.1 (`lab/tool-matrix/results/fw-2026-12-17T05-10-27-028Z.json`; at 1: `fw-2026-12-16T11-08-52-829Z.json`), wait cells:

| App | Cell | Stock Parca at 1 | at 0.1 |
|---|---|---|---|
| Java | db / net / disk | 89% / 83% / 72% | 12% / 12% / 74% |
| .NET | db-sync / net-sync / disk | 49% / 46% / 47% | 8% / 8% / 7% |
| .NET | db / net (async) | 0% / 0% | 0% / 0% |
| Go | db / net / disk | 0% / 0% / 44% | 0% / 0% / 12% |
| Python | db / net / disk / db-async / net-async | 29% / 30% / 27% / 1% / 0% | 10% / 10% / 8% / 1% / 0% |
| Rust | db / net / db-async / net-async / disk | 90% / 84% / 81% / 85% / 88% | 11% / 11% / 12% / 11% / 60% |
| Node, Ruby, Bun | db / net | 0% | 0% |

At 0.1 Parca's wait values are about a tenth of the real time, as sampling predicts; the functions it names are the same, but the judge's 10% line puts several cells at "partly". Prioby in the same run: the same verdict in every cell as at 1 (largest moves: .NET disk 79 → 90%, Ruby disk 28 → 19%, Python disk 44 → 36%); this run is also the full regression check of the Step 21 collector.

**Collector.** `-check` on a container without the settings: 5 FAIL lines (tracefs, host PIDs, BPF, PERFMON, CHECKPOINT_RESTORE), exit 1; with the lab settings all `ok`, exit 0. Labels: the collector's `fireweave_*` series carry `container`, `version`, `node` equal to the agent's for the same container (Docker socket; agent mount narrowed from `/run` to `/var/run/docker.sock`, its labels unchanged). Resend: collector cut off from Parca for 46 s (`docker network disconnect`) while one process made 200 fsyncs: 4 windows kept, all written on reconnect, 199 of 200 calls in Parca, `prioby_windows_dropped_total 0`. Short-lived processes (200 separate `dd` runs) were not seen at all: they end before the tracer learns them (not new).

**Kubernetes (kind, 2026-12-17).** Parca v0.30.1 and agent v0.52.1 from their release manifests, `deploy/kubernetes/*`. The service account can list pods and not delete them; `-check` in a pod: all `ok`, `container labels: kubernetes (node …): 13 containers`. The tracer does not load: `failed to determine system configs: system analysis request was not handled for pid …`. The stock agent fails with the same error in the same cluster: kind's node is a container, so the pod's "host" PIDs are not the kernel's. Real nodes not tested.

**compare (HTTP, no packages).** On the same window, the new script and the old gRPC one gave the same numbers in every cell (CPU, shares, calls, CPU per call, waits). By version: go-plain `cmp-a` (CPU_ITERS 196,889) vs `cmp-b` (393,778): `main.scoreOrders` 3,269.5 → 6,599.0 µs CPU per call (2.02×), `listProducts` 30.68 → 30.69 ms per database round; `--fail-over 20` exit 1, also flagging `saveReceiptSync` fsync 0.90 → 1.09 ms per call with unchanged code (fsync noise).

**Demo (`deploy/demo/`) with the try-it stack.** `main.listProducts` 31.17 ms per database round over 1,157 calls (app's own: 31.4 ms), `main.saveReceiptSync` 2.01 ms per fsync over 1,153 calls (app: 2.06 ms).

**SDK 0.1.0 cost and coverage** (`lab/tool-matrix/results/fw-2026-12-17T05-15-36-938Z.json`, 45 s, plain vs SDK app in one run). Node: 10,781 → 10,552 requests (−2.1%; earlier runs +2.3% and −1.3%); `prioby_async` DB 100%, HTTP 100%, memory 95%. Python: 8,617 → 6,218 (−28%; earlier −19% and −25%); async DB 93%, async HTTP 91%, memory 84% (was 71%). The lab apps do not use the newly hooked libraries (Node `http` only for the app's own Pyroscope uploader; no psycopg or httpx), so these runs measure the SDKs' other changes; the Python drop is within its earlier spread plus a few points and stays the owner's default decision (memory on or off).

## Prioby page, `prioby_*` names, folder layout, end-to-end test (2026-12-17, IMPLEMENTATION.md Step 22; plan D28–D30)

**compare.mjs split into parts** (`parcaClient`, `collect`, `compare`) so the page uses the same code. Old and new script, same fixed windows, lab Parca: `tm-go-plain` markdown and JSON identical. `tm-node-sdk`: the old script against itself, four runs on one past window: identical totals, waits, container IDs and wait rows, but different CPU rows each time. Parca returns different names for some Node.js CPU frames from one query to the next (`err`, `parserOnHeadersComplete` in one run, `el0t_64_sync_handler` in the next, same totals). Not caused by the split; not investigated further.

**Parca's URL for a function filter** (v0.30.1 source, `ui/packages/shared/profile/src/ProfileView/components/ProfileFilters/useProfileFiltersUrlState.ts`): `profile_filters=s:fn:=:<encoded name>` (stack filter, function name, equal). Verified in a browser (e2e S12): the link opens Parca with `prioby_net:net_wait` preselected.

**Collector `/status`** on the `-metrics` port: JSON with version, node, the start-up checks (ok, warn, fail), traces, write counters, pending and dropped windows, last write. Go test `TestStatusJSON`.

**End-to-end test** (`tests/e2e/run.mjs`, 14 scenarios, Docker Desktop, Linux 7.0.14 arm64):

- First run `tests/e2e/results/e2e-2026-12-17T05-37-18-505Z.json`: 11 pass, 3 fail. S4: my scenario wrongly expected `main.getShippingQuote` by name in Go (Go's HTTP client waits on its own goroutine; a documented limit). S10: compared the CPU tables of the CLI and the page exactly, but the agent keeps sampling the idle app between the two queries; now waits and the gate are compared exactly and CPU per call within 2%. **S13 found a bug:** the page's Hosts view failed (502) while Parca was down, which is when the collectors' pending windows matter. Fixed: Parca's part is optional, with a message (UI test "hosts with Parca down").
- Second run `tests/e2e/results/e2e-2026-12-17T05-44-50-436Z.json`: **14 of 14 pass.** Prioby against the apps' own timings:

| Scenario | Prioby | App |
|---|---|---|
| S4 `main.listProducts`, ms per database call | 31.16 (543 calls) | 31.45 (544) |
| S5 `main.saveReceiptSync` fsyncs; ms per fsync | 543; 1.63 | 543 calls; 1.73 per whole call |
| S7 `main.scoreOrders` calls (`-calls`); CPU ms per call (agent) | 544; 24.09 | 543; 24.12 |
| S8 Node.js SDK: async `listProducts`; `getShippingQuote`, ms per call | 32.84 (621); 62.32 (620) | 32.96 (621); 62.59 (620) |
| S9 build 2.0 (`CPU_ITERS` doubled): `scoreOrders` CPU per call | 24.1 → 46.4 ms, gate fails | — |
| S13 Parca stopped 40 s | 4 windows pending, 5 write errors, 0 dropped; 239 fsyncs stored inside the outage window | — |

- S9: the 20% gate also named `main.saveReceiptSync` (fsync 1.63 → 1.98 ms per call, +21%) with unchanged code. Disk flush times move by about 20% between runs here, as before (compare.md). The scenario's claim is now "an unchanged database call stays within 20%", not "only the slowed function".

**Rename to `prioby_*`, lab check**: lab collector rebuilt, judge `fw-2026-12-17T05-55-47-479Z.json` (go-plain, java-plain, python-plain): every Prioby cell has the same verdict as `fw-2026-12-17T05-10-27-028Z.json`; fsync counts 843/844 (Java), 797/797 (Python). Stock Parca's sampled cells moved (Python disk, net, async: p→y, n→p), as in earlier runs.

## The Prioby page replaces Parca's page; how-to-use guide (2026-12-17, IMPLEMENTATION.md Step 23; plan D31)

What changed: the page gained Explore (any profile type, label filters, split by a label, chart, flame graph with zoom, search and a table), a panel per function (calls and time per call in 20 slices of the range, callers, callees, file and lines), lazy flame graphs on the app page and a flame graph of the change on Compare. No page, doc, Compose file or manifest links to Parca's own page any more. `docs/how-to-use.md` is the guide for users.

**Against the lab Parca (tm-go-plain, one hour):** `main.listProducts` 30.80 ms per call over 3,533 calls on its panel; called from `main.main.func4`, calls into `database/sql.(*DB).QueryContext`, `/src/main.go` line 88. Its flame graph path: `net/http … main.main.func4 > main.listProducts`, 63 nodes, 6.8 KB of JSON. Times: chart 0.05 s, flame graph 0.08 s, function panel 0.47 s (40 merged-profile queries: Parca's `query_range` has no function filter, so the panel queries one merged profile per slice).

**CPU values are nanoseconds.** For `parca_agent:samples:count:cpu:nanoseconds:delta` Parca returns count × period: one CPU sample of the lab Go app read 52,631,578 = 1e9/19 (the agent's 19 Hz). The page treats `samples`/`count` with a nanosecond period as nanoseconds; before that its CPU chart and flame graph showed raw numbers.

**The lab Parca keeps memory only** (`--storage-active-memory=4294967296`): the data of a load at 05:52 UTC was gone by 06:33, when the earliest series started at 06:22. Lab checks of the page need fresh load.

**Parca not modified (D31).** The user offered to change Parca. The one gain found is a function filter on `query_range` (one query instead of 20 per chart line); 0.47 s per hour of range does not justify a fork that users with their own Parca could not run.

**End-to-end test, 15 scenarios** (kernel 7.0.14-linuxkit, arm64, Docker 29.9.2):

| Run | Result | What failed | Fix |
|---|---|---|---|
| `e2e-2026-12-17T06-40-29-464Z` | 13/15 | S7: the CPU table had no `main.` rows when read; Parca names Go frames only after the agent has uploaded the binary's debug info (named later, the same data had them). S13: the app page never finished loading: closed flame-graph sections carried a "Loading…" placeholder | S3 waits until the CPU table names `main.scoreOrders`; the placeholder appears only when a section is opened; troubleshooting.md explains the naming delay |
| `e2e-2026-12-17T06-49-29-983Z` | 14/15 | S13: 4 "links to Parca" on Apps were the Parca containers' own app links (`#/app?container=prioby-e2e-parca-1`); `main.getShippingQuote` missing from build 2.0's CPU table (it mostly waits: no CPU sample in a short run) | look for links that leave the page (`href^="http"`) instead of the word; do not expect that function |
| `e2e-2026-12-17T06-56-18-557Z` | 15/15 | — | — |
| `e2e-2026-12-17T07-02-42-946Z` | 15/15 | — | the gate's CPU line in ms (`CPU 22.50 → 43.60 ms per call`), screenshots over the last 15 minutes |

Numbers of the last run (the app's own `/stats` in brackets): `main.listProducts` 30.96 (31.10) ms per call, 1,164 (1,165) calls; fsync 1,164 (1,164); `-calls` 1,165 (1,164) calls of `main.scoreOrders`, CPU 22.50 (22.25) ms per call; Node SDK async database 32.02 (32.11) ms and HTTP 62.53 (62.75) ms; gate `main.scoreOrders` CPU 22.50 → 43.60 ms per call, `main.listProducts` 30.96 → 31.01 ms. New S12: the function panel's 1,165 calls equal the app table's, and its 20 slices add up to 1,165. S13: every click passed (compare diff flame graph, Explore flame graph and the panel of a clicked box, the app page's function panel and flame graph), no link leaves the page, no browser errors. S14: Parca stopped 40 s, 4 windows pending, 4 write errors, 0 dropped, 246 fsyncs stamped inside the outage arrived.

## Results page replaced by the README comparison (2026-12-17, plan D32)

`lab/tools-by-language.html` was removed with `lab/tool-matrix/build-table.mjs` and five screenshots of it (`*-light.png`, referenced nowhere). The README section "Compared with other tools" holds its comparison, taken cell by cell from the page's last build (2026-12-16 13:32 UTC); the raw eBPF columns are left out. Stock Parca 18 of 40, Pyroscope 20, Coroot 8 (the page's own totals); Prioby 35 of 40 counted as its install: database, network and disk from the collector run `fw-2026-12-16T11-08-52-829Z.json` and the SDK runs, CPU and Go/Rust memory and Rust async network from the stock agent (the 2026-12-14 Parca results and the same-run stock Parca). Not found by Prioby: Ruby and Bun CPU, Bun memory and disk function; partly: Go network (app only).

## Online Boutique (2026-12-17)

Google's microservices-demo (main `bf5eb82`, built for arm64), 50 Locust users, OpenTelemetry spans as the reference. IMPLEMENTATION.md Step 24, plan D33.

**Run 1, before the fixes:**
- Total network wait per destination roughly matched the client spans (most within 0–30%). Load generator → frontend: 138.0 s against Locust's 143.9 s.
- gRPC had 1.5–3× more rounds than calls, so time per call was wrong.
- gRPC's port 50051 is inside the ephemeral range 32768–60999, so server sockets were timed as clients: payment 945 ms per round, shipping 253 ms.
- Quiet HTTP/2 connections showed false waits: checkout → email 668 ms per round against 13.6 ms in the spans; recommendation → productcatalog 68.6 ms against 2.8 ms. Likely cause, not confirmed: an HTTP/2 control frame from the client opened a round that took in the idle gap.
- No function names for gRPC waits. Go writes from grpc's `loopyWriter`; the Python, Node and .NET stacks ended in libc; the single-file .NET cart showed addresses. Stock Parca's off-CPU data named 0.14 s of about 109 s of frontend waits.

**Fixes:**
- Server sockets: the listener map above replaces the ephemeral-range test.
- HTTP/2: recognised from its frames and not timed as rounds.
- Go gRPC: `grpc.bpf.c` and `grpc.go`. One `uprobe_multi` link per executable on `google.golang.org/grpc.(*ClientConn).Invoke`: an entry address plus every `RET` in the function. The call is keyed by the goroutine (g register: R28 on arm64, R14 on amd64). The stack comes from `bpf_get_stack` with frame pointers, plus the caller from LR (arm64) or `[sp]` (amd64), because the walk skips it at function entry. The collector names the frames from `.gopclntab` with `debug/gosym`. A `uprobe_multi` program cannot tail-call the profiler's kprobe unwinder (the prog array checks `expected_attach_type`), so this does not go through the profiler. Shortcuts: unary calls only; executables not built as PIE; kernel 6.6+.
- Python (`grpcio`) and Node (`@grpc/grpc-js`) SDKs time each unary client call (`prioby_async`, `kind="grpc"`). grpc-js copies `Client.prototype.makeUnaryRequest` at load, so the Node SDK wraps the constructors that `make-client` returns.
- .NET single-file apps (in the vendored profiler): the runtime is found by the `g_dacTable` symbol and the `@(#)Version` string in `.data`; the bundled assemblies, mapped read-only from the app file at an offset with an `MZ` header, are read as PE files at that offset.

**Run 2, after the fixes** (11:26:00 to the end of the load, the part the lab Parca still held). Other containers on the machine were busy: Locust averaged 158 ms against 45 ms in run 1. Calls and mean time, Prioby against the client spans:

| Caller → call | Prioby | Spans |
|---|---|---|
| frontend `GetProduct` | 14,219, 2.17 ms | 14,396, 2.10 ms |
| frontend `Convert` | 6,664, 5.96 ms | 6,729, 5.89 ms |
| frontend `GetSupportedCurrencies` | 2,606, 12.86 ms | 2,637, 12.81 ms |
| frontend `GetCart` | 2,502, 10.46 ms | 2,532, 10.40 ms |
| frontend `ListRecommendations` | 2,245, 38.66 ms | 2,275, 38.30 ms |
| frontend `GetAds` | 1,805, 13.30 ms | 1,825, 13.26 ms |
| frontend `PlaceOrder` | 104, 177.26 ms | 105, 176.66 ms |
| checkout `SendOrderConfirmation` | 104, 47.49 ms | 105, 47.19 ms |
| checkout `Charge` | 104, 40.29 ms | 105, 39.94 ms |
| checkout `GetCart` | 104, 16.19 ms | 105, 15.34 ms |
| recommendation `ListProducts` (Python SDK) | 2,244, 16.51 ms | 2,275, 16.82 ms |

- Every Go call is under its generated stub, e.g. `(*emailServiceClient).SendOrderConfirmation`, and the function above it.
- Counts are about 1% under the spans; the Parca window edges were not aligned to the second.
- Server sockets: shipping shows no waits; payment shows 4 rounds.
- Recommendation: 23 TCP rounds left, the SDK's own uploads to Parca. The SDK also times the OpenTelemetry exporter's gRPC calls (2,291 in all).
- Load generator → frontend (HTTP/1.1): 3,202 rounds at 104.79 ms against Locust's 3,172 requests.

**Run 3, .NET cart, 2 minutes of load:** in one 70 s flush the collector logged 18,540 .NET frames, none unnamed (before the fix: 9,659 of 10,402 unnamed). The cart's 1,629 Redis rounds sat under `Pipelines.Sockets.Unofficial.SocketConnection.<DoSendAsync>` → `System.Net.Sockets.Socket.SendAsync`: StackExchange.Redis 2.7.27 writes from its own threads (comm `DefaultSocketMa`), so the cart method that asked was not on the stack.

**Hand-off threads.** The cart is trimmed and single-file with `DOTNET_EnableDiagnostics=0`, so no in-process hook (startup hook, EventPipe) can load. bpftrace over 20 s of load: 283 of 284 sends of the `DefaultSocketMa` threads came 16–1,000 µs after a futex wake from the same process, and for 289 of 291 the last waker was a `.NET TP Worker` (the cart's request). `net.bpf.c` now hooks `futex_wake_mark` (kernel 5.16+; it has the waker as `current` and the wakee as `q->task`). When the wakee's comm is in the collector's hand-off list and the waker is another thread of the same process (not itself a hand-off thread), the waker's stack is unwound through the trampoline with an id marked by bit 47. The next round of that thread within 2 ms carries the id; the collector puts the waker's user frames above a `[handed off to another thread]` frame. Not a generic rule: a Python thread woken by a GIL hand-off, or a Go thread woken by another M, would be charged to an unrelated stack. So the list is fixed: `DefaultSocketMa` only.

**Run 4, 2 minutes of load with hand-off threads:** 1,480 rounds charged to the waking thread, 0 without its stack (collector log). Of the cart's 1,692 Redis rounds, 1,687 had the caller's stack: `RedisCartStore.GetCartAsync` 1,296 (spans: `GetCart` 1,436), `CartService.AddItem` 163 with 2 rounds each (spans: 174), `CartService.EmptyCart` 48 (spans: 49), 0.18–0.26 ms per round. The windows differ at the edges: Prioby writes every 10 s, the spans are cut to the second.

**Still open:** gRPC over TLS (timed as rounds); pipelined Redis; writer threads of other client libraries (Lettuce, Netty: woken through an eventfd, not a futex).

**End-to-end test:** S13 failed at first: the compare page showed "net is not defined". The page's loop over wait kinds had been changed to add gRPC, and the diff flame graph's list still used the old names. Fixed; the UI's node tests do not run the page, only the browser scenario does.

## Go client calls: PIE, streams, net/http, deeper stacks (2026-12-18)

`grpc.bpf.c` / `grpc.go`, one `uprobe_multi` program for three functions; the cookie is `kind << 1 | at a RET`. Every call lands in `prioby_net` with a `proto` label: `grpc` (`ClientConn.Invoke`), `grpc-stream` (`clientStream.RecvMsg`), `http` (`net/http.(*Transport).roundTrip`, `dport` from `req.URL`: Request.URL at +16, URL.Scheme at +0, URL.Host at +40, unchanged since Go 1.0).

- **Streams:** one call is one `RecvMsg`, the wait for the next message, under the caller of `stream.Recv`. Chosen over "creation to first message" because it is what blocks the caller on every message and it works the same for server, client and bidi streams. `Invoke` calls `RecvMsg` itself: an entry with an open `Invoke` on the same goroutine is skipped. Not timed: `NewStream`, `SendMsg` (flow control).
- **net/http:** `Transport.roundTrip` runs on the caller's goroutine (the socket writes are on `persistConn.writeLoop`); it covers connecting, retries and HTTP/2 (`alt.RoundTrip`) and ends at the response headers. TCP rounds whose stack holds `net/http.(*persistConn).writeLoop` (HTTP/1.1) or `net/http.(*http2clientStream).doRequest` (HTTP/2, TLS rounds) are dropped for processes that have the probe, so one request is counted once. Chosen over `persistConn.roundTrip` because its argument layout is internal; `Request`/`URL` are public and stable.
- **PIE:** the uprobes take file offsets, which were right already; naming needs the load bias, from the first mapping of the executable's inode in `/proc/<pid>/maps`.
- **Line table base:** it counts from `runtime.text`, which is not the start of `.text` in cgo or externally linked binaries (dockerd: 0x120 further). Read from the `runtime.text` symbol, the pclntab header (Go 1.18–1.25) or `.go.module` (Go 1.26+). Without it such a binary is probed at wrong addresses: dockerd (cgo, PIE) showed 948,028 "RecvMsg" calls of 0 ms in 5 min with nonsense stacks once PIE was allowed; the earlier code had the same fault for cgo executables not built as PIE. Every probed function must now open with Go's stack-bound check (`MOVD 16(R28), R16` / `CMPQ …, 0x10(R14)`), or nothing is attached.
- **Stacks:** taken at the RET instead of the entry (the frame pointer and return address are the caller's again there), so the in-flight map holds 32 bytes per call, not the stack. 127 frames (the kernel's default `perf_event_max_stack`), was 32; the ring buffer gets only the frames in use. dockerd showed stacks of 41 frames.
- **Reader:** reading a large executable's line table (dockerd: 106 MB) no longer holds the lock that `read()` needs; frame names are cached per address; the ring buffer gets only the frames in use. Before these changes (and with dockerd misprobed, above, adding 3,000 events a second), 10-second windows lost up to 35% of calls; after, the 150 s totals below match.

**Run, 2026-12-18 03:42:11–03:44:41 (150 s), Docker Desktop kernel 7.0, arm64.** Own test app (`wp5app`, gRPC 1.86, Go 1.26; server sleeps 20 ms per unary call, sends a stream message every 50 ms, answers HTTP after 30 ms), one regular and one PIE copy. Ground truth: the client's own counters.

| Process, proto | Prioby | Client |
|---|---|---|
| regular, `grpc` | 6,885, 21.74 ms | 6,889, 21.87 ms |
| PIE, `grpc` | 6,890, 21.74 ms | 6,889, 21.86 ms |
| regular, `grpc-stream` | 2,944, 50.93 ms | 2,944, 51.05 ms |
| PIE, `grpc-stream` | 2,944, 50.93 ms | 2,944, 51.07 ms |
| regular, `http` (dport 8080) | 4,715, 31.73 ms | 4,718, 31.88 ms (incl. reading the body) |
| PIE, `http` | 4,719, 31.70 ms | 4,714, 31.90 ms |

Client counts are scaled from its 160 s window to the 150 s of Parca windows. The writer goroutine's TCP rounds left: 10 of about 9,400, kernel-only stacks (the user stack did not unwind), which cannot be told apart.

Online Boutique in the same window against the client spans (Go 1.27.5, gRPC 1.86): frontend `GetProduct` 9,003 / 0.81 ms against 9,008 / 0.76 ms, `Convert` 4,175 / 1.99 against 4,177 / 1.94, `ListRecommendations` 1,415 / 8.23 against 1,416 / 8.16, `PlaceOrder` 68 / 52.97 against 69 / 52.39; checkout `Charge` 68 / 13.76 against 69 / 13.58, `SendOrderConfirmation` 68 / 13.91 against 69 / 13.68.

**Still open:** HTTP/2 through `golang.org/x/net/http2` directly (not through `http.Transport`); a stream's `NewStream` and `SendMsg`; gRPC `dport` (the target lives in grpc-go internals).
