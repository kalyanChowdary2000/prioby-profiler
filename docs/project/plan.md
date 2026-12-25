# `plan.md` — Prioby profiler master plan

> **History.** This page is a record and is not kept up to date: it describes older versions, with a Parca agent beside the collector. What is open today is in [gaps.md](gaps.md); how Prioby works today is in the [docs](../README.md).

> **This file is the master plan** (decided 2026-12-16, D15). `NOTES.md` holds the measurements and evidence; this plan cites it.
> **One repo** (D17): everything we own lives in `prioby-profiler`; paths below are relative to its root. The old `ebpf/plan.md` is superseded. Phase numbers here (P0–P9) are **not** NOTES' "Phase 0–9" (those are the original build); cite those as "NOTES Phase N".

---

## 0. Project identity

| Field | Value |
|---|---|
| **Umbrella name** | **Prioby** |
| **Repository** | `prioby-profiler` — the **only** repo (D17): collector, docs, lab, and any patched upstream code |
| **Audience** | **Customer-facing — published** (D16). Everything in the repo is public; GPL and Apache obligations apply |
| **What it is** | Three layers next to stock Parca (D20): **L1** the eBPF collector + stock agent (no code change); **L2** a higher CPU sampling rate on the stock agent (config, D19); **L3** an opt-in SDK per language for what the kernel cannot see (one line per app) |
| **What it is not** | A new profiler backend, a Parca replacement, or a forked Parca. The Prioby page (`ui/`, D29, D31) is a separate small page that reads Parca's query API; it draws its own charts and flame graphs, so users need no other page. Parca is the store |
| **Primary backend** | Stock Parca server `v0.30.1` |
| **Stock agent version** | `parca-agent v0.52.1` |
| **Profiler library** | Parca's fork of the OpenTelemetry eBPF profiler, commit `e145e0e5` |
| **Test harness** | `lab/tool-matrix/fw-judge.mjs` (fwcollector + stock Parca; 8 languages; DB, network, disk; CPU and memory for stock Parca, ported from the deleted `judge.mjs` (D21)) |
| **Collector binary** | `prioby` (built from `collector/`; image `ghcr.io/kalyanchowdary2000/prioby`). Named `fwcollector` before D27: NOTES and every result before 2026-12-16 10:30 UTC use the old name |
| **Profile-type prefix** | `prioby_*` for every type, from the collector or an SDK: `prioby_net`, `prioby_fsync`, `prioby_ping`, `prioby_calls`, `prioby_async`, `prioby_memory` (D28; before D28 the first three were `fireweave_*`, and data stored then keeps those names) |

### Repo layout (D17)

Layout of `prioby-profiler`. The consolidation (IMPLEMENTATION.md Step 1) was done on 2026-12-16; the "Before Step 1" column says where each part came from.

| What | In `prioby-profiler` | Before Step 1 | In git? |
|---|---|---|---|
| Plans | `plan.md`, `IMPLEMENTATION.md` | same | yes |
| Collector (Go, `bpf/*.bpf.c`, `Dockerfile`, `scripts/`) | `collector/` | the earlier collector repo (`companion/`) (repo `ebpf.git`) | yes |
| Evidence and architecture | `docs/project/NOTES.md`, `docs/architecture.html` | the earlier collector repo | yes |
| Lab deploy of the collector | `lab/compose.yml` | `companion/compose.yml` | yes |
| Judge, apps, load, results | `lab/tool-matrix/` (the results page was replaced by the README's "Compared with other tools", D32) | the earlier lab (`research/tool-matrix-lab`), the earlier lab (`research/tools-by-language.html`) (not in git) | yes |
| Lab Parca server + agent | `lab/parca/` | the earlier lab (`parca-lab`) (not in git) | yes |
| SDKs (L3, from P13 on) | `sdk/<language>/` | — | yes |
| Judge's gRPC client + Parca protos | `lab/package.json` (`@grpc/grpc-js`, `@grpc/proto-loader`); protos from `upstream/parca` | borrowed from the earlier lab (`custom_ui`) | `package.json` yes; `node_modules` no |
| Patched profiler (from P4 on) | `third_party/opentelemetry-ebpf-profiler/` (vendored copy of Parca's fork + our commits) | — | yes |
| Upstream reference checkouts at the pins | `upstream/parca`, `upstream/parca-agent`, `upstream/opentelemetry-ebpf-profiler` | the earlier lab | **no** (`.gitignore`; `scripts/fetch-upstream.sh` checks out the pins) |

Pins: Parca server `v0.30.1` (d9b8bc4f), parca-agent `v0.52.1` (37014a9f), profiler `e145e0e5`.

### Product statement

> **Prioby** — zero-Parca-patch eBPF attribution that names the function behind database, network, and disk waits that stock Parca leaves unnamed.
> With the opt-in SDKs (L3, D20), it also names the function behind async waits, memory, and call counts in managed runtimes.

---

## 1. Why Prioby exists (the evidence)

This section is the *only* justification needed for the project. Everything below cites the 8-language × 5-problem benchmark.

### 1.1 What the benchmark measured

Source: the `judge.mjs` runs shown on `tools-by-language.html` (not re-checked in the 2026-12-16 revision).

| Tool | Functions found | Partially found | Not found | Identity |
|---|---|---|---|---|
| Pyroscope | 20 / 40 | 4 | 16 | In-app profiler (requires code changes) — **excluded** |
| Raw eBPF (bpftrace) | 19 / 40 | 11 | 10 | Precision baseline, no product |
| Parca | 17 / 40 | 5 | 18 | Zero-code profiler — **adopted** |
| Coroot | 8 / 40 | 18 | 14 | Traffic-level APM — **not adopted** |

### 1.2 What Parca names today (no Parca changes)

| Problem | Languages with named function |
|---|---|
| CPU (`scoreOrders`) ³ | Java, .NET, Go, Python, Node, Rust — **6 / 8** |
| Disk (`saveReceiptSync`) ¹ | Java, .NET, Go, Python, Node, Rust — **6 / 8** |
| DB (`listProducts`) ¹ | Java (blocking), .NET (blocking), Python (blocking), Rust (blocking + async) — **4 / 8** |
| Network (`getShippingQuote`) ¹ | Rust, .NET (blocking), Python (blocking), Java ² — **4 / 8** |
| Memory (`renderCatalogRows`) ⁴ | Go, Rust (via app-published heap reports) — **2 / 8** |

¹ **Disk, DB and network rows depend on the agent's off-CPU recording.** Both judges score every Parca wait cell from `parca_agent:wallclock` only (`fw-judge.mjs:69`, `judge.mjs:233`). The agent records it only with `--off-cpu-threshold` > 0; **the default is 0 (off)**. Lab setting: 1 (every event). With the default, these three rows are 0 / 8. CPU and memory rows do not depend on it. Source: NOTES Phase 6 + 7 (`fw-judge.mjs`, apps with no profiler settings).
² Java network: NOTES measured 87% on `tm-java-plain` (no Pyroscope in the app), by off-CPU wait on the blocked caller thread. The results page says the opposite ("found only when Pyroscope was also in the app … lock hook", `build-table.mjs:89`). The NOTES run is the newer, cleaner evidence; the page footnote is to be corrected in P8 (§11).
³ CPU: from the `judge.mjs` run, where the Java, .NET, Python and Node apps had perf-map settings (`build-table.mjs:379`). Not re-measured with no app settings (`fw-judge.mjs` does not score CPU).
⁴ Memory needs app code: Go imports `net/http/pprof` (D8), Rust publishes heap reports. Not zero-code.

### 1.3 What Prioby adds (measured in the companion collector)

| Signal | Languages now named |
|---|---|
| DB wait | **Java, .NET (blocking + async), Go, Python (normal + asyncio), Rust (blocking + async), Ruby (after P4: 84%)** — 6 / 8 |
| Network wait | **.NET (blocking + async), Python (normal + asyncio), Rust (blocking), Ruby (after P4: 99%)** — 4 / 8. Java and the lab's async Rust: per app only in the collector; named only by the stock agent's off-CPU recording (NOTES Phase 6 + 7) |
| Exact fsync count | Java 1,095/1,097 · .NET 1,109/1,110 · Go 2,258/2,260 · Python 1,083/1,085 · Node 2,286/2,286 · Rust 1,143/1,143 (`fw-2026-12-16T08-53-55-742Z.json`) · Ruby 1,040/1,053, named since P4 (`fw-2026-12-16T11-11-03-359Z.json`) |

### 1.4 Cost of the companion collector (measured)

Docker Desktop VM, kernel 7.0, load on 2 apps (NOTES Phase 9) — not a real node:

- **CPU**: 3.9–8.6% of one core (about 5%)
- **Memory**: 214–228 MiB
- **App request rate, collector off → on**: Go +0.8%, .NET +1.5% (30 s, 8 workers, 2 rounds; noise). CPU-bound apps with very high send rates not measured.
- **Zero Parca code changes** — server and agent remain official binaries

---

## 2. Constraints (hard rules — never violated without a new decision)

1. **No Parca server or agent patches** in the current shape.
2. **No eBPF C copied from Parca or OTel profiler** — the OTel profiler may be imported as a Go dependency only, not forked (unless a phase explicitly decides to fork it).
3. **eBPF programs must declare a GPL-compatible license** — kernel verifier requirement, not optional.
4. **No app code changes** for the eBPF collector. App *settings* are documented per language (NOTES: none needed for Java, .NET, Python). **Exception:** Track B Go memory needs one import line, `_ "net/http/pprof"` — a code change, accepted by D8. **L3 (D20):** the SDKs are opt-in and need one line per app (preload, `-javaagent`, startup hook, `require`); L1 and L2 never need app changes.
5. **One change at a time. Every phase has a gate.** A failed gate stops the phase — do not proceed on assumptions.
6. **Numbers are measured, never quoted.** Upstream figures (e.g. "<1% CPU / <200 MB") are not reported as ours.
7. **Gaps are stated up front** (§3), each with the layer that closes it or as an open item — never implied as "works."
8. **The judge harness is the acceptance test** — not "it compiles."
9. **Do not invent APIs, flags, or file paths.** If a fact isn't in the repo, say "not sure."
10. **Version pins are verified against `go.sum`** — no moving clones, no floating branches. **One exception (D17):** from P4 on, the profiler is `replace`d by the in-repo `third_party/opentelemetry-ebpf-profiler`; that copy is pinned by its git history in this repo, and its upstream base commit is recorded in `docs/project/NOTES.md`. No other local-path `replace`.

---

## 3. Gap map (D22: every gap is closed by a layer or is an eBPF-only signal)

### 3.1 Gaps and the layer that closes them

| Gap | Closed by | Phase | Evidence today |
|---|---|---|---|
| **Ruby function names** | L1: library offset fix (`during_gc` 1320 → 1328, Ruby 3.3 arm64), done in `third_party/` (P4); `SkipNativeResume` in our code. Also L3 (Ruby SDK) | P4 done; P15 | Collector with the fix: disk 79%, DB 84%, network 99% of `/stats` (NOTES "P4"). Stock Parca still 0% (unpatched library in the agent) |
| **Node async DB/HTTP function** | L3 Node SDK | P13 done | Without the SDK: 0% in every tool tested (the function returned before the wait). With `sdk/node`: `listProducts` and `getShippingQuote` ✓ 100% (NOTES "P13") |
| **Bun async DB/HTTP function** | L3: the Node SDK under `bun --preload` | P18 done | With the SDK: `listProducts` and `getShippingQuote` ✓ 100%, −0.6% requests (NOTES "P18") |
| **Managed-runtime memory** (Java, .NET, Python, Node, Ruby) | L3 SDKs | P13–P17 done | Parca 0% in 6/8 languages. With the SDKs: Node ✓ 95% (24–29% when V8 inlines the function), Python ✓ 71–77% (−19% to −25% requests: `tracemalloc` duty-cycled), Ruby ✓ 97%, Java ✓ 45% and .NET ✓ 96% of allocations (NOTES P13–P17) |
| **Call counts for JIT functions** (Metric B2) | L3 SDKs (planned) | not built | Call counts do not exist in a CPU profile (D11). Wrapping by name needs a way into the defining module (or bytecode in Java/.NET); open for the owner (`docs/sdk/spec.md` §6) |
| **Short CPU bursts** (a few ms, rare) | L2 sampling rate | P11 | Not measured yet |

### 3.2 No layer planned (D23)

The SDK list in D20 does not reach these. D23 amends D22: they are listed as "no layer planned", stated up front, and not chased. The right column says what would reopen each.

| Gap | Why no layer closes it | What would reopen it |
|---|---|---|
| **Go network (HTTP)** | The Go HTTP client sends from a separate goroutine; no Go SDK is planned. Collector and raw eBPF: per app only; stock Parca ✕ (NOTES Phase 6 + 7). Go **DB** is named (100%) | A Go SDK (context propagation in `net/http`), or amend D22 |
| **Real async Rust network** | No blocked thread to watch; no Rust SDK is planned. Only the lab's `block_on` harness showed a result | A Rust SDK (tokio task-local), or amend D22 |
| **Bun CPU and disk function names** | `bun` has no `.eh_frame` / `.debug_frame` (84 MB of code); the library stops at the first Bun frame. The Bun SDK as scoped (async + counts) does not name CPU or disk | P5 (library fork + JITDUMP reader, blocked by D9), or CPU profiling inside the Bun SDK |
| **Bun memory** | Checked in P18: Bun's inspector has no `HeapProfiler.startSampling` ("wasn't found"); the SDK turns memory off under Bun | A Bun heap-sampling API |

### 3.3 eBPF-only signals (not gaps: the SDKs must not duplicate them)

| Signal | Why only L1 |
|---|---|
| Exact fsync counts | Kernel-level; an SDK would miss code paths it does not wrap |
| Wait cause (disk vs lock vs sleep) from the kernel stack | Only the kernel sees it |
| DB / network time per port (`prioby_net`) | Measured at the socket, for every caller |
| CPU names for native code (C/C++/Rust/Go) | The stock agent's debuginfo upload names them at query time |

### 3.4 Not backends (non-goals, see §6)

| Tool | Why |
|---|---|
| Pyroscope | Requires in-app SDKs and its own server; excluded as a backend (D2). Its numbers stay in the frozen lab results only (D21) |
| Coroot | Function names only in Rust; 18 partials are endpoint/traffic-level only (8/40 found) |

---

## 4. Architecture (current, shipped state)

### 4.1 Component layout

```
┌──────────────────────────────────────────────────────────────┐
│  Host                                                        │
│                                                              │
│  ┌────────────────┐   ┌──────────────────────────┐           │
│  │ App containers │   │ Stock Parca agent        │           │
│  │ (8 languages)  │   │ v0.52.1                  │           │
│  │ no agents      │   │ · CPU sampling 19 Hz     │           │
│  │ no flags       │   │ · Off-CPU (--off-cpu-    │           │
│  └───────┬────────┘   │   threshold=1 in lab)    │           │
│          │            │ · Debug-info upload      │           │
│          │            └──────────┬───────────────┘           │
│          │                       │                           │
│  ┌───────▼───────────────────────▼───────────────┐           │
│  │ Linux kernel (>= 5.10, BTF)                   │           │
│  │ · Prioby probes:                              │           │
│  │     kprobe tcp_sendmsg, tcp_close             │           │
│  │     kprobe/kretprobe tcp_recvmsg              │           │
│  │     kprobe/kretprobe vfs_fsync_range          │           │
│  │ · OTel profiler unwinder (tail-called)        │           │
│  │ · Stock agent probes (separate)               │           │
│  └───────┬───────────────────────────────────────┘           │
│          │                                                   │
│  ┌───────▼──────────────────────────┐                        │
│  │ fwcollector (Go)                 │                        │
│  │ · tracer (OTel library)          │                        │
│  │ · traceReporter                  │                        │
│  │ · joiner (network rounds)        │                        │
│  │ · agg (per comm/pid/container)   │                        │
│  │ · writer → pprof → WriteRaw API  │                        │
│  │ · capability check (fail-fast)   │                        │
│  └───────┬──────────────────────────┘                        │
│          │                                                   │
└──────────┼───────────────────────────────────────────────────┘
           │
           ▼
┌────────────────────────────────────┐
│ Stock Parca server v0.30.1         │
│ · WriteRaw API (any sender, no     │
│   auth — verified)                 │
│ · Agent ingest                     │
│ · Profile store                    │
│ · Query API (gRPC)                 │
│ · Symbolizer (at query time)       │
│ · Scraper (Track B, pull)          │
└────────────────────────────────────┘
           │
           ▼
    ┌──────────────┐       ┌──────────────────┐
    │  Parca UI    │       │  fw-judge.mjs    │
    │  (queries)   │       │  (test harness)  │
    └──────────────┘       └──────────────────┘
```

### 4.2 Data written by the collector

| Profile | Sample types | Labels | Value |
|---|---|---|---|
| `prioby_net` | `net_wait/nanoseconds`, `calls/count` | `comm`, `pid`, `container_id`, `dport` | First send → last reply bytes per round |
| `prioby_fsync` | `fsync_wait/nanoseconds`, `calls/count` | `comm`, `pid`, `container_id` | Duration of each `vfs_fsync_range` |
| `prioby_ping` | `wait/nanoseconds`, `calls/count` | `comm`, `pid` | One synthetic sample written by the container healthcheck (`prioby -ping`, every 5 min in `lab/compose.yml`) |

### 4.3 Capability requirement

The collector **refuses to start** if `CAP_CHECKPOINT_RESTORE` (or `CAP_SYS_ADMIN`) is missing — without it, runtime function names are silently missing and there is no error. This was added and tested (exit code 1).

Six capabilities required (no `--privileged`):
`BPF`, `PERFMON`, `SYS_PTRACE`, `SYS_RESOURCE`, `SYSLOG`, `CHECKPOINT_RESTORE`.

Also required (tested, NOTES Phase 9): `pid: host`, `cgroup: host`, `/sys/kernel/debug` mounted. Kernels before 5.9: `SYS_ADMIN` instead of `CHECKPOINT_RESTORE`.

### 4.4 Support matrix (customer-facing, D16)

| Dimension | Supported (tested) | Documented, not tested | Not supported / gap |
|---|---|---|---|
| Kernel | Linux 7.0 | ≥ 5.10 with BTF (the probes use CO-RE, `vmlinux.h`). `prioby -check`, and the same checks at start, test the version, BTF, tracefs and capabilities | < 5.10; no BTF |
| Architecture | arm64 | x86_64: image builds (Step 4), not run on an x86 kernel yet (P9) | others |
| Parca server | v0.30.1 | other versions | — |
| parca-agent | v0.52.1 alongside. **Required** for CPU, off-CPU, and native (Rust/C) names: the server symbolizes them from the agent's debuginfo upload (NOTES Phase 6 + 7) | other versions | collector without the agent: native frames unnamed |
| Privileges | six capabilities, `pid: host`, `cgroup: host`, `/sys/kernel/debug`; no `--privileged` | — | missing `CHECKPOINT_RESTORE`: the collector exits with code 1 |
| App settings | none (every `fw-judge.mjs` target ran with no profiler settings) | — | Track B Go memory needs `net/http/pprof` (D8) |
| CPU sampling rate (L2) | 19, 100, 1000 Hz measured (P11, NOTES): agent memory 317 / 405 / 1,079 MiB, median CPU 9.2 / 9.4 / 13.4%; verdicts unchanged. Proposed: default 19, opt-in 100, 1000 for short investigations (owner decision) | — | — |
| SDKs (L3) | Node, Bun, Python, Ruby, Java, .NET built (`sdk/`, `docs/sdk/`); not published. Final paired run (NOTES "P19"): async DB/HTTP named in Node, Bun, Python, Ruby and Java (✓ 94–100%); memory ✓ in Node 95%, Python 71%, Ruby 98% (live), Java 45%, .NET 96% (allocated); requests −19% Python, −1.8% to +2.3% others; collector verdicts unchanged | Publishing (P20, owner); call counts | Go, Rust: no SDK planned (§3.2); Bun memory |
| DB wait named | Java, .NET (blocking + async), Go, Python (+ asyncio), Rust (blocking + async), Ruby (P4) | — | Node, Bun: per app only |
| Network wait named | .NET, Python, Rust blocking, Ruby (P4). Java, lab async Rust: only with agent `--off-cpu-threshold` > 0 | — | Go HTTP, Node, real async Rust, Bun: per app only |
| Disk (fsync) | exact counts in all 8; named in Java, .NET, Go, Python, Node, Rust, Ruby (P4) | — | Bun names |
| Security | — | — | **WriteRaw has no auth** in Parca: keep it private, or a proxy with a token (`PRIOBY_TOKEN`; tested overlay `deploy/compose.parca-secure.yml`) |

---

## 5. Metric definitions (the "efficiency" targets)

This section pins down what "efficiency of a function" means for Prioby so future work doesn't drift.

### 5.1 Metric A — absolute CPU per function (old vs new build)

- **Definition**: Total CPU samples attributed to function F in window A (old build) vs window B (new build).
- **Data source**: Two CPU profiles, different time windows.
- **Status**: **Free today** — Parca UI and query API both support differential queries.
- **Missing piece**: A post-deploy script. P2 builds it (absolute CPU per function is one of its outputs); it is **run by hand** after each deploy until a deploy pipeline exists (P9). Not a fork change.

### 5.2 Metric B — CPU per call

- **Definition**: `CPU time(F) ÷ call_count(F)`.
- **Two cases**:
  - **B1 — DB / network / fsync waits**: `net_wait ÷ calls` and `fsync_wait ÷ calls`. Already emitted by Prioby (see §4.2). **Free today.**
  - **B2 — arbitrary CPU functions** (e.g. `scoreOrders`): call count **does not exist** in a CPU profile. Requires one of:
    - eBPF **uprobe** on the function's symbol (Rust, Go, C/C++; only if the function is not inlined; the probe's own per-call cost must be measured)
    - In-process counter via an SDK (JIT languages) — planned in the L3 SDKs (D20, P13–P18)
    - Estimate from request rate (unreliable, not recommended)
- **Status**: B1 free; B2 for native = P3; B2 for JIT languages = P13–P18.

### 5.3 Metric C — share of app CPU

- **Definition**: `function_CPU ÷ total_app_CPU`.
- **Data source**: Same profile, different cut.
- **Status**: **Free today** — query API can return both; automation is a script.

### 5.4 Version label prerequisite

For A, B, or C to compare "old build vs new build," profiles must carry a **version / commit label of the app**. If it exists today (from container image tag), no work. Two limits:

- A label from the collector's own env var would label the **collector** build, not the app build. Not acceptable.
- CPU profiles come from the stock agent, whose labels cannot be patched (rule 1). The collector only knows `container_id`; mapping it to the app's image tag is the likely path. Not sure how much work that is.

**This must be verified before any compare script is written.**

---

## 6. What we are NOT building (explicit non-goals)

| Non-goal | Reason |
|---|---|
| A new Parca server | Stock server already accepts non-agent senders and arbitrary type names |
| A fork of Parca or of Parca's UI | The Prioby page (D31) is its own page over Parca's unchanged query API; Parca's own page still runs on its port, unused and undocumented |
| A new profiler library | OTel profiler library is imported, not forked (unless a phase explicitly decides) |
| A patched agent for sampling (e.g. Coroot-style weighted samples) | Needs an agent patch (rule 1). The higher rate itself is a stock-agent flag (D19, P11) |
| Pyroscope backend | Requires in-app code; excluded by constraint 4 |
| Coroot backend | Function naming only in Rust |
| Async attribution from eBPF | Sampling cannot see a function that returned before the wait; the L3 SDKs do it instead (D20) |
| Managed-runtime memory via eBPF | Heap is invisible to the kernel |

---

## 7. Decisions log

Every decision that shaped the project. Do not re-litigate without a new entry.

| # | Date | Decision | Reason |
|---|---|---|---|
| D1 | — | Use stock Parca as backend, not Coroot | Coroot named functions in 1/8 languages; Parca in 6/8 |
| D2 | — | Exclude Pyroscope | Requires in-app libraries (violates zero-code constraint) |
| D3 | — | Build a companion collector, not fork the agent | Zero rebase cost; separate failure domain |
| D4 | — | Keep profile-type prefix `fireweave_*` | Already stored and queried; do not rename retroactively |
| D5 | — | Use OTel profiler library via `replace` pin | Reproducible builds via `go.sum` hash |
| D6 | — | Startup capability check: exit 1 if `CHECKPOINT_RESTORE` missing | Silent name loss is worse than failure |
| D7 | — | No memory probe in the collector | Page faults miss heap the runtime reuses; Pyroscope found memory but requires code |
| D8 | — | Track B: Go memory via Parca pull mode only | The one-line import (`net/http/pprof`) is the smallest path; it is a code change, so it is an explicit exception to rule 4 |
| D9 | — | Bun stays an accepted gap (now "no layer planned", D23, §3.2) | `bun` binary has no unwind tables; fix requires profiler-library fork |
| D10 | — | ~~Reject high-speed sampling port from Coroot~~ **Superseded by D19** for the rate; still no Coroot code or agent patch | No naming failure is caused by sample rate; adds eBPF cost without fixing any cell |
| D11 | — | Metric B defined as B1 (waits, free) + B2 (CPU functions, needs work) | Call counts don't exist in CPU profiles |
| D12 | — | Metric C free; automation is a script | Query API already supports it |
| D13 | — | Fold into agent: **deferred** | Companion works; fold only if 220 MiB/node becomes a real cost |
| D14 | — | ~~SDK scope: tiny preload for Node async only (if chosen)~~ **Superseded by D20** | Larger SDK for memory is a separate decision |
| D15 | 2026-12-16 | This `plan.md` is the master plan; `NOTES.md` holds evidence; `ebpf/plan.md` is superseded | Two plans had drifted apart |
| D16 | 2026-12-16 | **Customer-facing** — Prioby will be published | Owner decision. Drives license files, install docs, support matrix, and the README split of what is ours vs reused (P10) |
| D17 | 2026-12-16 | **One repo: `prioby-profiler`.** Collector, docs and lab move in; `ebpf.git` is archived. Upstream clones are not committed (fetched at the pins). A patched profiler is vendored in `third_party/`, not a separate fork repo | Owner does not want to maintain several repos |
| D18 | 2026-12-16 | Release cuts: **v0.1.0** = the eBPF product (IMPLEMENTATION.md Steps 1–8); **v1.0.0** = + sampling rate (P11) + SDKs (P12–P20); **v1.1** = P2, P3 | Ship what is measured first; the SDK track does not block it |
| D19 | 2026-12-16 | Raise the stock agent's CPU sampling rate (target 1000 Hz, or tiered 100 / 1000 Hz), set by `--profiling-cpu-sampling-frequency` | Catches short bursts; does not fix naming (D10 stays right about that). Cost to be measured in P11 before a default is chosen |
| D20 | 2026-12-16 | A full SDK per language (Node, Python, Ruby, Java, .NET, Bun) is a first-class layer (L3) | Async attribution, memory and JIT call counts are invisible to the kernel. Note: this is the kind of in-app SDK D2 excluded Pyroscope for; L3 is opt-in and L1 stays zero-code |
| D21 | 2026-12-16 | Drop Pyroscope from the lab: delete `judge.mjs` after porting its CPU and memory scoring into `fw-judge.mjs`; remove `tm-pyroscope`. Pyroscope numbers stay in the frozen `results/judge-*.json` | One judge to maintain; the collector never used Pyroscope |
| D22 | 2026-12-16 | The gap list becomes "closed by a layer" vs "eBPF-only signal"; no item stays "accepted" | §3. Four items are not reached by the planned layers (§3.2) and need a decision |
| D23 | 2026-12-16 | Amends D22: Go network, real async Rust network, Bun CPU/disk names and Bun memory are "no layer planned" (§3.2). No Go or Rust SDK; P5 stays blocked until a customer runs Bun | Go and async Rust need the app to pass its context through, so an SDK alone does not close them; P5 is a library fork plus a JITDUMP reader |
| D24 | 2026-12-16 | Delete `lab/coroot/`; keep the frozen Coroot results in `lab/tool-matrix/results/` | Nothing runs Coroot after D21; the folder is only needed to rerun the comparison, which is not planned |
| D25 | 2026-12-16 | The Pyroscope SDK code stays in the 8 lab apps, unused, for v0.1.0; the README says the collector does not use Pyroscope. Clean up in v1.1 | Removing it touches all 8 apps and needs a new baseline; it buys nothing for v0.1.0 |
| D26 | 2026-12-16 | Licenses: Apache-2.0 for the repo (Go code, lab, docs, scripts; root `LICENSE`); GPL-2.0 for the eBPF C (`collector/bpf/LICENSE`, SPDX header per file); `GPL-SOURCE.md` points at the eBPF source | Same license as Parca and the OTel profiler, with a patent grant; the kernel requires a GPL-compatible license for the eBPF programs |
| D27 | 2026-12-16 | Binary, image and container renamed `fwcollector` → `prioby`; image `ghcr.io/kalyanchowdary2000/prioby` (GHCR needs lowercase), tags `v0.1.0`, commit SHA, `latest`. Profile types keep `fireweave_*` (D4) | Last cheap moment before v0.1.0; avoids a breaking rename later. Docker Hub avoided for its anonymous pull limits |
| D28 | 2026-12-17 | Reverses D4 and the profile-type part of D27: every profile type starts with `prioby_` (`fireweave_net` → `prioby_net`, `fireweave_fsync` → `prioby_fsync`, `fireweave_ping` → `prioby_ping`). Data stored before the change keeps the old names; frozen results and NOTES entries before 2026-12-17 use them | Prioby is its own tool, not tied to any one company; one prefix is simpler to explain. Nothing is published yet, so no user depends on the old names |
| D29 | 2026-12-17 | A Prioby UI: one small Node page (`ui/`, no packages) next to Parca. It reads Parca's HTTP query API with the code of `compare.mjs` (same numbers), the collectors' new `-metrics` `/status` JSON, and links to Parca's page for flame graphs. Parca stays unmodified (rule 1). Pages: apps and waits, compare two builds with the gate, SDK data, hosts and status | Users asked for per-function waits, per-call numbers, compare and host health in one place; Parca's page has none of these tables. A fork of Parca's UI would be a second large codebase to maintain |
| D30 | 2026-12-17 | Folder layout: project records (`plan.md`, `IMPLEMENTATION.md`, `NOTES.md`, `release-readiness.md`) in `docs/project/`; `docs/sdk/spec.md` → `docs/sdk/spec.md`; `tools/compare/compare.mjs` → `tools/compare/`; `lab/compose.yml` → `lab/compose.yml` | The root and `docs/` hold what users read; the lab-only compose file sits with the lab; compare is a user tool, not part of the collector |
| D31 | 2026-12-17 | The Prioby page replaces Parca's page for users: it adds Explore (any profile type, label filters, split by a label, a chart and a flame graph), a panel per function (calls and time per call over time, callers, callees, file and lines) and a flame graph of the change between two builds. Docs, the Compose file, the Kubernetes manifest and the e2e test no longer link to Parca's page; `PARCA_LINK` is gone and `docs/find-in-parca.md` became part of `docs/ui.md`. Parca stays unmodified (rule 1): its port stays published on 127.0.0.1 because SDK apps on the host and `compare.mjs` use its API, and its own page keeps running there (Parca has no flag to turn it off). A Parca change was considered (2026-12-17, the user offered it): the only gain found is a function filter on `query_range`, so that a function's chart is one query instead of 20 merged profiles per line; measured 0.47 s for one hour on the lab, so not worth a fork that would cut off users who run their own Parca. Revisit if that chart gets slow on long ranges |
| D32 | 2026-12-17 | `lab/tools-by-language.html` removed (the user found it confusing), with its generator `build-table.mjs` and its screenshots. Its comparison moved to the README, "Compared with other tools": a count per tool and problem, Prioby against stock Parca in the same run with the share of real wait time, and per language every tool. The raw eBPF (bpftrace) columns are left out: it is our test script, not a tool anyone can install. Prioby's rows count what its install shows (collector, the stock agent it runs, an SDK where needed), with the source of each result marked. The numbers stay in `lab/tool-matrix/results/` and NOTES |
| D33 | 2026-12-17 | gRPC and HTTP/2: a round on a connection that carries many calls at once is not a call, so cleartext HTTP/2 connections are not timed as rounds. Go gRPC clients are timed per call by a `uprobe_multi` probe on `ClientConn.Invoke`, with the stack from frame pointers and names from `.gopclntab` in the collector (a `uprobe_multi` program cannot tail-call the profiler's kprobe unwinder). Python and Node gRPC clients are timed by the SDKs. Server sockets are found by listening port per network namespace, not by the ephemeral range. A send by a client library's writer thread (a fixed list: StackExchange.Redis's `DefaultSocketMa`) is charged to the thread that woke it through a futex; not a generic rule, because GIL hand-offs and Go thread wake-ups would charge unrelated stacks. Found on Online Boutique (NOTES) | gRPC's 50051 is inside the ephemeral range; Go writes gRPC from `loopyWriter`, so the kernel stack never shows the caller |

---

## 8. Phased plan

Each phase has a **prompt** (paste to Claude) and a **gate** (must pass before next phase).

### Phase P0 — Repo setup and pins

**Status: done** (2026-12-16). Pins and the `replace` line are in NOTES Phase 0; `collector/go.mod` uses the same `replace` line. Decision: customer-facing (D16), recorded in NOTES "Who the collector is for".

**To re-check (do this yourself, not Claude):**

```bash
# from the prioby-profiler root; upstream/ is filled by scripts/fetch-upstream.sh
for d in parca parca-agent opentelemetry-ebpf-profiler; do echo "$d $(git -C upstream/$d rev-parse --short HEAD)"; done
grep -n "opentelemetry\|ebpf-profiler" upstream/parca-agent/go.mod collector/go.mod
```

Record in `docs/project/NOTES.md`:
- Parca server tag: `v0.30.1` (d9b8bc4f)
- parca-agent tag: `v0.52.1` (37014a9f)
- OTel profiler commit: `e145e0e5`
- The `replace` line from `parca-agent/go.mod` (exact text)
- Decision: internal-only or customer-facing (this drives the SDK and config-requirement documentation)

**Gate**: `NOTES.md` has all three pins, the quoted `go.mod` line, and the internal/customer-facing decision.

---

### Phase P1 — Verify current collector state

**Prompt:**

```
Repo: prioby-profiler. Collector: collector/.
upstream/parca (server v0.30.1), upstream/parca-agent (v0.52.1),
and the OTel eBPF profiler at upstream/opentelemetry-ebpf-profiler (e145e0e5).

Produce a written verification, no code changes:

1. Confirm collector/go.mod pins the OTel profiler via replace
   with the same commit as parca-agent v0.52.1. Quote both lines.
2. List the eBPF C files and confirm each has a GPL-compatible license
   string. Quote the license line from each.
3. List the profile types the writer emits (grep the writer code).
   Confirm they match: prioby_net, prioby_fsync, prioby_ping.
4. Confirm the capability check function exists and what it checks
   (hasCap for CHECKPOINT_RESTORE / SYS_ADMIN). Quote the check.
5. Confirm the four network-round bug fixes are present:
   - tcp_sendmsg starts/closes a round
   - tcp_recvmsg stores last reply
   - tcp_recvmsg return value read as a 32-bit int (kretprobe arg
     declared `int ret`) so -EAGAIN is not counted
   - tcp_close deletes socket state
6. List every place a new profile type would need to be registered
   (writer, aggregator, any validation).

Output a numbered list with file paths and quoted code. Flag anything
that does not match.
```

**Gate**: all six items confirmed; any mismatch becomes a bug ticket before proceeding.

---

### Phase P2 — Metric A, C and B1 automation

This phase closes the three "free" metrics. No fork needed.

**Prompt:**

```
Repo: prioby-profiler (collector/).
Data source: the Parca query API the UI uses. Working query code to reuse
(not a harness for this phase):
lab/tool-matrix/fw-judge.mjs (prioby_net / prioby_fsync; after
IMPLEMENTATION.md Step 1b also parcaCall("ProfileTypes"),
parca_agent:samples:count:cpu:nanoseconds:delta and
parca_agent:wallclock:nanoseconds:samples:count:delta, ported from
judge.mjs).
Labels differ: agent profiles carry container="<name>", collector
profiles carry container_id="<id>" (fw-judge.mjs:109). Map one to the
other (docker inspect, as fw-judge.mjs does) before joining.

Task 1 — version label check:
  - Query any profile in the running Parca server and list its labels.
  - Report whether a version / commit / image tag label exists.
  - If it does not, propose how to get the APP's build (image tag or
    commit) onto profiles. A label from the collector's own env var
    labels the collector, not the app: not acceptable. CPU profiles come
    from the stock agent, whose labels cannot be patched. The collector
    knows container_id; check whether container_id -> image tag works,
    and whether parca-agent v0.52.1 relabelling can add it. Say
    "not sure" where the code does not answer it.

Task 2 — compare script (Metric A + C + B1):
  Write tools/compare/compare.mjs that:
  - takes two windows (before commit X, after commit Y) and a profile type
  - queries the Parca server query API for both windows
  - for prioby_net / prioby_fsync: prints per function:
      calls (window A → window B)
      total wait ns (A → B)
      ns per call (A → B)
  - for CPU samples: prints per function:
      CPU ns (A → B)              (Metric A)
      share of app CPU (A → B)    (Metric C)
      delta in percentage points
  - outputs a markdown table and a JSON file under results/
  - is run by hand (one command, documented in its usage line); no
    deploy hook yet
  Do NOT modify the collector.

Constraints:
  - Use only the query API the Parca UI uses (cite the endpoint or gRPC method).
  - Do not invent a new backend.
  - If the version label is missing, stop after Task 1 and report.
```

**Gate**: the compare script runs against two windows of your lab data and produces the expected table; if the version label was missing, the label has been added and a fresh run confirms it appears in profiles.

---

### Phase P3 — Metric B2 for native functions (Rust, Go, C)

**Prompt:**

```
Add an eBPF uprobe-based call counter for named native functions
(kprobes attach only to kernel functions).
Target: Rust and Go functions in the lab apps (e.g. listProducts,
scoreOrders). The goal is CPU-per-call = CPU ns ÷ call count.

Design only first (no code):
1. Where does the counter attach? (uprobe on the function symbol, resolved
   per PID via /proc/<pid>/maps + ELF symbol table.) Confirm the symbol
   exists in the release build (not inlined); Rust names are mangled.
1b. What does one uprobe hit cost? scoreOrders is CPU-hot, so the probe
   changes the CPU-per-call it measures. Measure CPU with probe off vs on.
2. What map holds the counter? Key = (pid, symbol id, container_id)?
   Bound the size; evict when full?
3. How does the counter reach Parca? New profile type prioby_calls/count
   with labels comm, pid, container_id, function? Or a label on the
   existing prioby_net?
4. How does the compare script join it with CPU samples (Phase P2) to
   compute B2? CPU samples come from the agent (label container=<name>),
   counts from the collector (container_id=<id>): use P2's mapping.

Then implement:
- one eBPF C file, GPL-compatible license line, one flag to enable.
- the counter joins CPU samples by (function, window) in the compare script.
- do not break existing probes; default off.

Gate: lab Rust app shows scoreOrders with calls/count in Parca; the compare
script prints CPU-per-call for two windows; probe cost reported.
```

**Gate**: `scoreOrders` in Rust shows a call count in Parca; CPU-per-call computed for two windows; the uprobe's own CPU cost measured (probe off vs on).

**Note**: this only works for native languages. JIT languages get call counts from their SDK (D20, P13–P18).

---

### Phase P4 — Ruby offset fix (patched profiler, vendored in `third_party/`)

Small, concrete. Closes Ruby names. Root cause and evidence: NOTES "Ruby track (2026-12-16)".

Two bugs; one is already fixed:
- **Done:** top C-function frame lost → `interp.Ruby.SkipNativeResume = true` in `collector/main.go:98` (deployed image `sha256:e8cabfc7…`).
- **Left:** for Ruby 3.3 on arm64 the library reads `during_gc` from `rb_vm_t.gc.objspace` at offset **1320**; the real offset is **1328** (`interpreter/ruby/ruby.go:1682`). With the wrong offset every stack is `(garbage collection)` → `(running)`.

**Prompt:**

```
The pinned OTel eBPF profiler (Parca fork e145e0e5) uses offset 1320 for
rb_vm_t.gc.objspace (the during_gc read) for Ruby 3.3 on arm64; the real
offset is 1328 (measured in ruby:3.3.0, 3.3.6, 3.3.9, 3.3.11, 3.3.14
arm64 images; see NOTES "Ruby track"). SkipNativeResume is already set
in collector/main.go.

0. First, in collector/ (our code): count the GC placeholder frames
   ("(garbage collection)", "(running)") separately in the 60 s frame
   log line. Today they count as named, which hid this bug. Check the
   line shows them on the current build (it should: Ruby is broken).
1. Quote the line in interpreter/ruby/ruby.go (expected near 1682).
2. Show the minimal fix (1320 -> 1328, Ruby 3.3, arm64 only). This is Go
   code, not eBPF C.
3. Vendor the profiler into this repo (D17): git subtree add --squash
   of Parca's fork at e145e0e53748 into
   third_party/opentelemetry-ebpf-profiler (one commit: unmodified),
   then the one-line change as its own commit. Point collector/go.mod at
   it: replace go.opentelemetry.io/ebpf-profiler =>
   ../third_party/opentelemetry-ebpf-profiler (the only local-path
   replace allowed, rule 10). The Docker build context must include
   third_party/. Record the base commit in docs/project/NOTES.md. An upstream PR
   is optional, after the gate. Show the replace line change
   (collector/go.mod).
4. Test: run tm-ruby-plain, check the deployed collector names
   save_receipt_sync (disk), list_products (DB), get_shipping_quote
   (network); compare with the throwaway-image results in NOTES
   (70% / 83% / 99% of /stats).

Rules:
- Record the vendored base commit and our patch commit in docs/project/NOTES.md.
- No change to parca-agent.
- Report the rebase cost: which file(s) need re-applying per release.
```

**Gate**: the frame log line's GC-placeholder count for Ruby drops from most frames to near 0 (only real GC samples remain), and Ruby disk, DB and network functions are named by the deployed collector, built with the `replace` pointing at the vendored `third_party/` copy, within a few points of the NOTES throwaway-image results. An upstream PR is not part of the gate. Ruby CPU: report what Parca shows; it was not measured before, so it is not part of the gate.

---

### Phase P5 — Bun frame-pointer fallback (profiler-library fork)

Large. Would close Bun CPU/disk names (not async).

**Status: blocked.** It needs a new decision that overrides D9 and the NOTES owner decision "no fork" (2026-12-15). Record it in §7 first.

**Scope (NOTES "Bun track"):** a frame-pointer fallback alone does **not** name Bun's JS functions. It only walks into anonymous JIT memory, which has addresses and no names. Naming needs all four:
1. a frame-pointer rule for ELF files without unwind tables (the library already does this for Go, `elfgopclntab.go:857`);
2. frame-pointer unwinding through anonymous JIT memory;
3. a new JITDUMP reader (none exists in the agent or the library);
4. two app settings in each Bun app: `BUN_JSC_useJITDump=1`, `BUN_JSC_jitDumpDirectory=/tmp`.

JITDUMP output itself works (NOTES B1 passed); what failed was the library unwinding Bun (B2).

**Prompt (only after the decision):**

```
Code: third_party/opentelemetry-ebpf-profiler (vendored in P4; Parca fork e145e0e5 + our commits). bun 1.4.5 (arm64) has
no .eh_frame/.debug_frame (84 MB of code) but keeps frame pointers.
JITDUMP output works with BUN_JSC_useJITDump=1 and
BUN_JSC_jitDumpDirectory=/tmp. See NOTES "Bun track".

Design only (no code):
1. Quote the Go frame-pointer path (elfgopclntab.go) and where unwind
   rules are chosen (nativeunwind/elfunwindinfo/stackdeltaextraction.go).
2. Generic fallback: no .eh_frame/.debug_frame -> frame-pointer rule.
3. Unwinding through anonymous JIT memory: what changes in the eBPF
   unwinder (GPL C in the fork; flag it).
4. JITDUMP reader: where it hooks into symbolization.
5. Risks: wrong unwind = bad stacks = worse than no names.
6. What is upstreamable, what is Bun-only.

If the design is sound: implement behind a flag in third_party/opentelemetry-ebpf-profiler, test on the
Bun lab app (CPU + fsync), confirm the fsync count still matches
(2,266 / 2,266 in fw-2026-12-16T08-53-55-742Z.json).

Rules:
- Do NOT attempt async attribution — same wall as Node.
- If frame-pointer walking produces garbage stacks, revert and record why.
```

**Gate**: Bun CPU and fsync JS functions named in Parca; fsync count still exact.

---

### Phase P6 — superseded

Replaced by the SDK track (D20): P12 (SDK spec) and P13 (Node SDK). The rules from the old P6 prompt carry over: capture the caller's stack at the call site (AsyncLocalStorage only carries context), do not duplicate `prioby_net` timing, default off.

---

### Phase P7 — Judge re-run (delta check)

**Prompt:**

```
Harness: lab/tool-matrix/fw-judge.mjs
(usage: node fw-judge.mjs [--seconds 45] [--targets java-plain,...]
[--kinds db,net,disk] [--no-restart]). It scores fwcollector and stock
Parca from the same run; raw eBPF comes from the latest results/raw-*.json.

Add the "prioby" row (collector + any SDKs enabled). Keep all existing
rows unchanged (stock Parca, raw eBPF, fwcollector).

Run fw-judge.mjs on all 8 targets (after D21 it scores DB, network,
disk, CPU and memory; judge.mjs no longer exists).
Expected deltas vs the previous run (fw-2026-12-16T08-53-55-742Z.json):

- Ruby disk/DB/network names: should now appear (Phase P4)
- Bun CPU/disk names: should now appear, only if P5 ran
- Node async DB/HTTP: only once P13 shipped (SDK rows are P19)
- All other cells: unchanged

Report the delta table. Flag any unexpected regression immediately.
```

**Gate**: delta table matches expected; no regressions in any row.

---

### Phase P8 — Docs, licenses, and the results page

**Status:** NOTES Phase 8 already has the license section (our eBPF C GPL-2.0, profiler Go Apache-2.0, what is owed internal vs distribution). This phase updates it for any fork (P4/P5) and SDK (P6). Architecture page: `docs/architecture.html`. Results page: `lab/tools-by-language.html` (built by `lab/tool-matrix/build-table.mjs`, which reads `results/judge-*.json`; check how the fwcollector rows get in).

**Prompt:**

```
Update NOTES.md and the architecture page with:
1. New project name (Prioby) and profile-type prefix rule
   (prioby_* preserved; new types use prioby_*).
2. Updated coverage table with the Ruby/Bun/SDK cells.
3. Updated gap map (plan §3: what each layer closed, the "no layer planned" items).
4. Updated overhead numbers if Phase P9 ran.
5. License section (exists in NOTES Phase 8): add any fork's changed
   files (GPL-2.0 for eBPF C, Apache-2.0 for Go; modified GPL files
   must say they were changed) and the SDK's license. The published
   license files themselves are P10.

Then rebuild the results page from the latest judge run; ensure the
"updated" timestamp and run file match.
```

**Gate**: page and NOTES agree on every number; gap map matches what the judge says.

---

### Phase P9 — Deploy and measure overhead

**Status: done on Docker Desktop** (NOTES Phase 9): `lab/compose.yml` deploy and rollback, the six capabilities, `-ping` healthcheck, `probe … attached` / `failed` log lines, measured overhead (§1.4). **Left:** a real node, and a DaemonSet or systemd unit. **This phase also owns x86_64 and a second kernel** (§11): at least one real node is x86_64 with a kernel other than 7.0.

**Prompt:**

```
Deployment for fwcollector + stock agent + server on a real node.
Existing: collector/Dockerfile, lab/compose.yml (caps, healthcheck,
log lines; see NOTES Phase 9). Add only what a real node needs:
- DaemonSet or systemd unit with the six required capabilities,
  pid/cgroup host, /sys/kernel/debug mounted
- rollback: stop the collector; stock Parca continues
- at least one node is x86_64 with a kernel other than 7.0: check the
  probes attach, one function is named, fsync counts are exact; run a
  fw-judge.mjs subset there
- overhead: measure THIS collector's and the agent's CPU, memory, and
  request-rate delta on a real node (not Docker Desktop)

Output measured numbers; do not quote upstream figures.
```

**Gate**: measured CPU, memory, request-rate delta on a real node recorded in `NOTES.md`; x86_64 and a second kernel checked. Until then the results page and P7 state "arm64, kernel 7.0 only".

---

### Phase P10 — Publish readiness (customer-facing, D16)

**Why:** P0–P9 make the code work; nothing yet makes it publishable. Run after P1. The consolidation into this repo (D17) happens before everything else (IMPLEMENTATION.md Step 1).

**Decisions needed first (owner):**
1. License for **our Go code** (NOTES: "none chosen yet"). Our eBPF C stays **GPL-2.0** (it must: GPL-only helpers and the tail call into the profiler's GPL program), so it cannot take the Go license.
2. Image registry and name: decided D27 (`ghcr.io/kalyanchowdary2000/prioby`, binary `prioby`).
3. The lab is in the public repo (D17), so its results are published with it. Decide how the benchmark page presents Parca, Pyroscope and Coroot (their names, our measurements).
4. Name check for "Prioby" (trademark/collision) — owner to search; not done here.

**Checklist:**

| Item | What it must contain |
|---|---|
| Consolidation | Done first (IMPLEMENTATION.md Step 1, D17): collector, docs and lab in `prioby-profiler`; `ebpf.git` archived. P10 only checks nothing outside the repo is needed to build, deploy or judge |
| `LICENSE` (ours) | Go code and lab: the license from decision 1. `collector/bpf/*.bpf.c`: GPL-2.0 text (SPDX headers already say GPL-2.0). `third_party/` keeps its upstream licenses |
| Third-party licenses | Done in `licenses/` by `scripts/third-party.sh` (42 modules, arm64 + amd64, 2026-12-16). Generated from the modules **linked into the binary** (`go list -deps`), not by hand. Includes the Parca OTel fork (Apache-2.0 + its `LICENSES/`), cilium/ebpf (MIT), google/pprof (Apache-2.0) |
| `NOTICE` | **Owed**: `github.com/elastic/go-freelru` and `google.golang.org/grpc` ship NOTICE files and are linked in. (NOTES Phase 8 says no NOTICE is owed; that checked only the fork — correct NOTES.) The OTel fork has no NOTICE. Parca server and agent are **not** in our binary: nothing owed for them unless we ship their images |
| GPL source | If we ship a binary or image: the complete source of both GPL-2.0 eBPF parts, with build scripts, or a written offer (3 years). Ours: `collector/bpf/`. The profiler's `support/ebpf` (embedded as `tracer.ebpf.<arch>`): after P4 it is in this repo (`third_party/`), so the repo itself is the source; before P4, link the pinned fork commit. Modified GPL files marked as changed |
| eBPF license lines | Re-check `SEC("license") = "GPL"` in every `.bpf.c` after any P4/P5 change (P1 checks it today) |
| Trademark | "Parca" not in the product name; README says "runs alongside Parca". Benchmark page: Parca, Pyroscope, Coroot are their owners' names |
| README: ours vs reused | Pyroscope and Coroot appear only in the frozen results, as the original comparison baseline (D21). One paragraph: ours = probes, profile types, collector, lab and judge; reused = Parca server and agent (run unmodified, not shipped), Parca's OTel profiler fork (linked; vendored with our patches in `third_party/`, which keeps its own licenses) |
| Security posture | Six capabilities + `pid`/`cgroup` host + `/sys/kernel/debug`, no `--privileged`; kernel ≥ 5.10 with BTF; why `CHECKPOINT_RESTORE` (reads `/proc/<pid>/map_files` to name runtime frames); WriteRaw has no auth, so the Parca server must be on a private network |
| Version | `prioby` has **no** version flag today (`main.go` flags: `-server`, `-fsync`, `-net`, `-flush`, `-ping`). Add `-version`, set at build time |
| Image | `lab/compose.yml` builds `image: prioby` locally. Publish a multi-arch image to `ghcr.io/kalyanchowdary2000/prioby`, tags `v0.1.0`, the commit SHA, `latest` (D27) |
| CHANGELOG | First release entry |
| Install doc | For someone who has never seen the repo: one `docker run` with the six caps, host access, and `-server http://<parca>:7070 -fsync -net` (the collector's flags; `--remote-store-address` is a parca-agent flag, not ours). Plus "run the stock agent too" (§4.4) |

**Gate**: someone who has never seen the repo can `docker run` the published image against their own Parca server and see `prioby_net` / `prioby_fsync`; the repo has LICENSE, third-party licenses, NOTICE texts, and GPL source for everything in the binary; README states what is ours and what is reused.

---

### Phase P11 — CPU sampling rate (L2, D19)

The stock agent samples CPU; fwcollector does not (it never attaches perf sampling, NOTES "No second CPU profiler"). So the rate is a **stock-agent flag**, `--profiling-cpu-sampling-frequency` (`upstream/parca-agent/flags/collector.go:36`; lab: `AGENT_SAMPLING_HZ` in `lab/parca/docker-compose.yml`, default 19). No library patch: `third_party/` is used only by fwcollector.

**Prompt:**

```
Measure the stock parca-agent at --profiling-cpu-sampling-frequency 19,
100 and 1000 on the lab (same load, same apps, off-CPU setting fixed):
- agent CPU and memory (same method as NOTES Phase 9)
- Parca server CPU, memory and storage growth per minute
- lost samples: find what the agent reports (log or :7071/metrics);
  say "not sure" if it reports none
- CPU verdicts from fw-judge.mjs (after D21) at each rate
- one short-burst test: a function that runs ~5 ms about once per second;
  how often does it appear per 10 s window at each rate
Then propose the default and the opt-in tier. Do not patch the agent.
```

**Gate**: numbers for 19 / 100 / 1000 Hz in NOTES; a default and an opt-in tier chosen; plan §4.4 updated. Sampling math to check against: at 19 Hz a 5 ms burst gets a sample about 1 time in 10; at 1000 Hz about 5 samples every time. Over long windows both converge to the same share, so the gain is in short windows and rare bursts.

---

### Phase P12 — SDK spec (L3, D20)

Design only, no code. One spec all SDKs follow.

- **Wire format:** the collector's: `POST /api/profiles/writeraw`, JSON over the HTTP gateway (`collector/writer.go`). No auth on that endpoint (§4.4): Parca on a private network.
- **Profile types:** `prioby_async` (`async_wait/nanoseconds`, `calls/count`), `prioby_memory` (per runtime: allocated and in-use), `prioby_calls` (`calls/count`).
- **Labels:** `comm`, `pid`, `container_id`, `function`, `version` (the app's build: this is the clean source for plan §5.4).
- **Switch:** `PRIOBY_SDK_ENABLED=1`, default off; one activation line per runtime.
- **Must not duplicate** the eBPF-only signals (§3.3).
- **Build or reuse:** all 8 lab apps already embed Pyroscope's SDKs (`lab/tool-matrix/apps/*`). Decide whether L3 wraps an existing open-source SDK or is new code. Whether Parca can ingest those SDKs' output directly: not sure, check.

**Gate**: `docs/sdk/spec.md` reviewed; the build-or-reuse decision recorded in §7.

---

### Phases P13–P18 — one SDK per language (L3, D20)

Order (D20 pushback: biggest gap surface first): Node, Python, Ruby, Java, .NET, Bun. Each SDK lives in `sdk/<language>/`. Estimates are the proposal's, not measured.

| Phase | Language | Async attribution | Memory | Delivery | Est. |
|---|---|---|---|---|---|
| P13 | Node | `AsyncLocalStorage` + caller stack captured at the call site | V8 heap profiler | npm, `--require` | 3–5 d |
| P14 | Python | `contextvars` | `tracemalloc` | PyPI, `sitecustomize` | 5–8 d |
| P15 | Ruby | Fiber-local | `ObjectSpace` | RubyGems, `-r` | 3–5 d |
| P16 | Java | context propagation across `CompletableFuture` | JFR | `-javaagent` | 5–10 d |
| P17 | .NET | `AsyncLocal<T>` | EventPipe | `DOTNET_STARTUP_HOOKS` | 5–10 d |
| P18 | Bun | `AsyncLocalStorage` | JavaScriptCore: none (checked in P18, §3.2) | `--preload` | 2–3 d |

**Prompt (per language):**

```
Write the Prioby SDK for <language> in sdk/<language>/ to docs/sdk/spec.md.
Scope: async DB/HTTP attribution to the initiating function, memory
(if the runtime allows), call counts. One activation line; default off.
If the runtime cannot attribute the wait to the initiating function, say
so and stop. Test on the lab app with the SDK on: the async DB and HTTP
functions are named in Parca; the eBPF cells (prioby_net,
prioby_fsync) are unchanged; measure the app's request rate SDK off
vs on.
```

**Gate (each)**: the language's lab app names its async DB/HTTP functions (and memory where planned) in Parca; eBPF cells unchanged; overhead measured.

---

### Phase P19 — Judge for SDK types

Extend `fw-judge.mjs` to score `prioby_async`, `prioby_memory`, `prioby_calls` in the 8-language matrix, next to the L1 rows.

**Gate**: SDK rows in the judge; no change in the L1 rows.

---

### Phase P20 — SDK packaging and docs

Publish each SDK (npm, PyPI, RubyGems, Maven, NuGet, Bun preload); one install page per language; support matrix (§4.4) updated; license per package (B3).

**Gate**: someone with no context installs one SDK from its registry into a lab app and sees its functions named.

---

## 9. Test harness — what the judge does

- Runs **8 language apps** with **5 known problem functions** each. `fw-judge.mjs` scores all 5 for stock Parca and 3 of them (DB, network, disk) for fwcollector, which records waits only. Parca memory exists only for Go and Rust (their own pprof endpoints, scraped by `lab/parca/parca.yaml`).
- Traffic pattern: 45 seconds per app, thousands of requests.
- Each app exposes `/stats` with true timings.
- Judge queries Parca's API and compares attributed time vs `/stats`.
- Verdict per cell: **✓ Found / ~ Partially found / ✕ Not found**.
- Tool rows: stock Parca, raw eBPF, fwcollector (→ prioby collector); SDK rows after P19.
- `fw-judge.mjs` is the only judge (D21). `judge.mjs` (Pyroscope, Parca, Coroot, and the `--raw` bpftrace mode) is deleted; its numbers stay in `results/judge-*.json` and `results/raw-*.json`, so the raw eBPF row is frozen too.
- The judged apps are the `plain` services in `lab/tool-matrix/apps/<lang>/compose.yml` (plus `tm-rust`, `tm-bun`); the agent's off-CPU setting is in `lab/parca/.env`.
- Thresholds for wait cells (DB, network, disk): ≥ 10% of the true time = found, ≥ 1% or per app only = partly. CPU: ≥ 10% share of the app's CPU. Memory: ≥ 30% share of the profile. This rule does not fit sampled off-CPU data (`--off-cpu-threshold` < 1); see NOTES Phase 6 + 7.

### Running the judge

```bash
cd lab/tool-matrix
# once: docker compose -f apps/<lang>/compose.yml up -d <plain service>; lab/parca and lab/compose.yml up
node fw-judge.mjs                    # Prioby collector + stock Parca, all targets, all 5 kinds
node fw-judge.mjs --targets ruby-plain --kinds db,net,disk --seconds 45
```

Flags come from each script's usage line; there are no others.

---

## 10. Fork maintenance procedure

Applies once P4 has vendored the profiler into `third_party/opentelemetry-ebpf-profiler` (D17). Before that, a bump is only the `replace` line in `collector/go.mod`.

### On each upstream release

1. Take the `replace` line from the new parca-agent release: our base is **Parca's fork** at that commit, not upstream OTel (NOTES bump procedure)
2. `git subtree pull --prefix third_party/opentelemetry-ebpf-profiler https://github.com/parca-dev/opentelemetry-ebpf-profiler <commit> --squash`; resolve conflicts with our patch commits
3. `GOOS=linux GOARCH=arm64 go mod tidy` in `collector/`
4. `docker compose -f lab/compose.yml up -d --build` (runs `go generate`, `go test`, build)
5. Run `node fw-judge.mjs` on a subset (at least Ruby + Bun + one native)
6. Compare with the last results file
7. Record the new upstream base commit **and the `prioby-profiler` commit** in `docs/project/NOTES.md`
8. If any cell regressed: stop, investigate, do not ship

### Rebase cost estimate (updated after P4/P5)

- **P4 (Ruby offset)**: 1 line in `third_party/…/interpreter/ruby/ruby.go` (Ruby 3.3, arm64) — trivial; if the upstream PR merges, drop `third_party/` and go back to the module pin
- **P5 (Bun, if decided)**: unwinder rule + eBPF JIT-memory unwinding + a new JITDUMP reader; conflicts likely on upstream unwind changes — not estimated

---

## 11. Open items (not blocking, but recorded)

| Item | Status | Next action |
|---|---|---|
| x86_64 test | Builds (multi-arch image, x86 eBPF objects from `collector/bpf/x86/vmlinux.h`); not run on an x86 kernel | Owned by P9 |
| Second kernel (not 7.0) | Not tested | Owned by P9 |
| Real-node overhead | Docker Desktop only | Phase P9 |
| Internal vs customer-facing | **Decided: customer-facing** (D16) | Obligations now apply: P10 |
| Publish decisions | Our Go license; image registry and binary name; publish the benchmark page or not; "Prioby" name check | Owner; listed in P10 |
| Code in git / CI job | Collector and docs in `ebpf.git` (pushed, `308dfa9`); lab in no repo; plans in `prioby-profiler`. No CI | Consolidate into `prioby-profiler` (D17, IMPLEMENTATION.md Step 1); archive `ebpf.git`. Then `scripts/check.sh` (build + tests + judge subset) |
| Frame counter | Log line every 60 s (`type=total/unnamed`); no `/metrics`; GC placeholder frames count as named, which hid the Ruby bug | **Scheduled: do it in P4**, before the offset fix, so the fix shows in the counter. Then `/metrics` and alert on ratio, not zero |
| Off-CPU threshold | The value is a probability, not a time. Measured 1 / 0.1 / 0.01 (NOTES Phase 6 + 7); 0.1 names the same functions at about ¼ the agent CPU | Owner to confirm 0.1; Parca values are then ~10% of the real wait |
| Results page off-CPU footnote | Conflict found: `build-table.mjs:89` credits Pyroscope's lock hook for Java network; NOTES measured 87% with no Pyroscope (off-CPU). `judge.mjs:307` says Parca keeps "~20–30% of events"; NOTES says threshold 1 records every event | P8: correct both; footnote every Parca disk/DB/network cell with the off-CPU setting |
| Full judge rerun after P4/P5 | Pending | Phase P7 |
| SDK scope | Decided: D20 (six languages) | §3.2: Go and Rust have no SDK; decide or amend D22 |
| Lab reproducibility | Fixed in Step 1b: the judged containers are `plain` compose services; `lab/parca/.env` holds `AGENT_OFF_CPU=1` | — |
| Coroot after D21 | Decided D24: `lab/coroot/` deleted; frozen results kept | — |

---

## 12. Hard-rules block (paste at the top of every Claude session)

```
Context: Prioby profiler — a companion eBPF collector for stock Parca.
Repo: prioby-profiler (the only repo, D17).
Plan: plan.md (master), IMPLEMENTATION.md. Evidence: docs/project/NOTES.md.
Code: collector/ (collector), lab/tool-matrix (fw-judge.mjs, the only
judge after D21), lab/parca (lab server + agent), deploy/, sdk/ (P13 on).
Patched profiler (from P4): third_party/opentelemetry-ebpf-profiler.
Upstream reference checkouts at the pins: upstream/ (not in git).
Collector binary: prioby (fwcollector before D27).
Audience: customer-facing (D16) — anything committed is published.

Hard rules:
- Base every file path, flag, and API on code actually in these repos;
  check with ls/grep before asserting. Say "not sure" instead of guessing.
- Do not invent CLI flags, endpoints, or file names. If something does
  not exist, say so.
- One change at a time. Show the diff before I run anything.
- Do not copy eBPF C from Parca or the OTel profiler (importing the OTel
  profiler as a Go dependency is allowed; forking it requires a phase
  decision). Flag any change that touches GPL code.
- eBPF C must have a GPL-compatible license string.
- The acceptance test is the 8-language judge against each app's /stats,
  not "it compiles."
- Do not quote upstream overhead figures; report only measured numbers.
```

---

## 13. Order of work, at a glance

| Phase | Status | What you get | Gate | Risk if skipped |
|---|---|---|---|---|
| P0 | Done (D16) | Three pinned versions; internal vs customer-facing | NOTES complete | Wrong version; config requirement found late |
| P1 | Done (IMPLEMENTATION.md Step 2) | Verified collector state | All six items confirmed | Build on a wrong assumption |
| P2 | Done (Step 19) | App version label + compare script (Metric A + C + B1) | Script produces table; label appears | No old-vs-new comparison possible |
| P3 | Done for Go; Rust `scoreOrders` inlined, no symbol (Step 20) | Call counter for native (Metric B2) | Rust `scoreOrders` call count in Parca; probe cost measured | CPU-per-call unmeasurable for native |
| P4 | Done for the collector (Ruby names via `third_party/`); stock agent's Ruby CPU still unnamed | Ruby names fixed; GC frames counted | Ruby disk/DB/network named via the vendored `third_party/` patch | Ruby stays blind |
| P5 | Blocked on decision (D9) | Bun CPU/disk names fixed | Bun CPU/disk JS functions named | Bun stays blind |
| P6 | Superseded (D20) | — | — | — |
| P7 | After P4 (and P5 if run) | Judge delta table | Expected deltas; no regressions | "Works" without evidence |
| P8 | License section exists | Docs and results page updated | Page and NOTES agree | Stale numbers |
| P9 | Done on Docker Desktop | Measured overhead on real node; x86_64 + second kernel | Numbers in NOTES | Quoted instead of measured; coverage overstated |
| P10 | Done: v1.0.0 published 2026-12-17; v1.1.0 prepared 2026-12-19 | Publishable repo: licenses, NOTICE, GPL source, image, install doc | A stranger runs the image against their own Parca | Published without license compliance; nothing to run |
| P11 | v1.0 (D18) | Sampling rate measured and set (L2) | 19/100/1000 Hz numbers; default chosen | Short bursts missed |
| P12 | v1.0 | SDK spec; build-or-reuse decided | Spec reviewed | SDKs diverge |
| P13–P18 | v1.0 | SDKs: Node, Python, Ruby, Java, .NET, Bun | Each lab app names its async functions | Async and memory stay blind |
| P19 | v1.0 | Judge scores SDK types | SDK rows, L1 rows unchanged | "Works" without evidence |
| P20 | v1.0 | SDKs published with docs | Stranger installs one SDK | Nothing to install |

---

## 14. What stays out after all phases

After P0–P20, by D22 nothing is an "accepted gap". What remains:

- **eBPF-only signals** (§3.3): by design, not gaps.
- **No layer planned** (§3.2, D23): Go network, real async Rust network, Bun CPU/disk names, Bun memory.
- **Coverage not yet tested**: x86_64 and a second kernel (P9).

---

## 15. Version history

| Date | Change |
|---|---|
| 2026-12-14 | Project started as companion collector (fwcollector) |
| 2026-12-15 | Bun root cause established (no unwind tables); rejected JITDUMP parser |
| 2026-12-16 | Regression check passed after pin/capability changes; full 8-language run saved |
| 2026-12-16 | Renamed umbrella to Prioby; profile-type prefix kept as `fireweave_*` |
| 2026-12-16 | This document created; reconciled with NOTES.md and made the master plan (D15) |
| 2026-12-16 | Second review: Go gap is network, not DB; judge scope (fw-judge = DB/net/disk); Metric A in P2; B2 for JIT not planned; label mapping; rebase base = Parca fork |
| 2026-12-16 | D16 customer-facing; P0 closed; §4.4 support matrix; P10 publish readiness (NOTICE owed for go-freelru and grpc) |
| 2026-12-16 | D17 one repo: layout, vendored profiler instead of a fork repo, rule 10 exception |
| 2026-12-16 | D18 release cuts; D19 sampling rate (overturns D10's rate part); D20 SDK per language (overturns D14); D21 drop Pyroscope / one judge; D22 gap map; new phases P11–P20; P6 superseded |
| 2026-12-16 | D23 amends D22 (no layer planned for Go/Rust network, Bun); D24 delete `lab/coroot`; D25 Pyroscope SDK code stays dormant in the apps |
| 2026-12-16 | D26 licenses (Apache-2.0 + GPL-2.0 eBPF); D27 rename to `prioby`, GHCR |
| 2026-12-17 | D28 profile types `prioby_*`; D29 Prioby UI; D30 folder layout; D31 the Prioby page replaces Parca's page for users; D32 comparison tables in the README; D33 gRPC and HTTP/2 |

---

*End of plan. Every phase has a gate; if a gate fails, stop and record why before proceeding.*
