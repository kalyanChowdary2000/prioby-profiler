# Prioby: overview, accuracy and support

**Prioby names the function behind database, network and disk waits that stock Parca leaves unnamed.** It is an eBPF collector that runs alongside an unmodified [Parca](https://www.parca.dev/) server and the stock `parca-agent`. No Parca patch, no app code change.

> Status: v1.2.1 is the published release (images on ghcr.io, binaries and install files on the GitHub release; the Node.js and Bun SDK is on npm; the other SDKs are not on their registries yet, install them from this repository). x86_64: the probes load in CI on Ubuntu 22.04 and 24.04 runners; accuracy and overhead were measured on arm64 only ([CHANGELOG](../CHANGELOG.md), [what is still open](project/release-readiness.md)). **How to use it** (Docker, Kubernetes, SDKs, CI): [docs/how-to-use.md](how-to-use.md). All documentation: [docs/](README.md). Evidence: [docs/project/NOTES.md](project/NOTES.md).

## How it works

```mermaid
flowchart LR
    subgraph server["Your server"]
        direction TB
        app["Your app<br/>(code unchanged)"]
        sdk["Prioby SDK<br/>optional add-on loaded by the app<br/>sees: async waits, memory"]
        kernel["Linux kernel<br/>sees everything the app does"]
        agent["Parca agent<br/>(stock)<br/>asks: what is using the CPU?"]
        prioby["Prioby collector<br/>asks: what is waiting?<br/>database, network, disk"]
        app -.- sdk
        app --> kernel
        kernel -- "CPU samples" --> agent
        kernel -- "every wait, timed,<br/>with the function that caused it" --> prioby
    end

    parca[("Parca server<br/>(stock)<br/>stores all the profiles")]
    page["Prioby page<br/>slow functions, time per call,<br/>flame graphs, compare builds, host status"]
    compare["Compare script<br/>before vs after a deploy, in CI"]

    agent --> parca
    prioby --> parca
    sdk --> parca
    parca --> page
    parca --> compare
```

**In plain words:**

1. **Your app runs as usual.** Nothing in its code changes. Every time it reads from the database, calls another service or writes to disk, it waits, and the Linux kernel sees that.
2. **Two helpers watch from the side.** The stock Parca agent records what is using the CPU. The Prioby collector records every wait: how long it took and which function in your app caused it.
3. **Optional: an SDK inside the app.** Some waits are invisible from outside (for example, a Node.js function that starts a database call and moves on). For those, and for memory, the app can load a small Prioby SDK with one line.
4. **Everything lands in one place.** All three send their findings to your Parca server. The Prioby page lists, per app and per function, where the time went and how long each call waited, with each function's call paths, callers and history.
5. **Before vs after.** After a deploy, the Prioby page (or the compare script, in CI) puts the two builds side by side: "this function now uses twice the CPU per call".

**What you get, for example:** "the checkout page is slow" becomes "`listProducts` spent 31 ms per call waiting on the database, 3,690 calls in 45 seconds". Stock Parca samples the CPU, and with off-CPU recording a share of the waits; in the lab its off-CPU data missed the waiting function for Go database calls, .NET async calls and Python asyncio, which Prioby named. Prioby times every wait instead of sampling it, splits it by destination port and counts the calls.

| Question | Who answers it |
|---|---|
| Which function uses the CPU? | Parca agent (stock) |
| Which function waits on the database, the network or the disk, and for how long? | Prioby collector |
| Which async function waits, and which function uses memory? | Prioby SDK (optional) |
| How many times was a function called? | Prioby collector with `-calls` (compiled languages) |
| Did the last deploy make a function slower? | Prioby page (Compare) and the compare script for CI |
| Is the collector on each host healthy? | Prioby page (Hosts) |

## What it does

Stock Parca samples CPU, and with off-CPU recording it samples waits. For a database query, an HTTP call or an `fsync`, it often cannot say which function was waiting. That happens when the thread that waits is not the one that started the call, or the runtime frames are lost. Prioby adds its own kernel probes:

- **`prioby_net`**: every outgoing TCP round (send → last reply), timed, with the stack of the function that sent it and the destination port (5432 = Postgres, …).
- **`prioby_fsync`**: every `fsync`, timed and counted exactly, with the calling stack.

Stacks are walked by the OTel eBPF profiler's unwinders, so Java, .NET, Python, Node, Ruby, Go, Rust and C frames are named. The profiles go to your Parca server, next to the agent's CPU profiles.

Optional: **`prioby_calls`** (`-calls`) counts every call of the native functions you name (C, Go, Rust; kernel ≥ 6.6), so CPU per call can be computed.

**The Prioby page** (http://localhost:7171 with the Compose file) shows each app's slow functions with calls and time per call, compares two builds with a pass/fail gate, lists the SDK data, and shows each host's collector status; click a function for its call paths, callers and history, or explore any profile as a flame graph ([guide](ui.md)). `tools/compare/compare.mjs` compares two builds of one app per function: CPU, share of the app's CPU, waits per call, CPU per call, and SDK data; with `--fail-over` it is a CI/CD gate ([compare guide](compare.md)).

## Quick start

On a Linux server with Docker (no build: the images are on ghcr.io, `ghcr.io/kalyanchowdary2000/prioby` and `prioby-ui`):

```sh
mkdir prioby && cd prioby
for f in compose.yml parca-agent.yaml parca.yaml; do curl -fsSLO https://github.com/kalyanChowdary2000/prioby-profiler/releases/download/v1.2.1/$f; done

# try it on one machine (also starts a Parca server to store the data; the Prioby page: http://localhost:7171)
docker compose --profile parca up -d

# or send to your own Parca server (one node name per host)
PARCA=10.0.0.5:7070 NODE_NAME=$(hostname) docker compose up -d

# this host already runs parca-agent: start only the collector and the page (docs/existing-parca.md)
PARCA=10.0.0.5:7070 NODE_NAME=$(hostname) docker compose up -d prioby ui
```

This runs the stock Parca agent, the Prioby collector and the Prioby page, already set up. A demo app with known slow functions and a walk-through: [quick start](quickstart.md). Settings and the install without Compose: [install](install.md); Kubernetes: [kubernetes](kubernetes.md); with a Parca you already run: [existing Parca](existing-parca.md). Something wrong: `prioby -check` and [troubleshooting](troubleshooting.md).

## Compared with other tools

**The test.** We wrote one small shop app in 8 languages. Every copy has the same five slow functions, one per kind of problem. We ran each copy under load for 45 seconds, asked each tool which function caused each problem, and checked the answer against the app's own timings. A tool scores only when it names the right function; "the app is slow" does not count.

> **When these numbers are from.** Every table in this section was measured between 2026-12-14 and 2026-12-17, with the collector of that time. Since then: stacks are walked to a budget and the time of events not walked is shared out (2026-12-19), so a function's share is now an estimate on a busy host ([numbers](numbers.md#exact-totals-sampled-stacks)); Go `net/http` client calls are named per caller on kernel 6.6+ (2026-12-18); the Node SDK names Bun's CPU per JavaScript function. None of these was re-judged yet, so the Go network and Bun CPU cells below show the old result ([support](support.md) has the current coverage). Re-measuring with the shipped image is open ([release-readiness](project/release-readiness.md)).

**Problems each tool found** (out of 8 languages):

| Problem planted in the app | Prioby | Pyroscope | Parca | Coroot |
|---|:-:|:-:|:-:|:-:|
| Slow database query (`listProducts`) | **8 of 8** | 1 of 8 | 2 of 8 | 0 of 8 |
| Slow call to another service (`getShippingQuote`) | **7 of 8** | 2 of 8 | 2 of 8 | 0 of 8 |
| Slow disk write (`saveReceiptSync`) | **7 of 8** | 4 of 8 | 6 of 8 | 3 of 8 |
| High CPU (`scoreOrders`) | **6 of 8** | 7 of 8 | 6 of 8 | 3 of 8 |
| High memory (`renderCatalogRows`) | **7 of 8** | 6 of 8 | 2 of 8 | 2 of 8 |
| **All problems** | **35 of 40** | **20 of 40** | **18 of 40** | **8 of 40** |

**By language** (out of the 5 problems):

| Language | Prioby | Pyroscope | Parca | Coroot |
|---|---|---|---|---|
| Go | 4 of 5 · missed network | 3 of 5 · missed database, disk write | 3 of 5 · missed database, network | 3 of 5 · missed database, network |
| Java | 5 of 5 | 5 of 5 | 4 of 5 · missed memory | 2 of 5 · missed database, network, disk write |
| .NET | 5 of 5 | 3 of 5 · missed database, network | 2 of 5 · missed database, network, memory | 2 of 5 · missed database, network, memory |
| Python | 5 of 5 | 3 of 5 · missed database, network | 2 of 5 · missed database, network, memory | 0 of 5 |
| Node.js | 5 of 5 | 3 of 5 · missed database, network | 2 of 5 · missed database, network, memory | 1 of 5 · missed database, network, CPU, memory |
| Rust | 5 of 5 | 2 of 5 · missed database, network, disk write | 5 of 5 | 0 of 5 |
| Ruby | 4 of 5 · missed CPU | 1 of 5 · missed database, network, disk write, memory | 0 of 5 | 0 of 5 |
| Bun | 2 of 5 · missed disk write, CPU, memory | 0 of 5 | 0 of 5 | 0 of 5 |

What "Prioby" means in these tables: a full Prioby install. The Prioby collector finds the waits (database, network, disk). CPU comes from the stock Parca agent that Prioby runs alongside, so Prioby's CPU score is Parca's; that agent's off-CPU data (sampled; the app page's Off-CPU section scales it back by its threshold) also finds the async Rust network call, which the collector times only per app. Memory, and async calls in Node.js, Bun and Java, come from the optional [Prioby SDK](sdk/README.md) loaded into the app. Parca, Coroot and Prioby need no change to the app; Pyroscope needs its library added to each app.

**How much of the real wait time each tool put on the right function** (Prioby and stock Parca, measured in the same run; "app only" means the waits were counted and timed for the app, but not tied to a function):

| Language | Database: Prioby | Database: Parca | Network: Prioby | Network: Parca | Disk: Prioby | Disk: Parca |
|---|--:|--:|--:|--:|--:|--:|
| Go | **100%** | — | app only | — | **95%** | 44% |
| Java | **99%** | 92% | **100%** (SDK) | 86% | **92%** | 83% |
| .NET | **99%** | — | **99%** | — | **93%** | 77% |
| Python | **90%** | 55% | **97%** | 54% | **51%** | 48% |
| Python, asyncio | **78%** | app only | **94%** | — | | |
| Node.js | **100%** (SDK) | — | **100%** (SDK) | — | **92%** | 79% |
| Rust | **99%** | 90% | **99%** | 84% | **94%** | 88% |
| Rust, async | **100%** | 81% | app only | **85%** | | |
| Ruby | **80%** | — | **95%** | — | **29%** | — |
| Bun | **100%** (SDK) | — | **100%** (SDK) | — | counted, not named | — |

— = not found. Python and Ruby disk: the judge's time for the disk function includes waiting for the GIL/GVL behind the load's CPU requests (fsync time does not change); in runs with only the disk, database and network load, Prioby put 85% (Python) and 79% (Ruby) on the function ([NOTES](project/NOTES.md), section "Interpreter lock and the 5-kind load"). .NET is its async code (blocking code: Prioby 99% and 100%, Parca 86%). Prioby also counts every disk flush exactly: 2,153 in the Go function against 2,155 made by the app.

<details>
<summary>How the test was run, and OBI</summary>

- Versions: Pyroscope 2.5 (a library inside each app), Parca server v0.30 and agent v0.52 (recording every off-CPU event), Coroot's node agent (latest on 2026-12-14), Prioby's collector and SDKs from this repository. Docker on an Apple Silicon Mac, Linux arm64.
- Pyroscope, Parca and Coroot were run on 2026-12-14 and not again. Prioby was run later with the same apps and the same judge, with stock Parca in the same run (the table above).
- Found means: for a wait, 10% or more of the app's real wait time is in the function; for CPU, 10% or more of the app's CPU; for memory, 30% or more of the memory profile.
- **OBI** 1.0.1 (OpenTelemetry eBPF Instrumentation) is not in the tables, because it records traces, not functions. It links each database query and HTTP call to the URL that caused it: for 80% or more of the calls in Java, Go, Python, Node.js and Ruby; part of them in .NET and Bun; none in Rust.
- Seen along the way: with Pyroscope in a Java app, Coroot does not start its own Java profiler; Coroot shows each query and call of an app with counts and times but no function, and its .NET and Java database times were about 0.2 ms where the real time was 30 ms; Pyroscope's Python library used about 20% of the app's CPU, and its Node library stops Bun.
- Data: [lab/tool-matrix/results/](../lab/tool-matrix/results); judges `lab/tool-matrix/fw-judge.mjs` and `obi-judge.mjs`; every number: [docs/project/NOTES.md](project/NOTES.md). Pyroscope, Parca, Coroot and OBI are the names of their owners' projects.

</details>

## Overhead

**With its defaults, Prioby costs your apps about what the stock Parca agent already costs.** Measured 2026-12-20 with v1.1.0 on `main`:

| App (pinned to 1 CPU) | Parca agent alone | Agent + Prioby (defaults) | Agent + Prioby (every probe) |
|---|---|---|---|
| Go | −0.1% | −3.2% | −1.6% |
| Node.js | +2.3% | −2.6% | −0.9% |
| Python | −1.8% | −3.4% | −4.8% |
| Java | +0.5% | −1.0% | −0.8% |

Requests a second against no profiler at all. With no profiler, the same app already varied by 2 to 5% between rounds, so most of these are noise. The Prioby collector itself used 1.5% of one core and 232 MiB with its defaults (4.1% and 384 MiB with every probe); the Parca agent next to it used 7 to 11% and about 530 MiB. Those are 30-second runs: after 20 hours on a busy host the collector used 440 to 550 MiB, so leave room above that in a memory limit ([numbers](numbers.md#overhead)).

**How it is measured.** `lab/tool-matrix/overhead.mjs` runs the same shop app in Go, Node.js, Python and Java, each capped at one CPU so that any CPU a profiler takes shows as fewer requests. Each gets the same mixed load (CPU, memory, disk writes with `fsync`, database queries, HTTP calls; 8 workers, 30 s) in four modes: no profiler, the Parca agent alone, the agent with Prioby's defaults, and the agent with every optional Prioby probe. Three rounds, each starting at a different mode; medians. `docker stats` samples the profilers every 5 s.

**Why it is this low.** The collector times every event in the kernel (well under a microsecond each) but walks a stack for only about 2 events per second per CPU per kind, like the agent's 19 Hz sampling, and shares the rest out; the totals and counts stay exact. The optional probes (`-lock`, `-fileio`, `-runq`, `-chan`) fire on every context switch, futex wait or read and write, which sampling cannot avoid, so they are off by default. They show most on Python, whose threads hand the interpreter lock to each other on every request (−4.8%, about 3% more than the agent alone). Details, raw results and per-probe costs: [docs/numbers.md](numbers.md#overhead).

## How Bun is profiled

Bun runs JavaScript on JavaScriptCore, and its `bun` binary has no unwind tables. So from the kernel, neither the Parca agent nor the Prioby collector can name a Bun app's JavaScript functions: the agent's CPU stacks stop at addresses, and the collector counts a Bun app's network and disk waits but cannot say which function made them. Bun is therefore profiled from inside the app, by the Node SDK file, which also runs under Bun:

| What | Where it comes from | Profile |
|---|---|---|
| CPU per JavaScript function, with file and line | JavaScriptCore's own sampler (`bun:jsc`), read by the SDK 19 times a second (Parca's rate), in the main thread and in Workers | `prioby_cpu` |
| Which function waits on the database, Redis, HTTP or a file sync | the SDK wraps `fetch`, `node:http`/`https`, `Bun.sql`, `postgres`, `pg`, `Bun.redis`, `ioredis`, `redis`, Prisma and `fs` syncs, and times each call with the stack of the function that made it | `prioby_async` |
| Memory | JavaScriptCore's live heap total (Bun has no sampling heap profiler, so no allocation stacks) | `prioby_memory` |
| Bun's native time (its HTTP server, JSON, garbage collection) and the whole process's CPU | the stock Parca agent, unnamed | `parca_agent` CPU |

Turn it on without changing the app's code or start command: mount `sdk/node/index.cjs` and set four variables.

```yaml
environment:
  PRIOBY_SDK_ENABLED: "1"
  PRIOBY_SERVER: http://parca:7070
  BUN_OPTIONS: --preload=/opt/prioby/index.cjs   # loads the SDK into every bun the app starts
  BUN_JSC_useSamplingProfiler: "1"               # keeps the names of functions JavaScriptCore inlines
  BUN_JSC_useTailCalls: "0"                      # keeps functions that end in `return other()` on the stack
volumes:
  - ./sdk/node/index.cjs:/opt/prioby/index.cjs:ro
```

The Prioby page then lists a Bun app's functions from `prioby_cpu`, labelled **JS CPU (Bun SDK)**, next to their waits. Measured against the main thread's own CPU time, the SDK accounted for 98 to 100% of it, and each function's share was within 4 points of its timed share. The exception is a function busy in `Math.sin`, `log` or `pow`: Bun's sampler loses it, and its caller gets the time. Cost, the whole SDK on against off: up to about 2 µs of CPU per request (2% of a request that takes 100 µs), and 14 MB (Bun 1.5.0) to 21 MB (1.3.14) of memory, more in an app with many database calls. Async arrow functions, route handlers and callbacks, which Bun gives no name, are named from the app's source. Not named under Bun: native time with no JavaScript on the stack, `bun:sqlite`, timers and raw sockets. Tested with Bun 1.3.14 to 1.5.0 on Linux arm64; `bun:jsc` is an internal Bun module, so a later Bun can break it. Details: [docs/sdk/node.md](sdk/node.md#bun).

## Support

Measured in this repository's lab ([compared with other tools](#compared-with-other-tools)):

| | Named by prioby | Per app only (count and time per port, no function) |
|---|---|---|
| Database wait | Java, .NET (blocking + async), Go, Python (+ asyncio), Rust (blocking + async), Ruby | Node, Bun |
| Network wait | .NET, Python, Rust (blocking), Ruby; Go gRPC and `net/http` client calls (kernel 6.6+, not yet re-judged) | Java (the stock agent's off-CPU data, sampled, in the app page's Off-CPU section), Go's other TCP, Node, Bun, real async Rust |
| Disk (fsync) | Java, .NET, Go, Python, Node, Rust, Ruby; exact call counts in all 8 | Bun (counts only; the Node SDK names its `fsync` calls, kind `fs`, not yet judged) |

- Kernel: Linux ≥ 5.10 with BTF; measured on 7.0 arm64; the probes load in CI on Ubuntu 22.04 and 24.04 kernels, x86_64 and arm64 ([where](support.md#where-it-is-tested)). `prioby -check` reports what a host supports ([support](support.md)).
- Docker tested. Kubernetes: manifests in `deploy/kubernetes/` (tested in kind) and a Helm chart, not yet run on a real node ([kubernetes](kubernetes.md)). Without Docker: a static binary and a systemd unit ([systemd](systemd.md)).
- Parca server v0.30.1 and parca-agent v0.52.1 tested. The agent is **required**: it provides CPU profiles and the debuginfo that names native (Rust, C) frames.
- Privileges: seven capabilities (all others dropped), host PID and cgroup namespaces, no `--privileged` ([SECURITY.md](../SECURITY.md)).
- Not covered by the collector: async calls in Node and Bun (the function returned before the wait), Bun function names (the `bun` binary has no unwind tables), memory. The opt-in SDKs below cover async calls and memory, and under Bun also CPU per JavaScript function. Per language: [support](support.md). Not covered at all, with what to use instead (Ruby CPU, gRPC/HTTPS servers, Unix-socket databases, Go heap on the page, exceptions): [support](support.md#not-covered).

## Opt-in SDKs

For what the kernel cannot see (async calls, memory inside a runtime), an app can load a Prioby SDK with one line: Node and Bun, Python, Ruby, Java, .NET. Off unless `PRIOBY_SDK_ENABLED=1`; sends to the same Parca server. The Node and Bun SDK is on npm (`npm install prioby`); install the others from this repository: [docs/sdk/](sdk/README.md). Measured results: [compared with other tools](#compared-with-other-tools); cost per language: [docs/sdk](sdk/README.md#cost-measured-in-the-lab).

## Ours and reused

- **Ours:** the eBPF probes (`collector/bpf/`), the collector (`collector/`), the profile types, the lab and its judge (`lab/`).
- **Reused, run unmodified, not shipped:** the Parca server and `parca-agent`.
- **Reused, linked into the binary:** Parca's fork of the OpenTelemetry eBPF profiler, vendored in [`third_party/`](../third_party/opentelemetry-ebpf-profiler) with our patches as separate commits (one so far: the Ruby 3.3 arm64 offset). It keeps its own licenses.

Pyroscope appears in the 8 lab apps and in the frozen results as a comparison baseline; the collector does not use Pyroscope. Parca, Pyroscope and Coroot are the names of their owners' projects.

## Repository

| Path | What |
|---|---|
| `collector/` | The `prioby` collector (Go) and its eBPF probes (`bpf/`) |
| `ui/` | The Prioby page (one Node file and one HTML page, no packages) |
| `tools/compare/` | `compare.mjs`: two builds per function, in a terminal or as a CI gate |
| `sdk/` | Opt-in SDKs: `node/` (also Bun), `python/`, `ruby/`, `java/`, `dotnet/` |
| `deploy/` | Install: `compose.yml` (agent, collector, page, optional Parca server), `kubernetes/`, `demo/` (a shop with known slow functions) |
| `docs/` | Guides ([index](README.md)), SDK pages and spec (`sdk/`), architecture page; `project/`: plan, implementation log, evidence (NOTES), release readiness |
| `tests/e2e/` | The end-to-end test on one Docker host ([scenarios](../tests/e2e/README.md)) |
| `lab/` | The accuracy lab: Parca server + agent (`parca/`), the collector next to it (`compose.yml`), 8 test apps, load, judge and results (`tool-matrix/`), results page |
| `scripts/` | `check.sh` (what CI runs), `check-links.mjs`, `fetch-upstream.sh` (reference checkouts at the pins), `third-party.sh` (regenerates `licenses/`) |
| `third_party/opentelemetry-ebpf-profiler/` | Vendored profiler library with our patches |
| `licenses/` | Licenses of the Go modules in the collector image |

## License

Apache-2.0 ([LICENSE](../LICENSE)), except the eBPF C in `collector/bpf/`, which is GPL-2.0 ([collector/bpf/LICENSE](../collector/bpf/LICENSE); the kernel requires a GPL-compatible license). The vendored profiler keeps its licenses. Licenses of the modules linked into the binary: [licenses/](../licenses/README.md). GPL source: [GPL-SOURCE.md](../GPL-SOURCE.md). The SDKs are Apache-2.0; the .NET SDK uses two MIT libraries from Microsoft, fetched at build time and not committed.
