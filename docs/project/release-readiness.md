# Release readiness: what stands between Prioby and its users

> **History.** This page is a record and is not kept up to date: it describes older versions, with a Parca agent beside the collector. What is open today is in [gaps.md](gaps.md); how Prioby works today is in the [docs](../README.md).

Written 2026-12-17. Goal: give Prioby to users as a **plug-and-play tool** that finds the I/O blockers in their code by function name (database, network, disk), compares functions before and after a deploy, and covers what the kernel cannot see through one-line SDKs. Easy guides are part of the goal.

How this list was made: seven reviewers read the repository (collector and install, SDKs, user journey and guides, open plan items, engineering and release, the lab's measured comparison) and public vendor pages (competitors). A separate reviewer per area then tried to refute each finding against the files and pages it cites. Of 170 findings, 134 were confirmed, 36 were corrected (the corrected wording is used here) and none were refuted. A final reviewer looked for whole topics nobody covered. Duplicates are merged below. Each item names the file that shows the current state.

**Severity:** 🔴 blocker = cannot hand it to users without it · 🟠 important = users will hit it soon · 🟢 nice = polish.

---

## 1. Where Prioby is today

**It works, and it is measured** (lab, 8 apps in 8 languages, scored against each app's own timings; [compared with other tools](../overview.md#compared-with-other-tools), [NOTES](NOTES.md)):

| What a user gets | Measured |
|---|---|
| The function behind **database** waits, no code change | Java, .NET (blocking + async), Go, Python (+ asyncio), Rust (blocking + async), Ruby. Go `listProducts` 113.4 s of 113.8 s real |
| The function behind **network** waits, no code change | .NET, Python, Rust (blocking), Ruby |
| The function behind **disk (fsync)** waits, exact counts | 7 languages named, counts exact in all 8 (Go 2,184 of 2,185) |
| **Async** waits and **memory** by function (opt-in SDK, one line) | Node/Bun DB and HTTP 100%; Python 94%; Ruby 100%; Java HTTP 100%; memory: Node 95%, Ruby 98%, .NET 96%, Python 71%, Java 45% (allocations) |
| **Call counts** of native functions (`-calls`) | Go: equal to the app's own counts; probe cost within noise |
| **Before vs after a deploy** per function (`compare.mjs`) | `scoreOrders` 6.5 → 13.7 ms CPU per call for 2× work (app's own: 2.14×) |
| **One-command install** (`deploy/compose.yml`) | Tested in both modes (own Parca server, try-it) |
| Cost | Collector 3.9–8.6% of one core, ~220 MiB; app request rate within noise. SDKs within noise except Python (−19%) |

**But nobody outside can use it yet:** nothing is released, the image is not published, it has run on one machine type only (arm64, kernel 7.0, Docker Desktop), there is no Kubernetes install, and the SDKs are not on any package registry.

---

## 2. Blockers (must be done before giving it to users)

| # | Blocker | Why it matters to a user | Where it shows |
|---|---|---|---|
| B1 | **Publish the collector image** (multi-arch, ghcr.io), tag v0.1.0, GitHub release; compose file uses the image, no clone or build | Today a user needs git, the whole repo and a several-minute Go/clang/eBPF build on their production host | `deploy/compose.yml:43-44`, `CHANGELOG.md`, no git tags |
| B2 | **Test on x86_64 and on mainstream kernels** (5.15, 6.1, 6.8; a real node, not a VM) | Most servers are x86_64; nobody knows if the probes even load there | `README.md` Support, `IMPLEMENTATION.md` Step 6, `plan.md` P9 |
| B3 | **Kubernetes install** (DaemonSet or Helm chart) with Kubernetes labels (pod, namespace, container, version) | Most production users run Kubernetes. The current labels come from Docker only, so compare would not work there | `deploy/` has compose files only; `deploy/parca-agent.yaml` uses `__meta_docker_*` |
| B4 | **CI**: build, unit tests, SDK self-checks and a small judge run on every commit; release job that builds and pushes the image | Nothing checks a commit today; a broken probe would ship unnoticed | no `.github/` |
| B5 | **Publish the SDKs** to npm, PyPI, RubyGems, Maven Central, NuGet (names, versions, accounts) | Users must copy files from the repo; Java and .NET users must build with Docker first | `sdk/*` package files at 0.0.0, `docs/sdk/` |
| B6 | **SDKs must never stop the app** | Node: an error during upload becomes an unhandled rejection that ends the process. Python: an unexpected aiohttp/asyncpg version stops the app at start. Ruby and Java: an error at load stops the app. (.NET already guards this and is the model) | `sdk/node/index.cjs:72,99-110`, `sdk/python/prioby/__init__.py:76,82`, `sdk/ruby/lib/prioby.rb:143-147`, `sdk/java/src/prioby/Agent.java:44-53` |
| B7 | **License files inside the image** (Apache-2.0, third-party licenses and NOTICE files, GPL-2.0 source pointer) and OCI labels | Distributing the image without them breaks the licenses we must honour | `collector/Dockerfile:19-21` copies only the binary |
| B8 | **"Is my system supported?" check**: a support page plus a preflight (`prioby -check`) that says kernel too old, no BTF, `-calls` needs 6.6 | On an unsupported host the user sees a container restarting forever with a low-level eBPF error | `SECURITY.md:19` (no version check), `collector/main.go:145-148` |
| B9 | **Guide: find your slow function in the Parca web page** (which profile type, which label, what the numbers mean) | Users install it and then do not know where to look | no such page |
| B10 | **Filter wait profiles by app name and version in Parca** (collector adds `container` and `version` labels like the agent does) | Today a user must look up a container ID by hand; before/after by version is impossible in the UI | `collector/profile.go:165-171` |
| B11 | **Package the compare command** (in the image or as `npx`/binary; compare by version, not hand-typed times) | Today it needs a repo checkout, Node, `npm ci` in `lab/`, ISO time windows and a 10 s gap rule | `tools/compare/compare.mjs`, `docs/install.md` |
| B12 | **SDK activation recipes** for real launches: `NODE_OPTIONS`, `JAVA_TOOL_OPTIONS`, `RUBYOPT`, gunicorn/uvicorn/celery, Puma/Sidekiq, Spring Boot, ASP.NET Core, Dockerfile and Kubernetes examples | The docs only cover `node app.js`-style launches; `python -m prioby` cannot wrap uvicorn or gunicorn | `docs/sdk/*.md`, `sdk/python/prioby/__main__.py:16-17` |
| B13 | **Troubleshooting page** (nothing appears, frames unnamed, SDK not sending, kernel errors), with commands that work under Compose | First problem = support ticket or lost user | no such page |
| B14 | **Owner decisions** that gate the release (section 8): name check (B5), SDK package names, defaults, what the public comparison says | Release cannot be tagged without them | `IMPLEMENTATION.md` §2 |

---

## 3. Install and operations

| Item | Severity | Detail |
|---|---|---|
| Send to an authenticated or TLS Parca | 🟠 | No token/header option in the collector, compare script or SDKs. `https://` URLs probably work in the SDKs; the collector image has no CA certificates (`collector/Dockerfile`), so public TLS likely fails. Users must keep Parca on a private network today (`SECURITY.md:25`) |
| Host/node label on collector and SDK profiles | 🟠 | Collector series carry no `node`; on a fleet two hosts cannot be told apart (`collector/profile.go:165-171`). Compose also defaults every host to `node=docker-host` |
| Upgrade and compatibility | 🟠 | No upgrade procedure, one Parca/agent version pair tested (v0.30.1 / v0.52.1) |
| Storage, retention, sizing for production Parca | 🟠 | No guidance; in the lab, a Parca server with 4 GiB of active memory dropped older data when 14 apps ran at once |
| Adding Prioby to an existing Parca + agent setup | 🟠 | Manual: copy the relabel rules, do not start a second agent. Needs its own short page |
| What native apps need for names | 🟠 | Rust/C/C++: symbols or debuginfo the agent can upload; air-gapped hosts. (Go is named from its own tables, even stripped) |
| Agent gets all of `/run` (Docker socket = root) | 🟠 | `deploy/compose.yml:39`; SECURITY.md describes only the collector. Narrow the mount, document the agent, note containerd/Podman hosts |
| Platforms where it cannot run | 🟠 | Fargate, GKE Autopilot, Cloud Run; managed node OSes (COS, Bottlerocket, Talos, Flatcar) untested |
| Docker Desktop and WSL2 | 🟠 | Docker Desktop on a Mac is the only tested platform but is not documented as a way to try it; WSL2 untested |
| Overhead on real servers, resource limits | 🟠 | Measured on 4 apps (Go, Node.js, Python, Java) in one VM, 2026-12-20 ([numbers](../numbers.md#overhead)); not on real servers; compose sets no CPU/memory limits |
| Data lost when Parca is down | 🟠 | Each 10 s window is dropped on a failed write, no retry or counter; a stopped tracer exits 0, so `on-failure` restarts miss it (`collector/main.go:179-186,203-205`) |
| Operator metrics | 🟠 | No `/metrics` or health endpoint; drops (ring buffer full, map evictions) only appear folded into log lines |
| Flag validation | 🟠 | Unknown `-calls` names, a bad `-server` or odd `-flush` are accepted silently |
| Try-it server exposed and not kept | 🟠 | Port 7070 published on all interfaces with an open write endpoint; data lost on `down`. Bind to 127.0.0.1, add a volume or a "demo only" note |
| Install without Docker (systemd, static binary) | 🟢 | None |
| Healthcheck meaning | 🟢 | "healthy" proves Parca writes work, not that waits are being named |
| Agent runs `privileged: true` | 🟢 | As Parca documents it; its minimum capability set is untested |
| Upload volume per host; coexistence with other eBPF agents | 🟢 | Not measured |
| Hardened hosts (AppArmor/SELinux, rootless Docker) | 🟢 | Untested |

## 4. What the collector does not see yet

| Gap | Severity | Detail |
|---|---|---|
| Network waits per function in **Java, Go, Node, Bun, real async Rust** | 🟠 | App-level totals only. Java is named by the stock agent's off-CPU data (Parca 83%); Go HTTP has no layer at all (D23). Mostly a documentation and decision item now |
| Other I/O kinds | 🟠 | Unix-socket databases (Postgres/MySQL/Redis on a socket path), UDP/DNS, TCP connect time, inbound request time, locks. Disk read/write beyond fsync (Coroot shows bytes and time per stack) |
| Multiplexed connections | 🟠 | Cleartext HTTP/2 is no longer timed as rounds; Go gRPC unary calls are timed per call (kernel 6.6+), Python and Node by the SDK (Online Boutique, NOTES). StackExchange.Redis's writer thread is followed to the caller. Open: gRPC streams, gRPC over TLS, Go PIE executables, pipelined Redis (3,947 rounds for 4,090 commands), writer threads of other libraries |
| Real frameworks | 🟠 | The lab apps are bare servers. Spring, Django/FastAPI, Rails, Express, ORMs and pools are untested; deep framework stacks may crowd the top-N lists |
| Async file APIs on worker threads | 🟠 | Only synchronous fsync was tested |
| Runtime versions | 🟠 | One version per runtime, all glibc Debian images; on Alpine/musl only Python, Node.js and Redis were tried by hand; no older LTS. Ruby names verified on Ruby 3.3 arm64 only |
| `-calls` for Rust | 🟠 | Release builds inline small functions (lab `score_orders` has no symbol). JIT languages have no call counts at all |
| Own traffic | 🟢 | SDK uploads to Parca show as app network waits (port 7070) |
| PHP, Perl, Erlang/Elixir, LuaJIT | 🟢 | Unwinders are on but never tested or mentioned |

## 5. SDKs

| Item | Severity | Detail |
|---|---|---|
| Publish + version (B5) and safety (B6) | 🔴 | See blockers |
| Library coverage | 🟠 | Node/Bun: `pg` and `fetch` only (no mysql2, ioredis, mongodb, axios, undici, Prisma). Python: `asyncpg`, `aiohttp` only (no psycopg, SQLAlchemy, httpx, redis). Ruby: `pg`, `Net::HTTP` only (no mysql2, redis, Faraday). Java: `HttpClient.send` only (no JDBC async, CompletableFuture, reactive, virtual threads). .NET: memory only (async is the collector's) |
| Pre-fork servers | 🟠 | gunicorn, uWSGI, Celery, Puma cluster, Unicorn: the upload thread does not survive fork, so data is collected and never sent (from the code; untested) |
| Python cost | 🟠 | −19% to −25% requests with memory on, no per-feature switch, latency never measured. Decide the default (section 8) |
| No startup line | 🟠 | An SDK prints nothing when it starts; users cannot confirm it is on or which libraries it hooked |
| Service name, auth, custom CA | 🟠 | No service-name label, token or custom CA setting |
| compare ignores SDK data | 🟠 | `prioby_async` and `prioby_memory` are not in `compare.mjs`, so Node/Bun waits and all SDK memory cannot be compared before/after |
| Go and Rust SDKs | 🟠 | None. Go HTTP waits and async Rust network have no layer |
| Call counts in SDKs | 🟠 | Not built for any language; decide (section 8) |
| Tests per library version | 🟠 | Self-checks test encoding only, not that hooks attach; tested library versions not documented |
| LICENSE/NOTICE in packages | 🟠 | Missing; .NET bundles two MIT libraries without their notices |
| Memory means different things per language | 🟢 | Live vs allocated; Node needs inlining off on hot paths; Java 45%. Needs one table and a UI walkthrough |
| Bun memory | 🟢 | Not possible (no heap profiler the SDK can use) |
| Upload robustness | 🟢 | Node upload has no timeout; no SDK retries |

## 6. Before/after compare

| Item | Severity | Detail |
|---|---|---|
| Packaged command (B11) | 🔴 | See blockers |
| Compare by version or deploy, not by typed time windows | 🟠 | Today: ISO windows plus a 10 s quiet gap |
| Exact names, hidden flags, expert headings | 🟠 | Needs exact function names; `--parca` is not in the usage line; headings say "Metric A, C, B2" |
| One container name only | 🟠 | No replicas, no canary vs stable; breaks when a deploy renames the container |
| SDK data and off-CPU data | 🟠 | Not read (see section 5) |
| Regression gate for CI/CD | 🟠 | No threshold or exit code, no deploy hook, no alerting |
| In the UI | 🟠 | Parca, Pyroscope, Datadog and Elastic compare in their UI; Coroot compares each release automatically. Prioby's is a CLI only |

## 7. Guides to write

Every page below is missing today. Plain words, a screenshot per step, no internal plan codes ("P11", "L3", "Metric B2" appear in user docs today).

| Guide | What it covers |
|---|---|
| **Is my system supported?** | OS, arch, kernel, Docker / Kubernetes / bare processes, per-language table of what you get with and without the SDK, what needs kernel 6.6 |
| **Quick start in 5 minutes with a demo app** | Try-it mode plus a small sample app that has a slow query, so something shows up at once |
| **Find your slow function in Parca** | Pick the profile type, filter by app, read the flame graph, what `dport` means |
| **Understanding the numbers** | Exact timings vs sampled, sends vs calls, live vs allocated memory, why Parca's own off-CPU shows ~10% |
| **Glossary of profile types** | `prioby_net`, `prioby_fsync`, `prioby_calls`, `prioby_async`, `prioby_memory` (one prefix since D28) |
| **Compare two deploys** | Label your build, run compare, read the table, use it in CI |
| **Per-language pages** | What you get, what to add (SDK, pprof scrape for Go/Rust memory), framework and container recipes |
| **Kubernetes install** | Once B3 exists |
| **Add Prioby to an existing Parca** | Relabel rules, one agent only |
| **Troubleshooting** | Nothing appears, unnamed frames, SDK silent, kernel errors, Parca down |
| **Security and privacy** | What leaves the host: function names, source file paths and line numbers, process names, container IDs; no SQL text or payloads; the agent's Docker socket |
| **Upgrade and uninstall** | Versions, rollback, what stays in Parca |

Also: a docs site (GitHub shows the results and architecture pages as HTML source), screenshots or a short video, ready-made Parca views or a dashboard, and an up-to-date `docs/architecture.html` linked from the README.

## 8. Decisions for the owner

| Decision | Options / note |
|---|---|
| **Name and trademark check (B5)** | Not done; also whether to move the repo, image and module path from a personal account before release (moving later breaks users) |
| **SDK package names and registries** | Needed for B5 |
| **Default CPU sampling rate (P11)** | Proposed 19 Hz, 100 Hz opt-in |
| **Off-CPU threshold 0.1 (B6)** | Install uses 0.1; Parca's own wait values are then ~10% of the real time |
| **Python SDK memory default** | On (−19% to −25% requests) or opt-in |
| **Call counts for JIT languages** | Drop from v1.0, or design per runtime |
| **Rust `-calls` gate** | `#[inline(never)]` in the lab app, or accept Go as meeting it |
| **Go network and async Rust network (D23)** | Accept as documented gaps, or plan a layer (Go SDK) |
| **SDK spec review (B12)** | Still a draft |
| **Public comparison (B8)** | Publish the benchmark page or not, and how it presents Parca, Pyroscope and Coroot |
| **Backends beyond Parca** | Polar Signals Cloud (hosted Parca), Grafana/Pyroscope, OTLP |
| **Licensing story for users** | Apache-2.0 + GPL-2.0 eBPF split; counsel review still open |
| **Profile-type prefix** | Done: renamed `prioby_*` (plan D28) |
| **Housekeeping** | Turn on GitHub private vulnerability reporting (SECURITY.md points to it), archive `ebpf.git` with a pointer README, publish a roadmap |

## 9. Engineering, release and community

| Item | Severity |
|---|---|
| CI (B4), image publish (B1), licenses in image (B7) | 🔴 |
| Image signing, SBOM, provenance; base images pinned by digest | 🟠 |
| Versioning wired end to end (compose build reports `dev`, SDKs 0.0.0, no SDK version label) | 🟠 |
| Unit tests: writer, call-count deltas, compare and inventory scripts are untested; BPF programs only tested through the lab | 🟠 |
| Fixed map sizes, one unbounded upload per flush, per-window aggregates without a cap: document limits, test at scale | 🟠 |
| `GPL-SOURCE.md` omits `calls.bpf.c` and refers to tags that do not exist | 🟠 |
| CONTRIBUTING, code of conduct, issue and PR templates, repo description and topics | 🟠 |
| Support channel and a diagnostics command for bug reports | 🟠 |
| Small configuration surface: no process/container filter, no extra labels, no config file or env vars for the collector | 🟢 |
| Lab reproducibility: lab images and dependencies float, so results drift | 🟢 |
| Plan status tables contradict the step log (`plan.md` §13 vs `IMPLEMENTATION.md`) | 🟢 |
| Push commit `d3267a11` (one-command install) | 🟠 (one command) |

---

## 10. Why Prioby, compared with the others

**Short version for users:** Parca, Pyroscope and most profilers tell you which function **uses the CPU**. When your app is slow because it is **waiting** on a database, another service or the disk, they often cannot tell you **which function in your code** is waiting, or they only estimate it from samples. Prioby **times every wait exactly and names the function that caused it**, with no code change, and adds to the Parca you already run instead of replacing it.

### Measured in our lab

Same apps, same planted problems, scored against each app's own timings. Prioby and stock Parca were measured **in the same run** (`lab/tool-matrix/results/fw-2026-12-16T11-08-52-829Z.json`). Pyroscope, Coroot and raw eBPF were measured **once, on 2026-12-14**, and are not rerun ([README](../overview.md#compared-with-other-tools)); OBI on 2026-12-14 too.

| Problem | Prioby (no code change) | Stock Parca (agent off-CPU at 1) | Pyroscope (SDK in each app) | Coroot | OBI (traces) |
|---|---|---|---|---|---|
| Go DB wait | ✓ 100% | ✕ 0% | ✕ not found | app level, no function | endpoint 99%, no function |
| .NET async DB / HTTP | ✓ 93% / 92% | ✕ 0% / 0% | ✕ 0% | app level; DB time wrong (0.2 ms vs 30 ms) | about half linked; DB time wrong |
| Python asyncio DB / HTTP | ✓ 80% / 94% | ✕ 1% / 0% | ✕ not found | app level | endpoint 87–96% |
| Ruby DB / HTTP / disk | ✓ 79% / 95% / 28% | ✕ 0% (unpatched) | CPU only | app level | endpoint 81–99% |
| Go disk (fsync) | ✓ 95%, exact counts | 44% (sampled) | ✕ not found | found, up to 9× the real time | — |
| Node / Bun DB and HTTP | with SDK ✓ 100%; without: app level | ✕ 0% | ✕ not found; crashes Bun | app level | ✓ endpoint 99% (Node) |
| **Java HTTP** | ✕ 2% / app level (Java SDK: ✓ 100%) | **✓ 83%** | ✓ 94% (wall mode) | app level | ✓ endpoint 99% |
| **Go HTTP** | ✕ app level | ✕ 0% | ✓ (block profile) | app level | ✓ endpoint 100% |
| CPU, memory | from the stock agent; memory through SDKs | CPU 6/8; memory Go, Rust | memory 6/8 | Java, Go memory | — |

Frozen 40-box scores (2026-12-14): Pyroscope 20 found, stock Parca 18, raw eBPF 19, Coroot 8 found + 18 partly. Prioby covers waits, not all 40 boxes, so it has no comparable single score; compare per box.

### The field, from public pages (fetched 2026-12-17)

| Tool | What it is | I/O waits named by function? | Deploy | License / price |
|---|---|---|---|---|
| **Parca / Polar Signals Cloud** | eBPF CPU profiler + server; off-CPU since July 2025 (off by default) | Sampled off-CPU stacks; no DB/network/disk split | Agent per node, kernel 4.18+ | Apache-2.0; Cloud Pro $50 per 100M samples/month |
| **Grafana Pyroscope** (+ Alloy eBPF) | Profiling database and UI | Wall/block/lock only through SDKs in each app; eBPF path is CPU only | SDK per app, or Alloy (CPU) | AGPL-3.0 |
| **Grafana Beyla / OBI** | eBPF auto-instrumentation: traces and RED metrics | Links each call to the **endpoint**, not the function; captures SQL text | Privileged container | Apache-2.0 |
| **Coroot** | eBPF observability platform with UI, service map, AI root cause | Disk I/O per stack; DB/network per app, no function | Node agent; Java/Node need flags | Apache-2.0; Standard $1/core/month |
| **Datadog Continuous Profiler** | Commercial profiler in Datadog's language SDKs | **Java file and socket I/O per method**; wall time in several languages; Go block/mutex only, Rust CPU only | SDK per app + Datadog Agent | Proprietary; from $19/host standalone |
| **Elastic Universal Profiling / OTel eBPF profiler** | Whole-system eBPF profiler | CPU only (per Elastic docs) | Agent per host | Apache-2.0 (OTel); Elastic tiers vary |
| **Pixie** | Kubernetes eBPF observability | Protocol traces with full bodies; no function names; CPU profiler | Kubernetes only, ≥1 GiB per node | Apache-2.0 |
| **groundcover** | Commercial eBPF platform (BYOC) | Protocol traces; no documented function-level waits | Kubernetes DaemonSet | Proprietary; Pro $30/host/month |
| async-profiler (wall), py-spy, bcc `offcputime` | One-language or ad hoc tools | Blocked stacks without a DB/network/disk split | CLI per process or host | Free |

Sources: parca.dev, polarsignals.com (blog, pricing), grafana.com/docs (Pyroscope, Beyla), github.com/open-telemetry/opentelemetry-ebpf-instrumentation, docs.coroot.com, coroot.com/pricing, docs.datadoghq.com/profiler, datadoghq.com/pricing, elastic.co, docs.px.dev, groundcover.com/pricing, brendangregg.com/offcpuanalysis.html.

### Where Prioby wins (claims we can make, with evidence)

1. **Names the function behind the wait, not only the app or endpoint**, for DB waits in 6 of 8 languages without code changes, including cases every measured tool missed: Go DB, .NET async, Python asyncio, Ruby.
2. **Exact timings, not samples:** every TCP round and every fsync is timed (Go disk 95% of the real time vs 44% from sampled off-CPU), with **exact fsync counts**.
3. **Waits split by destination port** (database vs another service) per function.
4. **CPU per call and call counts** for native functions, and a **before/after report per function** that joins CPU, waits and calls. Parca's diff shows CPU; per-call waits and CPU per call are Prioby's own.
5. **Adds to the Parca you already run:** same server, same UI, no new backend, Apache-2.0, self-hosted, no per-host fee.
6. **Async and memory where the kernel cannot see**, with one line per app, off by default, and the cost measured per language.

### Where others win (be honest about these)

1. **Java and Go HTTP waits:** stock Parca's off-CPU (Java 83%), Pyroscope (Go block profile), OBI (endpoint 99–100%) and Datadog (Java socket I/O) do better.
2. **Node/Bun without an SDK:** OBI links async calls to their endpoint with no code change.
3. **SQL text, endpoints and traces:** OBI and Coroot give request context; Prioby gives function totals per port.
4. **UI and comparison:** Parca, Pyroscope, Datadog and Elastic compare in the UI; Coroot compares each release automatically. Prioby has no UI of its own and a CLI compare.
5. **Memory without an SDK:** Coroot (Java 73%), Pyroscope (6 of 8 languages).
6. **Disk read/write bytes and time:** Coroot; Prioby covers fsync only.
7. **Maturity and platforms:** all of them run on Kubernetes and x86_64 today; Prioby has run on one arm64 VM.

### Claims we must not make yet

- "Parca cannot see waits": Parca has off-CPU recording since 2025. Say instead: exact timings, per-port split, exact counts, and the cases off-CPU misses (.NET async, Go DB, Python asyncio). `README.md` line 43 needs this fix.
- "No privileged container": true for the collector, but the one-command install also runs the stock agent with `privileged: true`.
- "Smaller than Pixie": the 220 MiB is the collector alone; the agent and Parca server come on top.
- Any head-to-head with Pyroscope, Coroot or OBI without its date (2026-12-14), the versions, and the note that they were not rerun.
- Any claim about x86_64, Kubernetes or a kernel other than 7.0.
- That before/after compare beats other tools, until it is measured against their UI diffs.

### To make the comparison publishable

Rerun the stock-Parca column at the shipped defaults (off-CPU 0.1, 19 Hz); pin and publish every tool's version and run date in one table; repeat runs 3× and show the spread; add a lab case where one endpoint calls several I/O functions (shows "function, not endpoint"); measure every tool's overhead the same way; check each competitor result in its own UI before publishing; decide which unmeasured tools to name (section 8).

---

## 11. Suggested order

1. **First users on Docker hosts (weeks):** B1 image + v0.1.0, B4 CI, B7 licenses in image, B2 x86_64 and LTS kernels, B8 support check, B10 labels, B13 troubleshooting, B9 Parca guide, quick start with a demo app, README claim fixes, vulnerability reporting on, push `d3267a11`.
2. **SDKs usable (weeks):** B6 safety, B5 publish with versions, B12 activation recipes, startup line, pre-fork handling, the most common libraries per language (mysql, redis, httpx/requests, psycopg, JDBC, axios/undici), Python memory default decided.
3. **Production and Kubernetes:** B3 DaemonSet/Helm with Kubernetes labels, node label, auth/TLS, retries and operator metrics, overhead on real nodes, retention guidance.
4. **Compare as a product:** B11 packaged command, compare by version, SDK data included, CI regression gate.
5. **Launch:** comparison page (section 10, after the reruns), docs site, screenshots/video, community files, roadmap, v1.0.0 tag.

---

## 12. Status after the fixes (2026-12-17; rows changed since are in section 13)

What was fixed, and what cannot be finished in this repository and why. Measurements: [NOTES](NOTES.md), section "Release readiness fixes".

### Blockers

| # | Status | What was done / what is left |
|---|---|---|
| B1 Publish the image | ✅ v1.0.0 (2026-12-17) | `ghcr.io/kalyanchowdary2000/prioby` and `prioby-ui`, amd64 + arm64, SBOM, provenance, cosign signature; public. Compose and the Kubernetes manifests use them; `deploy/compose.build.yml` builds from source. Published before B2: amd64 still not run on an x86 host |
| B2 x86_64 and LTS kernels | 🔴 open | Needs real machines: an x86_64 host, kernels 5.15/6.1/6.8, a real Kubernetes node. Nothing to run them on here. `prioby -check` makes such a test one command |
| B3 Kubernetes | 🟡 done, not on a real node | `deploy/kubernetes/` (DaemonSet, read-only pod RBAC, agent labels), `docs/kubernetes.md`, Kubernetes labels (`namespace`, `pod`, `container`, `version`). In kind the manifests, RBAC and labels work; the eBPF profiler (ours and the stock agent's) does not load on kind's nested PIDs. Helm chart not made |
| B4 CI | ✅ | `ci.yml`: image build with `go test` on amd64 and arm64 runners, SDK self-checks, compose checks, compare test; `scripts/check.sh` runs the same locally. A judge run in CI needs the lab and is left out. Runs once pushed |
| B5 Publish the SDKs | 🔴 open | Packages are ready at 0.1.0 with licenses; publishing needs the owner's registry accounts and package names (B14) |
| B6 SDK safety | ✅ | All five SDKs catch their own failures; self-checks run apps with forced failures. Also fixed: Java without `jdk.jfr` aborted the JVM before any SDK code ran; JFR and Node uploads could keep a finished program alive |
| B7 Licenses in the image | ✅ | `/licenses` (Apache-2.0, GPL-2.0 eBPF + `GPL-SOURCE.md`, every linked Go module), OCI labels, base images pinned |
| B8 Support check | ✅ | `prioby -check`, the same checks at start, [support.md](../support.md) |
| B9 Guide to finding the slow function | ✅ | first done as a guide to Parca's page; since D31 it is [ui.md](../ui.md) (profile types, labels, reading the flame graph) on the Prioby page |
| B10 App name and version labels | ✅ | `container`, `version`, `node` (Kubernetes: `namespace`, `pod`) on every series |
| B11 Packaged compare | ✅ | One file, Node 20.3+, no packages; by version; SDK data; `--fail-over` gate ([compare.md](../compare.md)) |
| B12 SDK activation recipes | ✅ | `docs/sdk/*.md`; `python -m prioby -m uvicorn …` and `prioby-run`. Untested recipes are marked (PM2, Celery, Rails, Sidekiq) |
| B13 Troubleshooting | ✅ | [troubleshooting.md](../troubleshooting.md) |
| B14 Owner decisions | 🔴 open | Section 8, unchanged: they are the owner's |

### Other items

| Item | Status |
|---|---|
| Token / TLS | ✅ `PRIOBY_TOKEN` (collector, compare, SDKs), CA certificates in the image, `SSL_CERT_FILE` for a private CA |
| Node label | ✅ |
| Parca down | ✅ 30 windows kept and resent; drops counted; tracer stop exits 1 |
| `/metrics`, flag validation, unknown `-calls` names | ✅ |
| Try-it server exposed | ✅ 127.0.0.1 by default (`PARCA_BIND`); data still lost on `down` (documented) |
| Agent gets all of `/run` | ✅ narrowed to the Docker socket; agent's rights in SECURITY.md |
| Startup line, fork, upload timeout, service label, versions, LICENSE in packages | ✅ SDKs |
| Library coverage | 🟡 added Node `http`/`https` (axios, node-fetch), Python `psycopg` async and `httpx`. Still missing: mysql2, ioredis, mongodb, undici direct, Prisma, SQLAlchemy, redis, Faraday, JDBC async, reactive Java |
| SDK cost after the changes | ✅ measured: Node −2.1% (within earlier spread), Python −28% (earlier −19% / −25%); coverage unchanged or better. Python memory default stays an owner decision |
| compare ignores SDK data | ✅ |
| `GPL-SOURCE.md` | ✅ `calls.bpf.c`, how to find the commit |
| CONTRIBUTING, code of conduct, templates, support | ✅ |
| Guides (section 7) | ✅ all pages; docs index [docs/README.md](../README.md); one guide for users from install to CI: [how-to-use.md](../how-to-use.md) |
| A Prioby UI (added 2026-12-17, plan D29) | ✅ [ui.md](../ui.md): apps and waits, one app's functions with time per call, a panel per function (history, callers, callees), Explore with flame graphs (D31), compare with the gate and a diff flame graph, SDK data, hosts and status. `prioby-ui` image published with v1.0.0 (B1) |
| One profile-type prefix | ✅ `prioby_*` (plan D28) |
| End-to-end test | ✅ `tests/e2e/run.mjs`, 15 scenarios, 15 of 15 pass on Docker Desktop arm64 (2026-12-17, two runs) ([tests/e2e/](../../tests/e2e/README.md)); run it again on each B2 machine |
| Plan codes in user docs, README claim | ✅ |
| Stock Parca at the shipped defaults | ✅ measured: at off-CPU 0.1 its wait values are about a tenth of the real time (NOTES) |
| Limits documented | ✅ [install.md](../install.md#limits) |
| Unit tests | 🟡 checks, labels, writer, resend, metrics, flags, compare decoder; call-count deltas and the lab scripts still untested |
| Versions table and 3× repeats for a public comparison | 🔴 open: part of the owner's decision on publishing the comparison (B8 in section 8) |
| Upload volume per host, overhead on real servers, scale | 🔴 open: needs real hosts (B2) |
| GitHub settings (vulnerability reporting, description, topics) | 🔴 open: the owner's account |
| Install without Docker (systemd), Helm chart, UI compare, Go/Rust SDKs, other I/O kinds | 🟢 not started |

## 13. Status on 2026-12-19: v1.1.0 prepared, not tagged

What changed since section 12, and what is still open. Ratings as before: ✅ done, 🟡 partly, 🔴 open, 🟢 not started.

| Item | Status | Where |
|---|---|---|
| B1 Publish the image | 🟡 v1.0.0 is published. On main, `deploy/compose.yml` ran the v1.0.0 image with flags it lacks (`-lock` etc.): the quick start crashed. v1.1.0 is prepared: CHANGELOG section, every pin and every SDK at 1.1.0 (`VERSION`, `scripts/bump-version.sh`). **Not tagged** (owner step 1). CI now runs the built image with compose.yml's exact flags (`scripts/check.sh collector`) | `CHANGELOG.md`, `.github/workflows/release.yml` |
| Release process | ✅ one version source (`VERSION`), a script that writes every pin and SDK version and a check that fails CI on drift; the release fails (publishes nothing) when the pins are not the tag or the CHANGELOG section is undated; an SDK version already on a registry fails its job instead of being skipped; pre-release tags do not move `:latest`; assets: compose files, Kubernetes manifests, Helm chart, collector binaries, systemd unit, alert rules, SHA256SUMS. Builds from source report `git describe` with `PRIOBY_VERSION` | `CONTRIBUTING.md#releases-maintainers` |
| B2 x86_64 and LTS kernels | 🟡 CI job `bpf` loads every probe and writes to Parca on GitHub's Ubuntu 22.04 and 24.04 x86_64 runners and 24.04 arm64 (not yet run: it runs once pushed). Still open: 5.15 and 6.1 kernels (not among GitHub's runners), the e2e test and the judge on x86_64, overhead and scale on real servers | `scripts/bpf-smoke.sh`, [support.md](../support.md#where-it-is-tested) |
| B3 Kubernetes | 🟡 kind end to end (2026-12-18). New: Helm chart `deploy/helm/prioby` (lint, render and schemas in CI; not installed in a cluster), liveness on the collector's own `/status` instead of a Parca write, `system-node-critical` as an option, manifests and chart in the release assets. Still open: a real node and a managed cluster | [kubernetes.md](../kubernetes.md) |
| B4 CI | ✅ added: eBPF load on real kernels (`bpf`), the compare Action (`compare-action`), the Kubernetes manifests and Helm chart (kubeconform), the demo-lab compose file, the alert rules (`promtool test rules`), version pins, and the image against compose.yml's flags. Not in CI: the e2e test, the judge | `.github/workflows/ci.yml`, `scripts/check.sh` |
| B5 Publish the SDKs | 🔴 repo side ready: versions 1.1.0, publish jobs that fail on a stale version. Publishing needs the owner (steps 3-7 below) | `.github/workflows/release.yml` |
| B14 Owner decisions | 🔴 open, section 8, unchanged | |
| Security guide | ✅ SECURITY.md lists every label the collector and SDKs send (routes, statuses, SQL operation names, ports, file paths in stacks) and how to report a vulnerability | `SECURITY.md` |
| Parca with TLS, token, durable storage | ✅ `deploy/compose.parca-secure.yml` (Caddy, token, gRPC, persistence on a volume), tested 2026-12-19 except an agent sending through it; Parca has no retention by age | [install.md](../install.md#protect-parca) |
| Alerts for the data pipeline | ✅ for the collector (`deploy/prometheus/prioby-alerts.yaml`, tested with promtool). SDK upload failures are logged, not counted: open | [install.md](../install.md#alerts) |
| Install without Docker | 🟡 static binaries in the release, `deploy/systemd/prioby.service` (started in CI), [systemd.md](../systemd.md). Not run on a long-lived server | |
| Supported versions for an existing Parca | 🟡 stated (server v0.30.1, agent v0.52.1, the only ones tested); other versions not run | [existing-parca.md](../existing-parca.md#versions) |
| Accuracy tables after the sampling change | 🔴 open: the README tables are from 2026-12-14 to 12-17, before sampled stacks (12-19), Go `net/http` per caller (12-18) and Bun JS CPU. Marked in the README and numbers.md; re-run `lab/tool-matrix/fw-judge.mjs` on all targets with the shipped image, and the e2e test | README |
| Coverage gaps vs other profilers | 🟡 documented with what to use instead ([support.md](../support.md#not-covered)): Ruby CPU, network per function for Node/Bun/Java/async Rust/Lettuce/Netty, gRPC/HTTP2/HTTPS servers, Unix-socket databases, lock accuracy outside Go/Python/Ruby, Go heap and goroutines on the page, exceptions; runtimes and Alpine images not tested ([support.md](../support.md#runtimes-and-images)) | |
| Go/Rust SDKs, compare by time range in the UI, other I/O kinds | 🟢 not started | |
| GitHub settings | 🔴 owner steps 8-10 below | |

### Owner steps

Things only the owner's accounts can do. Everything on the repository side is ready for them.

1. **Tag v1.1.0.** Done 2026-12-20. Rename `## v1.1.0 — not released yet (dated when tagged)` in CHANGELOG.md to `## v1.1.0 — <date>`, commit, then `git tag v1.1.0 && git push origin v1.1.0`. The `versions` job checks the pins and the date first. Until the tag, a checkout of main names images that do not exist yet (quickstart and install.md say so).
2. **Check the release run:** images signed, GitHub release with the assets; the CI `bpf` job's results on Ubuntu 22.04/24.04 (record them in NOTES.md and support.md).
3. **npm:** first publish of `prioby` needs a granular token (read and write, "Bypass two-factor authentication" on) in secret `NPM_TOKEN`, and has to come from a tag (npm marks the first version ever published as `latest`; pushes to `main` publish nothing until then); then add the trusted publisher on npmjs.com (repository `kalyanChowdary2000/prioby-profiler`, workflow `release.yml`) and delete the secret.
4. **PyPI:** a pending publisher for project `prioby` (pypi.org → Account settings → Publishing; workflow `release.yml`).
5. **RubyGems:** a pending trusted publisher for gem `prioby`; its account ID in repository variable `RUBYGEMS_OWNER`.
6. **NuGet:** a trusted publishing policy on nuget.org for this repository; the nuget.org user name in variable `NUGET_USER`.
7. **Maven Central:** namespace `io.github.kalyanchowdary2000` on central.sonatype.com; secrets `CENTRAL_USER`, `CENTRAL_PASS` (a Central Portal user token), `MAVEN_GPG_KEY` (armored private key, public key on keys.openpgp.org) and `MAVEN_GPG_PASSPHRASE`. After setting up a registry (steps 4 to 7), add its name to the repository variable `SDK_REGISTRIES` (Settings → Secrets and variables → Actions → Variables): any of `pypi rubygems nuget maven`, separated by spaces. A registry that is not named there is skipped, without making the release run red; the next tag publishes to it.
8. **Private vulnerability reporting:** Settings → Code security → Private vulnerability reporting → Enable. SECURITY.md points reporters to it, with a fallback if it is off.
9. **Repository description and topics**, and archive the old ebpf repository with a pointer README.
10. **Section 8 decisions** (name and trademark check, SDK package names, sampling defaults, the public comparison, licensing counsel): record each in plan.md section 7.
11. **Real hosts:** an x86_64 server on 5.15 or 6.1, a real Kubernetes node or managed cluster; run `prioby -check`, `node tests/e2e/run.mjs` and the judge there.

