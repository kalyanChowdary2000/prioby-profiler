# Prioby

**Prioby names the function behind database, network and disk waits that stock Parca leaves unnamed.** It is an eBPF collector that runs alongside an unmodified [Parca](https://www.parca.dev/) server and the stock `parca-agent`. No Parca patch, no app code change.

> Status: pre-release. v0.1.0 is not tagged and the image is not published yet ([CHANGELOG](CHANGELOG.md), [what is still open](docs/project/release-readiness.md)). **How to use it** (Docker, Kubernetes, SDKs, CI): [docs/how-to-use.md](docs/how-to-use.md). All documentation: [docs/](docs/README.md). Evidence: [docs/project/NOTES.md](docs/project/NOTES.md).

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

**The Prioby page** (http://localhost:7171 with the Compose file) shows each app's slow functions with calls and time per call, compares two builds with a pass/fail gate, lists the SDK data, and shows each host's collector status; click a function for its call paths, callers and history, or explore any profile as a flame graph ([guide](docs/ui.md)). `tools/compare/compare.mjs` compares two builds of one app per function: CPU, share of the app's CPU, waits per call, CPU per call, and SDK data; with `--fail-over` it is a CI/CD gate ([compare guide](docs/compare.md)).

## Quick start

On a Linux server with Docker, from a copy of this repository:

```sh
# try it on one machine (also starts a Parca server to store the data; the Prioby page: http://localhost:7171)
docker compose -f deploy/compose.yml --profile parca up -d

# or send to your own Parca server
PARCA=10.0.0.5:7070 docker compose -f deploy/compose.yml up -d
```

This runs the stock Parca agent, the Prioby collector and the Prioby page, already set up. A demo app with known slow functions and a walk-through: [quick start](docs/quickstart.md). Settings and the install without Compose: [install](docs/install.md); Kubernetes: [kubernetes](docs/kubernetes.md); with a Parca you already run: [existing Parca](docs/existing-parca.md). Something wrong: `prioby -check` and [troubleshooting](docs/troubleshooting.md).

## Compared with other tools

We built the same small shop app in 8 languages and planted 5 problems in it, each in one function with a known name. A load generator ran each app for 45 seconds. Then a judge script asked each tool's store which function held the time, and compared the answer with the app's own clock (`/stats`). "The app is slow" does not count: the tool must name the function.

**How many of the 40 problems (8 languages × 5) each tool tied to the right function:**

| Tool | 🧠 CPU<br>`scoreOrders` | 📦 Memory<br>`renderCatalogRows` | 💾 Disk write<br>`saveReceiptSync` | ⏳ Database<br>`listProducts` | 🌐 Network call<br>`getShippingQuote` | Found |
|---|---|---|---|---|---|---|
| **Prioby** (its install: collector + stock Parca agent, SDK where needed) | 6 | 7 | 7 | 8 | 7 (+1 ~) | **35 of 40** |
| Pyroscope (inside the app) | 7 | 6 | 4 | 1 (+2 ~) | 2 (+2 ~) | 20 of 40 |
| Parca, stock (server + agent) | 6 | 2 | 6 | 2 (+2 ~) | 2 (+2 ~) | 18 of 40 |
| Coroot | 3 (+2 ~) | 2 | 3 (+1 ~) | 0 (+7 ~) | 0 (+8 ~) | 8 of 40 |
| OBI 1.0.1 (traces) | — | — | — | 5 (+2 ~) | 5 (+1 ~) | the endpoint, not the function (see below) |

✓ **found**: the tool names the function (for a wait, with 10% or more of the real wait time in it). **~ partly**: only the app, not the function; or only one variant of the code (blocking but not async); or only a small share. Counts are ✓; partly found are in brackets.

**Prioby versus stock Parca, the same run.** The share of each app's real wait time that the tool put in the right function. "App only" means the waits were timed and counted for the app and its destination port, but not tied to a function.

| Language | ⏳ Database: Prioby / stock Parca | 🌐 Network: Prioby / stock Parca | 💾 Disk: Prioby / stock Parca |
|---|---|---|---|
| Go | **100%** / not found | app only / not found | **95%** / 44% |
| Java | **99%** / 92% | 2% / 86%; Java SDK **100%** | **92%** / 83% |
| .NET, async | **99%** / not found | **99%** / not found | **93%** / 77% |
| .NET, blocking | **99%** / 86% | **100%** / 86% | |
| Python | **90%** / 55% | **97%** / 54% | **51%** / 48% |
| Python, asyncio | **78%** / app only | **94%** / not found | |
| Node.js | app only / not found; Node SDK **100%** | app only / not found; Node SDK **100%** | **92%** / 79% |
| Rust, blocking | **99%** / 90% | **99%** / 84% | **94%** / 88% |
| Rust, async | **100%** / 81% | app only / 85% | |
| Ruby | **80%** / not found | **95%** / not found | **29%** / not found |
| Bun | app only / not found; SDK **100%** | app only / not found; SDK **100%** | counted, not named / not found |

Prioby also counts every `fsync` exactly (for example 2,153 in the Go function, 2,155 made by the app), where sampling tools estimate. With an SDK, memory per function: Node.js 95%, Ruby 98%, Python 71% of live memory; .NET 96% and Java 45% of allocated memory. Cost of each SDK: [docs/sdk](docs/sdk/README.md#cost-measured-in-the-lab).

<details>
<summary><b>Per language, every tool</b></summary>

| Language | Tool | 🧠 CPU | 📦 Memory | 💾 Disk | ⏳ Database | 🌐 Network |
|---|---|---|---|---|---|---|
| **Java** | **Prioby** | ✓ <sub>agent</sub> | ✓ <sub>SDK</sub> | ✓ <sub>collector</sub> | ✓ <sub>collector</sub> | ✓ <sub>SDK</sub> |
| | Pyroscope | ✓ | ✓ | ✓ | ✓ | ✓ |
| | Parca | ✓ | ✕ | ✓ | ✓ | ✓ |
| | Coroot | ✓ | ✓ | ✕ | ✕ | ~ |
| | OBI | — | — | — | ✓ | ✓ |
| **.NET** | **Prioby** | ✓ <sub>agent</sub> | ✓ <sub>SDK</sub> | ✓ <sub>collector</sub> | ✓ <sub>collector</sub> | ✓ <sub>collector</sub> |
| | Pyroscope | ✓ | ✓ | ✓ | ~ | ~ |
| | Parca | ✓ | ✕ | ✓ | ~ | ~ |
| | Coroot | ✓ | ✕ | ✓ | ~ | ~ |
| | OBI | — | — | — | ~ | ~ |
| **Go** | **Prioby** | ✓ <sub>agent</sub> | ✓ <sub>agent</sub> | ✓ <sub>collector</sub> | ✓ <sub>collector</sub> | ~ |
| | Pyroscope | ✓ | ✓ | ✕ | ✕ | ✓ |
| | Parca | ✓ | ✓ | ✓ | ✕ | ✕ |
| | Coroot | ✓ | ✓ | ✓ | ~ | ~ |
| | OBI | — | — | — | ✓ | ✓ |
| **Python** | **Prioby** | ✓ <sub>agent</sub> | ✓ <sub>SDK</sub> | ✓ <sub>collector</sub> | ✓ <sub>collector</sub> | ✓ <sub>collector</sub> |
| | Pyroscope | ✓ | ✓ | ✓ | ~ | ~ |
| | Parca | ✓ | ✕ | ✓ | ~ | ~ |
| | Coroot | ✕ | ✕ | ✕ | ~ | ~ |
| | OBI | — | — | — | ✓ | ✓ |
| **Node.js** | **Prioby** | ✓ <sub>agent</sub> | ✓ <sub>SDK</sub> | ✓ <sub>collector</sub> | ✓ <sub>SDK</sub> | ✓ <sub>SDK</sub> |
| | Pyroscope | ✓ | ✓ | ✓ | ✕ | ✕ |
| | Parca | ✓ | ✕ | ✓ | ✕ | ✕ |
| | Coroot | ~ | ✕ | ✓ | ~ | ~ |
| | OBI | — | — | — | ✓ | ✓ |
| **Rust** | **Prioby** | ✓ <sub>agent</sub> | ✓ <sub>agent</sub> | ✓ <sub>collector</sub> | ✓ <sub>collector</sub> | ✓ <sub>agent</sub> |
| | Pyroscope | ✓ | ✓ | ✕ | ✕ | ✕ |
| | Parca | ✓ | ✓ | ✓ | ✓ | ✓ |
| | Coroot | ~ | ✕ | ~ | ~ | ~ |
| | OBI | — | — | — | ✕ | ✕ |
| **Ruby** | **Prioby** | ✕ | ✓ <sub>SDK</sub> | ✓ <sub>collector</sub> | ✓ <sub>collector</sub> | ✓ <sub>collector</sub> |
| | Pyroscope | ✓ | ✕ | ✕ | ✕ | ✕ |
| | Parca | ✕ | ✕ | ✕ | ✕ | ✕ |
| | Coroot | ✕ | ✕ | ✕ | ~ | ~ |
| | OBI | — | — | — | ✓ | ✓ |
| **Bun** | **Prioby** | ✕ | ✕ | ✕ | ✓ <sub>SDK</sub> | ✓ <sub>SDK</sub> |
| | Pyroscope | ✕ | ✕ | ✕ | ✕ | ✕ |
| | Parca | ✕ | ✕ | ✕ | ✕ | ✕ |
| | Coroot | ✕ | ✕ | ✕ | ~ | ~ |
| | OBI | — | — | — | ~ | ✕ |

The source of each Prioby result: <sub>collector</sub> the Prioby collector's probes; <sub>SDK</sub> the opt-in SDK in the app; <sub>agent</sub> the stock Parca agent that every Prioby install runs (CPU, the memory profiles Go and Rust apps serve themselves, and in Rust the off-CPU wait of the thread that makes the async network call).

</details>

**How the tools were run.** Pyroscope 2.5 runs inside the app (a library per language, added to the app). Parca (server v0.30, agent v0.52, recording every off-CPU event), Coroot (its node agent, latest version on 2026-12-14) and Prioby watch from the kernel and need no change to the app. OBI 1.0.1 records traces: it links each database query and HTTP call to the request (URL) that caused it, not to a function; in this app each URL calls one problem function, so OBI is ✓ when it linked 80% or more of the calls. The Pyroscope, Parca and Coroot results are from runs on 2026-12-14; the Prioby collector and SDK results from later runs with the same apps and judge, next to stock Parca. All on Docker on an Apple Silicon Mac (Linux arm64). Results files: [lab/tool-matrix/results/](lab/tool-matrix/results/); the judges: `lab/tool-matrix/fw-judge.mjs`, `lab/tool-matrix/obi-judge.mjs`; details and every number: [docs/project/NOTES.md](docs/project/NOTES.md). Pyroscope, Parca, Coroot and OBI are the names of their owners' projects.

What the comparison found besides the scores: the tools disturb each other (with Pyroscope in a Java app, Coroot does not start its Java profiler); async code is hard for every sampling tool, because an async wait has no waiting thread to sample; Coroot shows each query and call of the app with counts and times, but no function, and its .NET and Java database times were about 0.2 ms where the real time was 30 ms; Pyroscope's Python library used about 20% of the app's CPU, and its Node library stops Bun.

## Support

Measured in this repository's lab ([compared with other tools](#compared-with-other-tools)):

| | Named by prioby | Per app only (count and time per port, no function) |
|---|---|---|
| Database wait | Java, .NET (blocking + async), Go, Python (+ asyncio), Rust (blocking + async), Ruby | Node, Bun |
| Network wait | .NET, Python, Rust (blocking), Ruby | Java and Go (Java is named by the stock agent's off-CPU data), Node, Bun, real async Rust |
| Disk (fsync) | Java, .NET, Go, Python, Node, Rust, Ruby; exact call counts in all 8 | Bun (counts only) |

- Kernel: Linux ≥ 5.10 with BTF; tested on 7.0. Architecture: arm64 tested; x86_64 builds, not yet run. `prioby -check` reports what a host supports ([support](docs/support.md)).
- Docker tested. Kubernetes: manifests in `deploy/kubernetes/`, not yet run on a real node ([kubernetes](docs/kubernetes.md)).
- Parca server v0.30.1 and parca-agent v0.52.1 tested. The agent is **required**: it provides CPU profiles and the debuginfo that names native (Rust, C) frames.
- Privileges: six capabilities, host PID and cgroup namespaces, no `--privileged` ([SECURITY.md](SECURITY.md)).
- Not covered by the collector: async calls in Node and Bun (the function returned before the wait), Bun function names (the `bun` binary has no unwind tables), memory. The opt-in SDKs below cover async calls and memory. Per language: [support](docs/support.md).

## Opt-in SDKs

For what the kernel cannot see (async calls, memory inside a runtime), an app can load a Prioby SDK with one line: Node and Bun, Python, Ruby, Java, .NET. Off unless `PRIOBY_SDK_ENABLED=1`; sends to the same Parca server. Not published yet; install from this repository: [docs/sdk/](docs/sdk/README.md). Measured results: [compared with other tools](#compared-with-other-tools); cost per language: [docs/sdk](docs/sdk/README.md#cost-measured-in-the-lab).

## Ours and reused

- **Ours:** the eBPF probes (`collector/bpf/`), the collector (`collector/`), the profile types, the lab and its judge (`lab/`).
- **Reused, run unmodified, not shipped:** the Parca server and `parca-agent`.
- **Reused, linked into the binary:** Parca's fork of the OpenTelemetry eBPF profiler, vendored in [`third_party/`](third_party/opentelemetry-ebpf-profiler/) with our patches as separate commits (one so far: the Ruby 3.3 arm64 offset). It keeps its own licenses.

Pyroscope appears in the 8 lab apps and in the frozen results as a comparison baseline; the collector does not use Pyroscope. Parca, Pyroscope and Coroot are the names of their owners' projects.

## Repository

| Path | What |
|---|---|
| `collector/` | The `prioby` collector (Go) and its eBPF probes (`bpf/`) |
| `ui/` | The Prioby page (one Node file and one HTML page, no packages) |
| `tools/compare/` | `compare.mjs`: two builds per function, in a terminal or as a CI gate |
| `sdk/` | Opt-in SDKs: `node/` (also Bun), `python/`, `ruby/`, `java/`, `dotnet/` |
| `deploy/` | Install: `compose.yml` (agent, collector, page, optional Parca server), `kubernetes/`, `demo/` (a shop with known slow functions) |
| `docs/` | Guides ([index](docs/README.md)), SDK pages and spec (`sdk/`), architecture page; `project/`: plan, implementation log, evidence (NOTES), release readiness |
| `tests/e2e/` | The end-to-end test on one Docker host ([scenarios](tests/e2e/README.md)) |
| `lab/` | The accuracy lab: Parca server + agent (`parca/`), the collector next to it (`compose.yml`), 8 test apps, load, judge and results (`tool-matrix/`), results page |
| `scripts/` | `check.sh` (what CI runs), `check-links.mjs`, `fetch-upstream.sh` (reference checkouts at the pins), `third-party.sh` (regenerates `licenses/`) |
| `third_party/opentelemetry-ebpf-profiler/` | Vendored profiler library with our patches |
| `licenses/` | Licenses of the Go modules in the collector image |

## License

Apache-2.0 ([LICENSE](LICENSE)), except the eBPF C in `collector/bpf/`, which is GPL-2.0 ([collector/bpf/LICENSE](collector/bpf/LICENSE); the kernel requires a GPL-compatible license). The vendored profiler keeps its licenses. Licenses of the modules linked into the binary: [licenses/](licenses/README.md). GPL source: [GPL-SOURCE.md](GPL-SOURCE.md). The SDKs are Apache-2.0; the .NET SDK uses two MIT libraries from Microsoft, fetched at build time and not committed.
