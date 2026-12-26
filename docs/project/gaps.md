# What is open

What matters most first (2026-12-26):

- **Managed Kubernetes** (EKS, GKE, AKS) and x86_64 nodes. The manifests and the Helm chart ran only in small arm64 clusters: k3s, kind and k3d ([status](../kubernetes.md#status)).
- **x86_64 servers.** The numbers agree there with the clocks of test programs, and functions have their names, both seen on emulated machines and in CI. What Prioby costs was measured on arm64 only ([where it is tested](../support.md#where-it-is-tested)).
- **SDKs on package registries.** Only the Node.js and Bun SDK is published (npm). The ones for Python, Ruby, Java and .NET come from this repository ([SDKs](../sdk/README.md)).
- **The collector's memory after days on a busy host.** v1.3.0 grew to 600 to 700 MiB within a day. The faults behind that are fixed, and on a host that built software and started about 18,000 programs a minute, the process stayed at about 115 MiB from the tenth minute of the test on; its tables in the kernel still rose slowly, from 75 to 93 MiB in the 26 minutes. A run over days is still to be done.
- **Bun without the SDK, Deno and PyPy** have their CPU time and waits per app only: nothing says how to read their call stacks ([support](../support.md#runtimes-and-images)).
- **HTTP/2, WebSocket and message queues** are not timed from outside the app. The page's Health names the program and the port ([what is not timed](../numbers.md#what-is-not-timed)).

> **History.** Everything below is a record and is not kept up to date: the gaps found on 2026-12-19, and what became of each by 2026-12-20. It describes older versions, with a Parca agent beside the collector.

## The gaps found on 2026-12-19

Reviewed at commit 531621e6. Six reviewers each covered one area; for each area a second reviewer tried to refute every finding against the code and the live lab (none refuted). A final reviewer looked for topics nobody covered. Some gaps appear in more than one area; they are kept as found.

**117 gaps:** 9 blockers, 72 important, 36 nice. Effort: S = under half a day, M = 1–3 days, L = more.

## Status after the fixes (2026-12-20, branch `gaps`)

84 fixed, 23 partly fixed, 6 documented (not buildable as a probe), 3 owner steps, 1 open. Partial and open items say what is left.

| ID | Now | What was done / what is left |
|---|---|---|
| [TRK-1](#trk-1) | fixed | v1.1.0 prepared: pins, versions, changelog; CI runs compose flags against the built image. Tag is your step |
| [TRK-2](#trk-2) | partial | CI bpf job on Ubuntu 22.04/24.04 x86_64 and arm64 written; runs once pushed. 5.15/6.1 hosts still open |
| [TRK-3](#trk-3) | partial | Helm chart added and validated; no real cluster yet |
| [TRK-4](#trk-4) | owner step | repo side done; registry accounts and trusted publishers are yours (release-readiness.md#owner-steps) |
| [TRK-5](#trk-5) | owner step | decisions listed for you in release-readiness.md |
| [TRK-6](#trk-6) | fixed | Compare crash fixed; gate 25% |
| [TRK-7](#trk-7) | partial | browser test added; e2e scenario S16 written, not run (needs its own host) |
| [TRK-8](#trk-8) | fixed | SECURITY.md lists everything that leaves the host |
| [TRK-9](#trk-9) | fixed | apps keyed by namespace; "—" when no collector |
| [TRK-10](#trk-10) | partial | Phase 1 mostly built: Getting started (Apps empty state), health strip, Group versions, 100-row cap, charts' Show as table, the old page stays dimmed while the next loads, Compare time-range mode. Left: more y ticks, Compare running on change, Health merged with SDK, "—" vs "0" in the server, Phase 2 (ui-plan.md status) |
| [TRK-11](#trk-11) | fixed | own-files scope |
| [TRK-12](#trk-12) | fixed | per-process own walks |
| [TRK-13](#trk-13) | partial | Bun memory: heap total only (Bun has no sampling heap profiler, so no stacks); Bun disk waits now named (COV-9) |
| [TRK-14](#trk-14) | fixed | duplicate frames collapsed |
| [TRK-15](#trk-15) | partial | added undici, node-redis 4, Prisma, redis.asyncio, aiomysql, motor, grpc.aio, mysql2, trilogy, redis-client, sendAsync (Java 17+); left: reactive Java, asyncmy (Cython classes, cannot be wrapped), Prisma 7's `prisma-client` generator and Prisma transactions |
| [TRK-16](#trk-16) | fixed | PRIOBY_MEMORY, off by default in Python/Ruby |
| [TRK-17](#trk-17) | partial | Unix-socket DBs done (-unix); pipelined Redis, inbound TLS/HTTP2 not |
| [TRK-18](#trk-18) | documented | support.md: what is and is not tested |
| [TRK-19](#trk-19) | fixed | step from the range everywhere |
| [TRK-20](#trk-20) | fixed | call-count deltas tested; lab scoring and summary math in lab/tool-matrix/lib.mjs, tested by lib.test.mjs (scripts/check.sh config) |
| [TRK-21](#trk-21) | fixed | GPL-SOURCE lists all 8 programs |
| [TRK-22](#trk-22) | fixed | trackers updated |
| [TRK-23](#trk-23) | partial | binary + systemd done; compare time-range mode built (page and /api/compare). Go/Rust SDKs not started (D23) |
| [COL-1](#col-1) | fixed | as TRK-1 |
| [COL-2](#col-2) | fixed | per-process own walks |
| [COL-3](#col-3) | fixed | unjoined time kept as [not unwound]; ring-drop counter |
| [COL-4](#col-4) | fixed | probe skipped, shown on Health; -check kernel lines |
| [COL-5](#col-5) | partial | as TRK-2 |
| [COL-6](#col-6) | fixed | 4,096 room, with fallback where tracefs is read-only |
| [COL-7](#col-7) | partial | code read again: maps, tracefs cleanup, perf events and Go uprobes ruled out (troubleshooting.md); suspect the agent's debuginfo upload of the new build. Needs a reproduction |
| [COL-8](#col-8) | fixed | final flush on SIGTERM |
| [COL-9](#col-9) | fixed | pod labels, region, zone |
| [COL-10](#col-10) | fixed | 5 new counters; idle Go futex drops in /metrics (prioby_lock_idle_dropped_total, _seconds_total) and /status |
| [COL-11](#col-11) | fixed | 4xx dropped (401/403 kept), mTLS, https |
| [COL-12](#col-12) | partial | e2e S16 written, not run |
| [COL-13](#col-13) | fixed | -check warns on node label mismatch |
| [COL-14](#col-14) | fixed | label cache until after exit |
| [UI-1](#ui-1) | fixed | compareRows, tested |
| [UI-2](#ui-2) | fixed | own-files by path |
| [UI-3](#ui-3) | fixed | sort restored |
| [UI-4](#ui-4) | fixed | markers not ranked; note per kind |
| [UI-5](#ui-5) | fixed | incoming/idle kinds out of hot and /metrics |
| [UI-6](#ui-6) | fixed | generic names carry their file |
| [UI-7](#ui-7) | fixed | kernel frames skipped; libc frames (no line info: getaddrinfo, epoll_wait, pthread_*, __libc_*) are never rows, their stacks counted as `runtime` in the note under the table |
| [UI-8](#ui-8) | fixed | collapsed |
| [UI-9](#ui-9) | fixed | range in URL, From/To, Copy link |
| [UI-10](#ui-10) | fixed | a flame graph per kind |
| [UI-11](#ui-11) | fixed | ui.md matches the page |
| [UI-12](#ui-12) | fixed | memory labelled per SDK |
| [UI-13](#ui-13) | fixed | idle kinds not gated; Compare has a Two time ranges mode (aFrom/aTo/bFrom/bTo) with the matching CLI command |
| [UI-14](#ui-14) | fixed | gRPC and JS CPU columns |
| [UI-15](#ui-15) | fixed | api.md, compare.md |
| [UI-16](#ui-16) | fixed | ui/views.test.mjs |
| [UI-17](#ui-17) | fixed | keyboard + live region; not tested with a screen reader by a person |
| [UI-18](#ui-18) | fixed | quantified groups rejected |
| [SDK-1](#sdk-1) | fixed | validated in all 5 SDKs |
| [SDK-2](#sdk-2) | fixed | SDKs at 1.1.0 |
| [SDK-3](#sdk-3) | fixed | PRIOBY_MEMORY everywhere but Node |
| [SDK-4](#sdk-4) | fixed | (native)-only traces dropped |
| [SDK-5](#sdk-5) | fixed | collapsed in SDK and UI |
| [SDK-6](#sdk-6) | fixed | runtime frames dropped; own-files scope |
| [SDK-7](#sdk-7) | fixed | exit upload in every SDK; Node/Bun on SIGTERM only when the app handles it |
| [SDK-8](#sdk-8) | fixed | Bun self-check in CI and release |
| [SDK-9](#sdk-9) | fixed | window_inuse_space |
| [SDK-10](#sdk-10) | fixed | opt-in; cost documented |
| [SDK-11](#sdk-11) | partial | sendAsync on Java 17+ (25+: java.lang.classfile; 17-24: the JDK's internal ASM, tested 17/21/24/25); reactive clients (WebClient, Lettuce, gRPC-java, R2DBC) and other CompletableFuture APIs open |
| [SDK-12](#sdk-12) | partial | as TRK-15 |
| [SDK-13](#sdk-13) | partial | Workers, heap total, file syncs named (kind fs); PRIOBY_COUNT not possible under Bun |
| [SDK-14](#sdk-14) | fixed | self-checks drive every hook |
| [SDK-15](#sdk-15) | fixed | aiohttp single count; fetch semantics documented |
| [SDK-16](#sdk-16) | fixed | true startup line |
| [SDK-17](#sdk-17) | fixed | Ruby operation label |
| [SDK-18](#sdk-18) | fixed | SDK docs match code |
| [OPS-1](#ops-1) | fixed | as TRK-1 |
| [OPS-2](#ops-2) | fixed | as TRK-1; tag v1.1.0 is your step |
| [OPS-3](#ops-3) | fixed | release fails on an already-published version |
| [OPS-4](#ops-4) | partial | as TRK-2 |
| [OPS-5](#ops-5) | partial | as COL-12 |
| [OPS-6](#ops-6) | partial | tracefs writability checked; AppArmor case runs in CI once pushed |
| [OPS-7](#ops-7) | fixed | CI covers manifests, chart, demo-lab, alerts, pins, compare Action |
| [OPS-8](#ops-8) | fixed | liveness on /status |
| [OPS-9](#ops-9) | partial | as TRK-3 |
| [OPS-10](#ops-10) | fixed | TLS + token proxy + storage overlay, tested locally |
| [OPS-11](#ops-11) | owner step | enable private vulnerability reporting in GitHub settings |
| [OPS-12](#ops-12) | fixed | VERSION file + scripts/bump-version.sh; pre-releases do not move :latest |
| [OPS-13](#ops-13) | fixed | docs corrected |
| [OPS-14](#ops-14) | fixed | Dependabot covers UI image and SDK manifests |
| [OPS-15](#ops-15) | fixed | static binary + systemd unit |
| [COV-1](#cov-1) | open | accuracy tables need a lab judge re-run; marked with date and caveat |
| [COV-2](#cov-2) | partial | README/troubleshooting corrected; old language-table cells carry a caveat |
| [COV-3](#cov-3) | fixed | as COL-2 |
| [COV-4](#cov-4) | fixed | JS/Python/Ruby scoped by file; Java by its package and Rust by its crate (most time, not the runtime or a common library). A JVM app whose own code barely runs stays unscoped |
| [COV-5](#cov-5) | partial | upstream patch file; -ruby-cpu (off by default) sends Ruby CPU as prioby_cpu from the patched unwinder; the page labels it "Ruby CPU (Prioby collector)" by its labels (no sdk_version) and does not count it as SDK data. Not run in the lab |
| [COV-6](#cov-6) | partial | off-CPU section added; Java stacks there unwind only to addresses |
| [COV-7](#cov-7) | fixed | labelled per SDK; a Go app's live heap from Parca's pprof scrape (with a container label) shows in the Apps Memory column and tile. The scrape stays opt-in (deploy/parca.yaml) |
| [COV-8](#cov-8) | fixed | as TRK-16 |
| [COV-9](#cov-9) | partial | Workers, heap total, and disk waits named by the SDK (`fs` fsync/fdatasync, kind fs; page: File sync); Bun native time and memory stacks stay unnamed |
| [COV-10](#cov-10) | fixed | glossary + measured 98-99.9% of thread CPU |
| [COV-11](#cov-11) | documented | kernel cannot see the caller; documented with what to use |
| [COV-12](#cov-12) | documented | HPACK/TLS make it infeasible in a probe; documented |
| [COV-13](#cov-13) | documented | idle pools listed per runtime |
| [COV-14](#cov-14) | documented | musl and untested runtimes documented |
| [COV-15](#cov-15) | fixed | GIL/GVL caveat in README |
| [COV-16](#cov-16) | partial | documented; root cause in the stock agent unknown |
| [COV-17](#cov-17) | documented | listed in support.md "Not covered" |
| [CRT-1](#crt-1) | fixed | server dataFrom + note |
| [CRT-2](#crt-2) | fixed | -slow N, default 1 |
| [CRT-3](#crt-3) | fixed | unnamed share per kind |
| [CRT-4](#crt-4) | fixed | limit, cache, cancel, 7-day cap |
| [CRT-5](#crt-5) | fixed | Worker samplers drained |
| [CRT-6](#crt-6) | fixed | emails, JWTs, tokens redacted |
| [CRT-7](#crt-7) | fixed | uploads to -server not timed |
| [CRT-8](#crt-8) | fixed | versions stated |
| [CRT-9](#crt-9) | fixed | Prometheus alert rules + tests |
| [CRT-10](#crt-10) | fixed | prioby_version label |
| [CRT-11](#crt-11) | fixed | date and zone shown |
| [CRT-12](#crt-12) | fixed | request/error logging; UI_USERS gives one login per person. Per-namespace access and SSO need a proxy (documented) |

## All gaps

| # | ID | Severity | Status | Effort | Area | Gap |
|---|---|---|---|---|---|---|
| 1 | [TRK-1](#trk-1) | blocker | partial | S | Project trackers | B1 publish image: the install on main is broken against the only published image (v1.0.0); 62 commits unreleased |
| 2 | [TRK-2](#trk-2) | blocker | open | M | Project trackers | B2 x86_64 and LTS kernels (5.15/6.1/6.8), real-host overhead and scale: not tested |
| 3 | [TRK-4](#trk-4) | blocker | partial | S | Project trackers | B5 publish the SDKs: still unpublished as far as the repo shows; versions not moving |
| 4 | [TRK-5](#trk-5) | blocker | open | S | Project trackers | B14 owner decisions (section 8) and GitHub housekeeping: all still open |
| 5 | [COL-1](#col-1) | blocker | open | S | Collector | deploy/compose.yml on main passes flags the pinned v1.0.0 image does not have, so the collector exits at start |
| 6 | [UI-1](#ui-1) | blocker | open | S | UI and compare | Compare page crashes for any app whose waits go past the first 5 kinds (connects, DNS, failed calls, locks, incoming requests) |
| 7 | [OPS-1](#ops-1) | blocker | open | S | Install, release, ops | One-command install and quickstart on main start a collector that exits: compose.yml pins the v1.0.0 image but passes flags v1.0.0 does not have |
| 8 | [OPS-2](#ops-2) | blocker | open | S | Install, release, ops | No release since v1.0.0: 62 commits and the whole Unreleased changelog exist in no published image |
| 9 | [OPS-4](#ops-4) | blocker | open | M | Install, release, ops | Never run on x86_64 or on a distribution kernel, only on Docker Desktop's LinuxKit 7.0 arm64 VM; CI has x86 Ubuntu runners but only builds there |
| 10 | [TRK-3](#trk-3) | important | partial | M | Project trackers | B3 Kubernetes: works in kind now, but no real node, no Helm chart, and manifests pin an image that cannot run in kind |
| 11 | [TRK-6](#trk-6) | important | partial | S | Project trackers | UI compare (RR §6 'In the UI', ui-plan §3.3): page breaks on newer wait kinds; gate hard-coded to 20, not 25 |
| 12 | [TRK-7](#trk-7) | important | partial | M | Project trackers | End-to-end test and screenshots not rerun since the UI redesign and the new collector kinds; browser code has no tests |
| 13 | [TRK-8](#trk-8) | important | partial | S | Project trackers | Security and privacy guide (RR §7): SECURITY.md understates what leaves the host |
| 14 | [TRK-9](#trk-9) | important | open | M | Project trackers | ui-plan Phase 1 'Kubernetes namespace in the key' and '— vs 0': not built |
| 15 | [TRK-11](#trk-11) | important | open | M | Project trackers | Own-code scope for JS/Python/Ruby (ui-plan 'Later': match by file path): Bun app fw-server is ranked by runtime frames |
| 16 | [TRK-12](#trk-12) | important | open | M | Project trackers | Known: network stack-walk budget is host-wide, so quiet apps get only '[not unwound]' network stacks |
| 17 | [TRK-15](#trk-15) | important | partial | L | Project trackers | SDK library coverage (RR §5/§12): still missing common clients |
| 18 | [TRK-16](#trk-16) | important | open | S | Project trackers | Python SDK memory: no per-feature switch, on by default at about -28% requests |
| 19 | [TRK-17](#trk-17) | important | partial | L | Project trackers | Collector I/O kinds still missing (RR §4): Unix-socket DBs, inbound HTTPS/HTTP2/gRPC, gRPC over TLS, pipelined Redis |
| 20 | [TRK-18](#trk-18) | important | partial | M | Project trackers | Runtime versions and frameworks (RR §4): Alpine/musl and other Ruby builds not named; real frameworks untested |
| 21 | [COL-2](#col-2) | important | open | M | Collector | Stack-walk budget is shared by the whole host, so quiet apps get only '[not unwound]' network stacks |
| 22 | [COL-3](#col-3) | important | open | S | Collector | Network rounds whose two halves never join are dropped, including their time, so 'exact totals' is broken |
| 23 | [COL-4](#col-4) | important | open | S | Collector | One optional probe failing to load stops the whole collector; -check does not test the kernel minimums for -lock and -runq |
| 24 | [COL-5](#col-5) | important | open | M | Collector | x86_64 and LTS kernels never run; BPF programs are never loaded in CI |
| 25 | [COL-6](#col-6) | important | open | S | Collector | kretprobes on tcp_recvmsg and vfs_fsync_range use the kernel's default maxactive |
| 26 | [COL-7](#col-7) | important | open | M | Collector | Agent stops sending CPU data for 4-10 min after each collector redeploy; not explained or documented |
| 27 | [UI-2](#ui-2) | important | open | M | UI and compare | Own-code scope ('match') is null for Bun/Node/JS apps because it uses only function names, never file paths |
| 28 | [UI-3](#ui-3) | important | open | S | UI and compare | App page Functions table is no longer sorted by time measured: the sort ended up inside a comment |
| 29 | [UI-4](#ui-4) | important | open | S | UI and compare | Marker frames '[not unwound]' and '[counted elsewhere]' are shown, ranked and gated as real functions |
| 30 | [UI-5](#ui-5) | important | open | S | UI and compare | 'Hot' functions and /metrics count incoming request time (and idle stream/channel waits) as waits |
| 31 | [UI-6](#ui-6) | important | open | L | UI and compare | Functions are identified by name only, so JS '<anonymous>', 'execute', 'then', 'run', 'call' merge unrelated code |
| 32 | [UI-7](#ui-7) | important | partial | M | UI and compare | Kernel and libc frames show up as 'functions' in several kinds |
| 33 | [UI-8](#ui-8) | important | open | S | UI and compare | Async duplicate frames (handleOrder > handleOrder) are not collapsed in Bun JS CPU stacks |
| 34 | [UI-9](#ui-9) | important | open | S | UI and compare | Time range is not in the URL and there is no absolute date/time picker |
| 35 | [UI-10](#ui-10) | important | open | S | UI and compare | App page has flame graphs only for CPU, Network and Disk: none for SDK async waits or other kinds |
| 36 | [UI-11](#ui-11) | important | open | S | UI and compare | Docs describe controls and views that no longer exist |
| 37 | [UI-12](#ui-12) | important | partial | S | UI and compare | Memory column and tile present sampled SDK heap as 'Memory in use'; wrong for Python, Java, .NET and Bun |
| 38 | [UI-13](#ui-13) | important | partial | M | UI and compare | Compare gate judges idle-inclusive kinds and has no time-window or Bun-friendly mode in the UI |
| 39 | [UI-16](#ui-16) | important | partial | M | UI and compare | Browser code (app.js/views.js) has no logic tests |
| 40 | [SDK-1](#sdk-1) | important | open | S | SDKs | Node/Bun SDK: an invalid or zero PRIOBY_FLUSH makes it upload every millisecond |
| 41 | [SDK-2](#sdk-2) | important | open | S | SDKs | All SDKs still say 0.1.0 after ~1,300 changed lines since v1.0.0, and the release job skips versions already published |
| 42 | [SDK-3](#sdk-3) | important | open | S | SDKs | No way to turn SDK memory off: Python loses up to 28% of requests, .NET adds 55 MiB |
| 43 | [SDK-4](#sdk-4) | important | open | S | SDKs | Bun prioby_cpu: 59% of the JS CPU is one '(native)' frame with no caller |
| 44 | [SDK-5](#sdk-5) | important | open | S | SDKs | Bun async functions appear twice in a row in prioby_cpu stacks (known item, still open) |
| 45 | [SDK-6](#sdk-6) | important | open | S | SDKs | Bun SDK stacks keep runtime frames ('[unknown]' processTicksAndRejections, '[native code]' <anonymous>), so they outrank the app's own code |
| 46 | [SDK-8](#sdk-8) | important | open | S | SDKs | The Bun path (bun:jsc, an undocumented API) is not tested in CI or in the release |
| 47 | [SDK-9](#sdk-9) | important | open | S | SDKs | Python/Ruby 'memory' is shown as 'Memory in use' but holds only bytes allocated in a 0.2 s window |
| 48 | [SDK-10](#sdk-10) | important | open | M | SDKs | Ruby memory walks the whole heap on every flush while holding the GVL |
| 49 | [SDK-11](#sdk-11) | important | open | L | SDKs | Java SDK does not cover the async calls the spec names (CompletableFuture, sendAsync, reactive clients) |
| 50 | [SDK-12](#sdk-12) | important | partial | L | SDKs | Popular client libraries are not hooked (per language) |
| 51 | [SDK-13](#sdk-13) | important | partial | L | SDKs | Bun limits still open: no memory, no PRIOBY_COUNT, no Worker threads, no hooks for auto-installed packages |
| 52 | [SDK-14](#sdk-14) | important | partial | M | SDKs | Self-checks and the judge skip the main recording paths of many hooks |
| 53 | [OPS-3](#ops-3) | important | open | S | Install, release, ops | SDK versions not bumped since v1.0.0: the next tag will skip publishing every SDK change without an error |
| 54 | [OPS-5](#ops-5) | important | partial | S | Install, release, ops | End-to-end test not re-run since the collector's sampling rewrite |
| 55 | [OPS-6](#ops-6) | important | open | S | Install, release, ops | -lock, -fileio and -in write to tracefs, but the start check only tests that tracefs exists; untested on AppArmor/SELinux hosts |
| 56 | [OPS-7](#ops-7) | important | partial | S | Install, release, ops | CI misses Kubernetes manifests, the demo-lab compose, Bun, the browser UI code and the compare Action |
| 57 | [OPS-8](#ops-8) | important | open | S | Install, release, ops | Kubernetes liveness probe depends on Parca: a Parca outage restarts every collector in the cluster |
| 58 | [OPS-9](#ops-9) | important | partial | M | Install, release, ops | Kubernetes tested only in a one-node kind cluster; no real or managed cluster, no Helm chart, manifests not in release assets |
| 59 | [OPS-10](#ops-10) | important | partial | M | Install, release, ops | No tested way to run Parca with auth, TLS or durable storage: the only tested setup is localhost-only and in memory |
| 60 | [OPS-11](#ops-11) | important | open | S | Install, release, ops | Vulnerability reporting route in SECURITY.md is not confirmed enabled |
| 61 | [COV-1](#cov-1) | important | open | S | Coverage vs other profilers | Accuracy tables were never re-measured after the 2026-12-19 change to sampled stacks (or after the Go net/http and Bun JS CPU work) |
| 62 | [COV-2](#cov-2) | important | open | S | Coverage vs other profilers | README and troubleshooting contradict support.md on Go network and Bun CPU |
| 63 | [COV-3](#cov-3) | important | open | M | Coverage vs other profilers | Host-wide coin budget leaves quiet apps' waits under '[not unwound]' (known item, confirmed live) |
| 64 | [COV-4](#cov-4) | important | open | M | Coverage vs other profilers | The page's own-code scope ('match=auto') is null for most non-Go apps and wrong for containers with Go helpers |
| 65 | [COV-5](#cov-5) | important | open | M | Coverage vs other profilers | Ruby has no CPU profile at all |
| 66 | [COV-6](#cov-6) | important | open | M | Coverage vs other profilers | Off-CPU data that the docs rely on (Java HTTP, async Rust network) never appears on the Prioby page, and at shipped settings it is about 10% of real time |
| 67 | [COV-7](#cov-7) | important | partial | M | Coverage vs other profilers | Memory coverage is uneven and partly hidden: Go, Java and .NET memory never show on the Apps list, and Python's 'Memory in use' is a 0.2 s window |
| 68 | [COV-8](#cov-8) | important | open | S | Coverage vs other profilers | Python SDK memory is always on, with no switch, and costs 19-28% of throughput |
| 69 | [COV-9](#cov-9) | important | partial | M | Coverage vs other profilers | Bun is still the weakest runtime: no memory, disk waits never named, native time and Workers unnamed |
| 70 | [COV-10](#cov-10) | important | open | S | Coverage vs other profilers | Bun JS CPU (prioby_cpu) has no ground-truth measurement and is missing from the profile-type glossary |
| 71 | [COV-11](#cov-11) | important | partial | L | Coverage vs other profilers | Network wait per function is still missing without an SDK for Node, Bun, Java, async Rust and writer-thread libraries |
| 72 | [COV-12](#cov-12) | important | open | M | Coverage vs other profilers | Incoming requests are seen for HTTP/1.x cleartext only: gRPC, HTTP/2 and HTTPS servers are invisible |
| 73 | [COV-14](#cov-14) | important | open | M | Coverage vs other profilers | Lab covers one glibc image and one version per runtime; musl and other runtimes are undocumented, and unnamed '?' frames appear live |
| 74 | [COV-16](#cov-16) | important | open | M | Coverage vs other profilers | Java CPU names are lost after stock-agent restarts until the JVM restarts; root cause unknown and not in troubleshooting |
| 75 | [CRT-1](#crt-1) | important | open | S | Missed topics (critic) | The page offers 'Last 24 hours' and 'Last 7 days', but the lab's Parca holds only about 1.2 hours, and the page never says where data starts |
| 76 | [CRT-2](#crt-2) | important | open | M | Missed topics (critic) | Slow-call labels (start, duration) make every slow call its own Parca series; the limits table does not count them |
| 77 | [CRT-3](#crt-3) | important | open | S | Missed topics (critic) | App page drops wait time whose stack has no named frame, with no row or note, so the table disagrees with the tiles |
| 78 | [CRT-4](#crt-4) | important | open | M | Missed topics (critic) | UI server sends unbounded, uncached, uncancelled queries to Parca; time range has no upper bound; a cold /metrics scrape took 24 s |
| 79 | [CRT-5](#crt-5) | important | open | S | Missed topics (critic) | Bun: with the documented settings, a busy Worker thread grows the JSC sampler buffer without limit; only a doc sentence guards against it |
| 80 | [CRT-6](#crt-6) | important | open | S | Missed topics (critic) | Incoming-request route labels keep emails, JWTs and dashed or dotted tokens in the path verbatim |
| 81 | [CRT-8](#crt-8) | important | partial | M | Missed topics (critic) | Versions of supported Parca and agent are not stated for users adding Prioby to a Parca they already run |
| 82 | [TRK-10](#trk-10) | nice | partial | L | Project trackers | ui-plan Phases 1-2: most elements not built, and the plan still says 'nothing built' |
| 83 | [TRK-13](#trk-13) | nice | open | L | Project trackers | Known: SDK memory is off under Bun (plan §3.2 'Bun memory') |
| 84 | [TRK-14](#trk-14) | nice | open | S | Project trackers | Known: async SDK stacks keep duplicate adjacent frames (not collapsed) |
| 85 | [TRK-19](#trk-19) | nice | partial | S | Project trackers | ui-plan 'stepOf everywhere': most Parca series queries still use a 10 s step |
| 86 | [TRK-20](#trk-20) | nice | partial | S | Project trackers | Unit tests (RR §12 'partial'): call-count deltas and lab scripts still untested |
| 87 | [TRK-21](#trk-21) | nice | partial | S | Project trackers | GPL-SOURCE.md lists only 3 of the 8 eBPF programs |
| 88 | [TRK-22](#trk-22) | nice | open | S | Project trackers | Project trackers are stale and contradict each other (RR §9 'plan status tables') |
| 89 | [TRK-23](#trk-23) | nice | open | M | Project trackers | Not started (RR §12 last row): install without Docker, Go/Rust SDKs, compare time-range mode in the UI |
| 90 | [COL-8](#col-8) | nice | open | S | Collector | SIGTERM drops the current window and every pending window (no final flush) |
| 91 | [COL-9](#col-9) | nice | open | S | Collector | Kubernetes label set differs from the agent's: pod labels, region and zone are missing on prioby series |
| 92 | [COL-10](#col-10) | nice | open | S | Collector | Silent drops with no counter: Go calls of processes found between scans, ring-full events, missed hand-offs, idle futex totals |
| 93 | [COL-11](#col-11) | nice | open | S | Collector | Write path: a permanent 4xx is retried as if transient and blocks newer windows; no mTLS; compose hard-codes http:// |
| 94 | [COL-12](#col-12) | nice | partial | M | Collector | e2e has not run since the sampling rewrite and never covers the optional probes |
| 95 | [COL-13](#col-13) | nice | open | S | Collector | Nothing detects agent and collector writing different node labels |
| 96 | [COL-14](#col-14) | nice | open | S | Collector | Processes that exit before the flush lose their container label on '[not unwound]' and slow-call series |
| 97 | [UI-14](#ui-14) | nice | open | S | UI and compare | SDK page hides gRPC calls and Bun JS CPU |
| 98 | [UI-15](#ui-15) | nice | open | S | UI and compare | API and Explore docs drift from the server |
| 99 | [UI-17](#ui-17) | nice | open | M | UI and compare | Keyboard and screen-reader gaps: flame graph, sortable headers, chart range |
| 100 | [UI-18](#ui-18) | nice | open | S | UI and compare | User-supplied regular expressions run unbounded on the server |
| 101 | [SDK-7](#sdk-7) | nice | open | M | SDKs | No SDK sends its last batch when the process exits |
| 102 | [SDK-15](#sdk-15) | nice | open | S | SDKs | Call semantics differ between hooks: aiohttp counts each request twice, Node fetch stops at the headers |
| 103 | [SDK-16](#sdk-16) | nice | open | S | SDKs | Java startup line always claims 'hooks: HttpClient.send, JDBC; memory: on' |
| 104 | [SDK-17](#sdk-17) | nice | open | S | SDKs | Ruby db calls carry no operation label |
| 105 | [SDK-18](#sdk-18) | nice | open | S | SDKs | SDK docs disagree with the code and with each other |
| 106 | [OPS-12](#ops-12) | nice | partial | S | Install, release, ops | Release and versioning are manual: 8 files of pins, local builds report 'dev', :latest moves on pre-releases |
| 107 | [OPS-13](#ops-13) | nice | open | S | Install, release, ops | Ops docs contradict each other or are out of date |
| 108 | [OPS-14](#ops-14) | nice | open | S | Install, release, ops | Dependabot misses the UI base image and the SDK package manifests |
| 109 | [OPS-15](#ops-15) | nice | open | M | Install, release, ops | No install path without Docker or Kubernetes: no binary in the release, no systemd unit |
| 110 | [COV-13](#cov-13) | nice | partial | M | Coverage vs other profilers | Lock, file I/O and run-queue waits are unmeasured for Java, .NET, Rust, C and Node, and idle pools count as contention |
| 111 | [COV-15](#cov-15) | nice | open | S | Coverage vs other profilers | Python and Ruby disk accuracy in the README is a judge artifact (GIL/GVL), published without the caveat |
| 112 | [COV-17](#cov-17) | nice | partial | M | Coverage vs other profilers | Signals that traditional profilers have are missing, or reachable only in Explore |
| 113 | [CRT-7](#crt-7) | nice | open | S | Missed topics (critic) | An app's network waits include the SDK's own uploads to Parca |
| 114 | [CRT-9](#crt-9) | nice | open | S | Missed topics (critic) | No health alerts shipped for the data pipeline; SDK upload failures are not counted anywhere |
| 115 | [CRT-10](#crt-10) | nice | open | S | Missed topics (critic) | Series carry no collector version, so data before and after a collector change mixes in compare |
| 116 | [CRT-11](#crt-11) | nice | open | S | Missed topics (critic) | UI times are local hh:mm with no date and no time zone |
| 117 | [CRT-12](#crt-12) | nice | open | S | Missed topics (critic) | UI login is one shared credential for everyone, and the server logs no requests or Parca errors |

## Details by area

### Project trackers (23)

#### TRK-1
**B1 publish image: the install on main is broken against the only published image (v1.0.0); 62 commits unreleased** · blocker · partial · effort S

- **Evidence:** deploy/compose.yml:52-53 runs ghcr.io/kalyanchowdary2000/prioby:v1.0.0 with flags -lock, -fileio, -runq, -in, -chan and -gc. `git show v1.0.0:collector/main.go` defines only server, fsync, net, calls, flush, node, meta, metrics, check, ping and version. docs/quickstart.md:10 tells users to run this compose file. `git log v1.0.0..HEAD` shows 62 commits. CHANGELOG.md:3 has a large '## Unreleased' section (Bun JS CPU, overhead cut, -in, kind PID translation, the new page). deploy/kubernetes/*.yaml and the UI image are also pinned to v1.0.0. All SDK package files are still at 0.1.0.
- **Impact:** A user who follows the quick start gets a collector that exits on 'flag provided but not defined: -lock' and restarts forever (restart: unless-stopped). The page they get is the old v1.0.0 UI that docs/ui.md no longer describes, and nothing in Unreleased reaches users. CI did not catch this: check.sh:35-37 only runs `compose config -q`.
- **Fix:** Tag a new release (v1.1.0): move Unreleased into it, bump the SDK versions, and point compose.yml and the manifests at the new tag. Add a CI step that starts the published or just-built image with compose.yml's command line.
- **Verifier:** deploy/compose.yml:52-53 runs prioby:v1.0.0 with -lock/-fileio/-runq/-in/-chan/-gc. `git show v1.0.0:collector/main.go` lines 104-114 define only server, fsync, net, calls, flush, node, meta, metrics, check, ping and version, so Go's flag package exits on the first unknown flag. `git log v1.0.0..HEAD` = 62 commits, and the only tag is v1.0.0. Both k8s manifests (prioby.yaml:53, ui.yaml:35) and all SDK versions (0.1.0) match the finding. scripts/check.sh:35-37 only runs `compose config -q`. One caveat: I could not check the registry, so I am assuming the v1.0.0 tag was not re-pushed. release-readiness.md:269 still marks B1 as done.

#### TRK-2
**B2 x86_64 and LTS kernels (5.15/6.1/6.8), real-host overhead and scale: not tested** · blocker · open · effort M

- **Evidence:** release-readiness.md:270 'B2 ... open'. release-readiness.md:309 says upload volume, overhead on real servers and scale are open. docs/support.md:22: 'x86_64 builds but has not been run on a real host yet'. IMPLEMENTATION.md:174: Step 6 open. NOTES.md has no x86_64 host or 5.15/6.1/6.8 kernel run (grep found none).
- **Impact:** Most servers are x86_64 on LTS kernels. Nobody knows whether the probes load there, and the amd64 image ships untested. Newer kinds need 5.15 (-lock), 6.4 (-runq) or 6.6 (Go uprobes), and none was checked below kernel 7.0.
- **Fix:** Run `prioby -check` and tests/e2e/run.mjs on one x86_64 host per kernel (5.15, 6.1, 6.8) and on one real Kubernetes node. Record the results in NOTES and docs/support.md.
- **Verifier:** release-readiness.md:270 has B2 open, and :309 has upload volume, real-server overhead and scale open. docs/support.md:22: x86_64 'has not been run on a real host yet'. support.md:19-21 lists the newer kinds as tested on 7.0 only. IMPLEMENTATION.md:174: Step 6 open. NOTES.md has no x86_64 or LTS-kernel run; its x86 hits are build-only (line 352) or 'not tested'.

#### TRK-4
**B5 publish the SDKs: still unpublished as far as the repo shows; versions not moving** · blocker · partial · effort S

- **Evidence:** release-readiness.md:273 'B5 ... open: publishing needs the owner's registry accounts'. .github/workflows/release.yml (lines ~106-113 of its comments) needs NPM_TOKEN, a PyPI pending publisher, RUBYGEMS_OWNER, NUGET_USER, CENTRAL_USER/PASS and MAVEN_GPG_KEY set by the owner. Versions: sdk/node/package.json:3, sdk/python/pyproject.toml:3, sdk/ruby/prioby.gemspec:3 and sdk/dotnet/Prioby.csproj:12 are all 0.1.0, although Unreleased changes the SDKs. sdk/node/index.cjs:3 says `--preload @prioby/sdk` while package.json names the package `prioby`.
- **Impact:** Users must copy files out of the repo, and Java and .NET users must build with Docker. The usage line names a package that does not exist.
- **Fix:** The owner sets up the registry accounts and trusted publishers, then bumps the SDK versions with the next tag. Fix the `@prioby/sdk` comment to say `prioby`.
- **Verifier:** release-readiness.md:273 has B5 open. release.yml:106-113 needs the owner's NPM_TOKEN, PyPI pending publisher, RUBYGEMS_OWNER, NUGET_USER, CENTRAL_USER/PASS and MAVEN_GPG_KEY. All versions are 0.1.0. sdk/node/index.cjs:3 says `@prioby/sdk`, and so do docs/sdk/spec.md:24 and :29, while package.json:2 names the package `prioby`. The mismatch is therefore in the spec too, and is tied to the open owner decision on package names (RR §8). Fix both places when that decision is made. The user-facing guide docs/sdk/node.md:7 tells users to copy the file or npm-install the folder, which works.

#### TRK-5
**B14 owner decisions (section 8) and GitHub housekeeping: all still open** · blocker · open · effort S

- **Evidence:** release-readiness.md:282 'B14 ... open'. release-readiness.md:145-158 lists open decisions: name/trademark check, SDK package names, default sampling rate, off-CPU 0.1, Python memory default, JIT call counts, Rust -calls gate, Go/async Rust network, SDK spec review, public comparison, backends beyond Parca, and licensing counsel. docs/sdk/spec.md:3: 'Status: **draft for review** (2026-12-16)'. IMPLEMENTATION.md:48 B5 name check 'Open'. release-readiness.md:310: GitHub settings open. The repo root has no roadmap file.
- **Impact:** A release cannot be tagged as final, and the public comparison cannot be published, until the owner decides. If the repo or image moves from a personal account after release, users' links and pulls break.
- **Fix:** Hold one owner review that records each decision in plan.md §7 (D34 and on). Turn on private vulnerability reporting and archive ebpf.git with a pointer README.
- **Verifier:** release-readiness.md:282 has B14 open, and §8 (lines 142-157) lists every decision as open. spec.md:3 says 'draft for review'. IMPLEMENTATION.md:48 has the B5 name check open. RR:310 has GitHub settings open. The repo root has no roadmap file (checked with ls), and README/docs have no roadmap. Rating it a blocker follows RR's own B-list.

#### TRK-3
**B3 Kubernetes: works in kind now, but no real node, no Helm chart, and manifests pin an image that cannot run in kind** · important · partial · effort M

- **Evidence:** docs/kubernetes.md:7 (tested in kind on 2026-12-18) and :8 '**Not yet tested on a real node.**'. kubernetes.md:113: v1.0.0 cannot load its eBPF profiler in kind, so users must build the image themselves. deploy/kubernetes/prioby.yaml:53 uses image prioby:v1.0.0. grep 'helm' in docs/kubernetes.md, deploy/kubernetes and README.md finds nothing.
- **Impact:** Kubernetes users get manifests whose image fails on nested-PID nodes and that were never run on a real node. Teams that install through Helm have no chart.
- **Fix:** Release the PID-translation collector (TRK-1), test the DaemonSet on one real node (EKS/GKE Standard or kubeadm), and add a minimal Helm chart if users ask for one.
- **Verifier:** docs/kubernetes.md:7-9: tested in kind, 'Not yet tested on a real node', and the manifests use v1.0.0. kubernetes.md:113: v1.0.0 cannot load its profiler in kind, so users must build the image. Nothing about Helm in docs/kubernetes.md, deploy/ or README.md. Caveat: prioby.yaml:56 passes only -fsync/-net/-metrics, which v1.0.0 accepts, so on a normal (non-nested) node the manifest does not have TRK-1's flag crash. Only nested-PID clusters (kind, k3d, minikube-docker) break.

#### TRK-6
**UI compare (RR §6 'In the UI', ui-plan §3.3): page breaks on newer wait kinds; gate hard-coded to 20, not 25** · important · partial · effort S

- **Evidence:** ui/app.js comparePage: SIG has 5 entries and is indexed by position over Object.values(out.waits). tools/compare/compare.mjs:196-216 WAITS has 15 entries (Connecting, DNS, failed, streams, lock, fileio, runq, chan, GC, incoming). The row renders `r.sig[1]`, so any row past index 4 throws. Live: GET /api/compare?container=ob-frontend&a=main-bf5eb82&b=main-bf5eb82&since=15m&match= returned 13 rows for 'DNS lookups' (index 6), 1 for 'GC pauses' (13) and 15 for 'Incoming requests' (14). ui/app.js:784 hard-codes `failOver: 20` and recomputes the verdict with 20 itself instead of using out.regressions. docs/compare.md:56,92 default to 25, and compare.md:59 says a 20% gate flagged unchanged fsync code.
- **Impact:** For any app with two builds that has DNS, connect, lock, incoming or GC data, Compare builds shows 'Cannot read properties of undefined (reading '1')' instead of a verdict. When it works, the page can show regressions that CI at 25% would pass.
- **Fix:** Key the kind labels by WAITS title (or give every WAITS entry a label and colour), move the gate percentage into one constant set to 25, and render out.regressions from the server.
- **Verifier:** ui/app.js:788 has a 5-entry SIG array indexed by position (i) over Object.values(out.waits). :807 reads r.sig[1], so any row from WAITS index 5 or later throws a TypeError. tools/compare/compare.mjs:196-216 has 15 WAITS entries. I repeated the live GET /api/compare?container=ob-frontend&a=main-bf5eb82&b=main-bf5eb82&since=15m&match= and got DNS lookups (index 6)=13 rows, GC pauses (13)=1 and Incoming requests (14)=15, so the page would crash for this app. app.js:784 sends failOver:20, :799-806 recomputes the verdict at 20% and ignores out.regressions, and the footer says 'compare.mjs --fail-over 20'. docs/compare.md:56 and :92 use 25, and :59 warns that 20% flagged unchanged fsync code.

#### TRK-7
**End-to-end test and screenshots not rerun since the UI redesign and the new collector kinds; browser code has no tests** · important · partial · effort M

- **Evidence:** tests/e2e was last changed in 89fe9466 (2026-12-17). The last e2e runs are in NOTES.md:710-713 (2026-12-17). docs/img was last changed in efcf792d (2026-12-17), while ui/app.js changed in 5178521c (2026-12-19). scripts/check.sh:40 only runs `node --check` on ui/*.js. Locally, `node --test ui/server.test.mjs tools/compare/compare.test.mjs` passes 31/31, but it covers only the server.
- **Impact:** Regressions in the page (TRK-6) and in the install (TRK-1) reach main unnoticed. The screenshots in docs/ui.md show the old pages.
- **Fix:** Rerun tests/e2e/run.mjs --shots on the current tree and add a scenario that turns on -lock/-in. Add a small DOM-free test of comparePage's row building.
- **Verifier:** The last tests/e2e change is 89fe9466 (2026-12-17), docs/img is efcf792d (2026-12-17), and ui/app.js has 5 commits since then, the latest 5178521c (2026-12-19). Small correction: the newest local e2e result is tests/e2e/results/e2e-2026-12-17T13-52-37-493Z.json, later than the NOTES:713 run, but also from 12-17, before the -lock/-in/Bun/function-page work. check.sh:40 only runs `node --check` on ui/*.js. I reran `node --test ui/server.test.mjs tools/compare/compare.test.mjs`: 31/31 pass, server-side only. TRK-6 shows the gap.

#### TRK-8
**Security and privacy guide (RR §7): SECURITY.md understates what leaves the host** · important · partial · effort S

- **Evidence:** SECURITY.md:28 lists the labels as comm, pid, node, container_id, dport, container, version, namespace and pod, and says 'No SQL text, request data, arguments or payloads are read.' But collector/profile.go:345 writes `route` and `status` labels taken from HTTP request lines (-in, collector/in.go), and sdk/node/index.cjs:7 sends an `operation` label made from the SQL ('SELECT orders').
- **Impact:** Security reviewers approve the tool on a statement that is no longer true. Route paths and table names reach Parca, which has no auth on WriteRaw.
- **Fix:** List every label the collector and the SDKs send (route, status, operation, proto, reply, le, start/duration), say which flags turn them on, and note how routes are normalised (:id).
- **Verifier:** SECURITY.md:28 lists comm, pid, node, container_id, dport, container, version, namespace and pod, and says 'No SQL text, request data, arguments or payloads are read.' The code contradicts this. collector/profile.go:344-345 writes route, status and port. collector/in.go:143-176 builds the route from the HTTP request line ('METHOD /path', query dropped, ids normalised), which is request data. profile.go:330-342 also sends proto, le, start/duration and an op label. sdk/node/index.cjs:6-7 sends `operation` (e.g. 'SELECT orders'), and docs/sdk/python.md:56 says the same for Python.

#### TRK-9
**ui-plan Phase 1 'Kubernetes namespace in the key' and '— vs 0': not built** · important · open · effort M

- **Evidence:** ui/server.mjs:214 apps(): `by = ["container", "version"]`, with no namespace. ui/server.mjs:228 starts every row at netNs/netCalls/fsyncNs/fsyncCalls 0. ui-plan.md:127 and :138 call for both. grep 'namespace' in ui/app.js finds 0 hits.
- **Impact:** On Kubernetes, where the container label is the pod's container name ('app', 'server'), separate deployments merge into one row on Apps and Compare. A host with no collector shows waits of 0 instead of 'no data'.
- **Fix:** Add namespace to the apps and compare keys (and a Namespace column when present). Return null for wait fields when no collector wrote for the app's node.
- **Verifier:** ui/server.mjs:214 has `by = ["container", "version"]`, and the key at :223 is container+version only. :228 starts netNs/netCalls/fsyncNs/fsyncCalls at 0. 'namespace' has 0 hits in ui/app.js and ui/views.js. ui-plan.md:127 (namespace key) and :138 ('—' vs '0') are both marked NEW.

#### TRK-11
**Own-code scope for JS/Python/Ruby (ui-plan 'Later': match by file path): Bun app fw-server is ranked by runtime frames** · important · open · effort M

- **Evidence:** GET /api/app?container=fw-server&since=15m returned match:null, roots:[] and hot:[]. Its top CPU rows were '<anonymous>' (77%), '(native)' (66%), 'processTicksAndRejections' (65%) and 'emit'. ui/server.mjs:94-95: rootOf gives no namespace for '(kernel, C, Python, JavaScript)'. ui-plan.md:168 and :406 defer file-path matching to Later.
- **Impact:** For Node, Bun, Python, Ruby and Rust apps, the page's headline and default tables show runtime frames instead of the user's own functions, which breaks the product's main promise of naming the user's function.
- **Fix:** When the name has no namespace, match own code by file path: exclude node_modules, site-packages, gems, bun internals and '(native)'. Prefer the app's working directory from the SDK's frames.
- **Verifier:** Repeated GET /api/app?container=fw-server&since=15m: match=None, roots=[], hot=[], and the top CPU rows were processTicksAndRejections, (native), <anonymous>, emit, map and execute. Its async DB/HTTP tables also lead with <anonymous> and processTicksAndRejections. server.mjs:94-100: rootOf returns null for JavaScript and Python names. ui-plan.md:168 and :406 defer file-path matching. Caveat on impact: for the small bun-shop app, match is also null, but its own functions still rank high (CPU: (native), handleOrder, chargePayment, priceOrder). The harm is worst for framework-heavy apps like fw-server, not every Node/Bun/Python app.

#### TRK-12
**Known: network stack-walk budget is host-wide, so quiet apps get only '[not unwound]' network stacks** · important · open · effort M

- **Evidence:** collector/sample.go:14-15 `const walksPerCPU = 2` (marked as a shortcut). sample.go:56 has one stream per kind for the whole host: `netStreams = [3]*stream{newStream("net",...), "connect", "dns"}`, and waits.go:27-29 does the same for lock/fileio/runq. Live: GET /api/app?container=bun-shop&match= and container=fw-server return a 'Waits on the database and other services (network)' table whose only row is '[not unwound]'.
- **Impact:** On a busy host, a low-traffic app's network waits are counted exactly but never attributed to a function, so the one app a user is debugging may show no function at all.
- **Fix:** Give each process (or cgroup) a small floor of walks per second before the host-wide share, e.g. one guaranteed walk per series per flush.
- **Verifier:** collector/sample.go:13-15: `const walksPerCPU = 2` with a shortcut comment. sample.go:54-57: one netStreams set and one inStream for the whole host. waits.go:27-30: one host-wide stream each for lock, fileio and runq. main.go:435: time not unwound is shared among the stacks that were walked, so an app whose only stack is '[not unwound]' got no walks. Live GET /api/app for fw-server and bun-shop: the network table's only row is '[not unwound]'. For fw-server, failed calls and incoming requests also lead with '[not unwound]'.

#### TRK-15
**SDK library coverage (RR §5/§12): still missing common clients** · important · partial · effort L

- **Evidence:** sdk/node/index.cjs:12: 'shortcut: no gRPC streams, Prisma or undici.request'. grep in sdk/python/prioby/__init__.py finds 0 hits each for sqlalchemy and redis. grep in sdk/ruby/lib/prioby.rb finds 0 hits each for mysql2, redis and faraday. grep in sdk/java/src finds 0 hits each for CompletableFuture and reactor. release-readiness.md:295 lists these as missing; mysql2, ioredis, mongodb (Node) and JDBC (Java) were added since (CHANGELOG Unreleased).
- **Impact:** Apps on Prisma, SQLAlchemy async, redis-py, Faraday or reactive Java get no function-level async waits from the SDK.
- **Fix:** Add, in order of use: Prisma and undici.request (Node), SQLAlchemy async and redis-py (Python), redis and Faraday (Ruby).
- **Verifier:** The greps are right: sqlalchemy and redis have 0 hits in Python, mysql2/redis/faraday 0 in Ruby, CompletableFuture/reactor 0 in Java, and index.cjs:12 has the Prisma/undici.request shortcut. The impact is overstated, though. docs/sdk/ruby.md:42 says blocking calls are already named by the collector, and the SDK matters only under a fiber scheduler, so blocking mysql2, redis and Faraday are covered by eBPF. Likewise, docs/sdk/python.md:58 says sync redis-py and sync clients are named by the collector. SQLAlchemy async runs on asyncpg or psycopg async, which the Python SDK already hooks (__init__.py:6, python.md:48-49), so its queries are likely already timed (not verified live). Corrected claim: the real gaps are Node Prisma and undici.request, Python redis.asyncio, Ruby clients under fiber schedulers, and reactive/CompletableFuture Java. Still important for Node.

#### TRK-16
**Python SDK memory: no per-feature switch, on by default at about -28% requests** · important · open · effort S

- **Evidence:** The Python SDK reads only PRIOBY_COUNT, PRIOBY_FLUSH, PRIOBY_SDK_ENABLED, PRIOBY_SERVER, PRIOBY_SERVICE, PRIOBY_TOKEN and PRIOBY_VERSION (grep of sdk/python/prioby/__init__.py). The startup line at __init__.py:346 always prints 'memory: on'. release-readiness.md:296: 'Python −28% ... Python memory default stays an owner decision'.
- **Impact:** Python users who want only async waits pay a request-rate cost of up to about 28% and cannot turn memory off.
- **Fix:** Add PRIOBY_MEMORY=0/1 to all SDKs (the spec's switch) and default it to off in Python until the owner decides.
- **Verifier:** sdk/python/prioby/__init__.py reads only PRIOBY_COUNT, FLUSH, SDK_ENABLED, SERVER, SERVICE, TOKEN and VERSION. Line 346 always prints 'memory: on'. RR:296 has Python −28%, with the memory default left to the owner (RR §8:147). One correction to the fix: docs/sdk/spec.md defines no PRIOBY_MEMORY switch, and no SDK reads one (grep found none), so this means adding a new spec option, not implementing an existing one.

#### TRK-17
**Collector I/O kinds still missing (RR §4): Unix-socket DBs, inbound HTTPS/HTTP2/gRPC, gRPC over TLS, pipelined Redis** · important · partial · effort L

- **Evidence:** collector/bpf/net.bpf.c:365-509 attaches only tcp_sendmsg, udp_sendmsg, tcp_v4_connect, tcp_set_state, tcp_recvmsg and tcp_close (no Unix sockets). docs/support.md and docs/numbers.md never mention Unix sockets (grep). docs/numbers.md:45 says incoming HTTPS, HTTP/2 and gRPC are 'Not seen'. IMPLEMENTATION.md:261 'Open: gRPC streams, gRPC over TLS, Go PIE executables, pipelined Redis' (Go PIE and streams are fixed per CHANGELOG).
- **Impact:** Postgres, MySQL or Redis reached over a socket path, which is common with sidecars and the same host, shows no wait at all, and the docs do not say so.
- **Fix:** First document Unix sockets as not seen in docs/support.md. Then add unix_stream_sendmsg/recvmsg rounds keyed like the TCP ones.
- **Verifier:** collector/bpf/net.bpf.c attaches tcp_sendmsg:365, udp_sendmsg:407, tcp_v4_connect:443, tcp_set_state:457, tcp_recvmsg:479/490, tcp_close:509 and futex_wake_mark:336, and no unix_stream hooks. in.bpf.c is TCP only. No user doc (docs/*.md, docs/sdk/*.md) mentions Unix-socket databases. Only release-readiness.md:80 lists them as a gap. numbers.md:45 and support.md:64 say incoming HTTPS, HTTP/2 and gRPC are not seen. IMPLEMENTATION.md:261 lists the open items. Pipelined Redis is at least documented (numbers.md:41).

#### TRK-18
**Runtime versions and frameworks (RR §4): Alpine/musl and other Ruby builds not named; real frameworks untested** · important · partial · effort M

- **Evidence:** CHANGELOG.md Unreleased: 'Alpine (musl) Python images stay unnamed.' plan.md §3.1: the Ruby fix is an offset patch for 'Ruby 3.3 arm64' (third_party ruby.go:1682). release-readiness.md:82-84: frameworks and other runtime versions untested. No newer status line exists.
- **Impact:** Users on Alpine images, which are very common, or on Ruby other than 3.3 arm64 may see unnamed frames.
- **Fix:** Add an Alpine Python and a Ruby 3.2/3.4 x86_64 lab target to the judge, and list the tested runtime versions in docs/support.md.
- **Verifier:** CHANGELOG.md:14: 'Alpine (musl) Python images stay unnamed.' support.md:66: Python on Alpine keeps native frames only. release-readiness.md:82-84: real frameworks untested, one runtime version each on glibc Debian, and Ruby names verified on 3.3 arm64 only. NOTES:350: Ruby 3.3 amd64 and other versions not measured. Caveat: the musl limit is at least documented in support.md:66, though only in the lock/fileio paragraph.

#### TRK-10
**ui-plan Phases 1-2: most elements not built, and the plan still says 'nothing built'** · nice · partial · effort L

- **Evidence:** These ui-plan features have 0 grep hits in ui/: 'Parca has data from' / `first` field (coverage line), 'Getting started' checklist, health strip, 'Reproduce', aFrom/aTo (compare by time ranges), regressionRows, compare.mjs --page, 'vs previous', netUnjoined, 'Show as table', aria-live and 'Copy link'. The dragged range is a JS variable, not in the URL (ui/app.js:9 `let custom`). The whole page blanks to 'Loading…' on every route (app.js:859). The SDK page has no gRPC column (app.js sdk()). Apps rows exist only for containers with agent CPU (server.mjs:226-236), and Apps totals leave out SDK and lock/fileio/in waits. ui-plan.md:3: 'Status: plan only ... Nothing here is built yet.'
- **Impact:** Users see zeros and empty tables with no cause, cannot share a dragged range, and cannot compare two time ranges of one build. Apps with only SDK data are invisible on Apps.
- **Fix:** Re-baseline ui-plan.md against the redesigned page and drop what the redesign replaced. Then build, in this order: the coverage line (`first`), URL state for the range, compare time-range mode, and SDK waits in Apps.
- **Verifier:** 0 hits in ui/app.js, views.js, server.mjs and index.html for 'Parca has data from', 'Getting started', 'Reproduce', aFrom, regressionRows, 'vs previous', netUnjoined, 'Show as table', aria-live and 'Copy link'. compare.mjs has no --page. app.js:9 has `let custom = null` and no URL state. app.js:858 replaces #main with 'Loading…' on every non-silent route. The SDK page (app.js:813-823) has DB and HTTP columns but no gRPC column. server.mjs:226-236 creates Apps rows only from agent CPU series. ui-plan.md:3 still says 'Nothing here is built yet'. Small caveat: a Health page exists (app.js:825-831), just not a health strip on Apps.

#### TRK-13
**Known: SDK memory is off under Bun (plan §3.2 'Bun memory')** · nice · open · effort L

- **Evidence:** sdk/node/index.cjs:294-301: HeapProfiler.startSampling is tried and memory stays 'off' under Bun. sdk/node/index.cjs:3 says '(no memory under Bun)'. The Bun row of docs/support.md shows Memory 'none'. plan.md §3.2 and release-readiness.md:105.
- **Impact:** Bun users get no memory-by-function view. Bun is the runtime of the lab's own fw-server.
- **Fix:** Look into bun:jsc heap statistics or a periodic Bun.generateHeapSnapshot diff (by type, not by stack) as an opt-in. Otherwise keep it documented as a gap.
- **Verifier:** sdk/node/index.cjs:293-301: under Bun, HeapProfiler.startSampling errors and memory is announced off. index.cjs:3 says 'no memory under Bun'. support.md:48: the Bun row has Memory 'none'. spec.md:85 says the same. plan.md:136, and D23 at plan.md:332/928, mark Bun memory as 'no layer planned', so this is a deliberate, documented gap and not an unfinished item.

#### TRK-14
**Known: async SDK stacks keep duplicate adjacent frames (not collapsed)** · nice · open · effort S

- **Evidence:** GET /api/flame?query=prioby_async:async_wait:nanoseconds:calls:count:delta{}&since=6h has parent→child nodes with the same name: '<anonymous>' under '<anonymous>' (35.6 s). In this 6 h window I did not see the reported 'handleOrder < handleOrder' case. grep in sdk/node/index.cjs finds no collapse or dedupe of repeated frames.
- **Impact:** Flame graphs and caller lists show a function calling itself, and per-function totals can double-count self-recursion that is really one async hop.
- **Fix:** In the SDK's stack capture, drop a frame identical to its parent (same name, file and line) when it comes from the async continuation join.
- **Verifier:** The evidence does not show the bug. I repeated GET /api/flame?query=prioby_async:...{}&since=6h. Every same-name parent→child pair is a different anonymous closure at different lines, and some are in different files: rollouts.routes.ts line 405→247/244→250, drizzle session.js 32/37→42, restate context_impl.js 176→177, plus pairs across files such as session.js→[native code]→instrument-db-otel.ts. These are real nested frames that share the name '<anonymous>', not one async hop shown twice. bun-shop's async flame over 1h (container_id query) is handleOrder(app.ts:10)→chargePayment(app.ts:7), with no duplicate. The 'handleOrder < handleOrder' case is not recorded anywhere in docs/, CHANGELOG or sdk/node (grep), and I could not reproduce it. Corrected claim: an unconfirmed known item with no current repro and no doc. The real nice-to-have it exposes is that different anonymous functions merge by name only, and the fix should key on name+file+line. Severity stays nice.

#### TRK-19
**ui-plan 'stepOf everywhere': most Parca series queries still use a 10 s step** · nice · partial · effort S

- **Evidence:** tools/compare/compare.mjs:173 series() defaults to step '10s', and labelValues (compare.mjs:182, used by /api/app and /api/compare) passes no step. ui/server.mjs:157, 281, 294, 308, 331, 381 and 403 call p.series without a step. Only chart (:166) and apps (:214) use stepOf.
- **Impact:** 7-day ranges ask Parca for about 60k points per series on app, compare, hosts, sdk, latency and slow. That is slow, and on a long-lived Parca it may load the server or time out.
- **Fix:** Pass `${stepOf(r)}s` to every series() call, and to labelValues through collect().
- **Verifier:** compare.mjs:173 series() defaults to step '10s', and labelValues at :182-186 passes no step. server.mjs calls p.series without a step at :157, 281, 294, 308, 331, 381 and 403. Only :166 (chart) and :214-221 (apps) use stepOf (:55). Caveat: totals do not depend on the step. Some calls may keep 10s on purpose for an exact 'last' timestamp (ui-plan's 'Last data'), so check each call before changing it.

#### TRK-20
**Unit tests (RR §12 'partial'): call-count deltas and lab scripts still untested** · nice · partial · effort S

- **Evidence:** collector/calls_test.go has only TestSymbolMatches (line 5), with no delta test. lab/tool-matrix has no *.test.* files. release-readiness.md:307 lists the same as left.
- **Impact:** A bug in -calls deltas would skew CPU per call in compare and in the CI gate without any test failing.
- **Fix:** Add a table test for the calls delta and reset logic in calls.go.
- **Verifier:** collector/calls_test.go has only TestSymbolMatches (line 5). No other collector/*_test.go references callKey, callCounter or the delta logic. The delta and eviction-reset code at calls.go:154-155 (`d := n - c.last[k]`, `if n < c.last[k]`) is untested. lab/tool-matrix has no *.test.* files. RR:307 says the same.

#### TRK-21
**GPL-SOURCE.md lists only 3 of the 8 eBPF programs** · nice · partial · effort S

- **Evidence:** GPL-SOURCE.md:7 names fsync.bpf.c, net.bpf.c and calls.bpf.c. collector/bpf also holds grpc.bpf.c, in.bpf.c, lock.bpf.c, fileio.bpf.c and runq.bpf.c, plus sample.h, sock.h and waits.h. All carry SPDX GPL headers and SEC("license").
- **Impact:** The GPL source pointer that ships in the image's /licenses is incomplete. The folder link covers the files, but the list misleads.
- **Fix:** List every .bpf.c and .h file, or just point at collector/bpf/ as a whole.
- **Verifier:** GPL-SOURCE.md:7 names only fsync.bpf.c, net.bpf.c and calls.bpf.c (plus vmlinux.h). collector/bpf also holds grpc.bpf.c, in.bpf.c, lock.bpf.c, fileio.bpf.c, runq.bpf.c, sample.h, sock.h and waits.h (ls). The build line names only probes.go and calls.go, although in.go:21 also has its own go:generate.

#### TRK-22
**Project trackers are stale and contradict each other (RR §9 'plan status tables')** · nice · open · effort S

- **Evidence:** release-readiness.md, plan.md and IMPLEMENTATION.md were last changed in 2e9fcbfd (2026-12-17), and ui-plan.md in a1915bf7 (2026-12-17), before about 60 commits. plan.md §13 still says P1 'To do', P4 'Half done' and P10 'To do', while IMPLEMENTATION.md marks Steps 2, 3 and 5 done. plan.md §4.4 still says 'The collector does not check the version' and 'WriteRaw has no auth (writer.go:15)', despite -check and PRIOBY_TOKEN. release-readiness.md:271 says the profiler does not load in kind, which docs/kubernetes.md:7 contradicts. ui-plan.md:3 says 'Nothing here is built yet'. None of them mention -lock/-fileio/-runq/-in, the overhead cut or Bun JS CPU.
- **Impact:** Anyone planning from these files, including the owner, works from the wrong list of what is done and what is open.
- **Fix:** Update release-readiness §12, plan §4.4/§13 and the ui-plan status line in one pass, and add the Unreleased work as Steps 25+.
- **Verifier:** release-readiness.md, plan.md and IMPLEMENTATION.md were last changed in 2e9fcbfd (2026-12-17 18:49), with 59 commits since. ui-plan.md was last changed in a1915bf7 (12-17). NOTES.md is newer (ee004368, 12-18). plan.md:905/908/914 still say P1 'To do', P4 'Half done' and P10 'To do'. plan.md:235 still says 'The collector does not check the version', and :246 'WriteRaw has no auth (writer.go:15)'. RR:271 says the profiler does not load in kind, which kubernetes.md:7 contradicts. grep for -lock, -fileio, -runq, prioby_cpu or bun:jsc gives 0 hits in all four tracker files.

#### TRK-23
**Not started (RR §12 last row): install without Docker, Go/Rust SDKs, compare time-range mode in the UI** · nice · open · effort M

- **Evidence:** release-readiness.md:311 marks these 'not started'. grep 'systemd' in docs/*.md finds nothing, and grep 'aFrom' in ui/ finds nothing. plan.md §3.2 (D23): no Go or Rust SDK, so async Rust network and other Go TCP stay app-level only (docs/support.md Go/Rust rows).
- **Impact:** Hosts without Docker and async Rust services have no supported path to function-level waits.
- **Fix:** Leave these for after v1.1. If needed, the smallest piece is a systemd unit that wraps the static binary with the six capabilities.
- **Verifier:** release-readiness.md:311 marks install without Docker, Helm, UI compare, Go/Rust SDKs and other I/O kinds as 'not started'. 'systemd' appears only in docs/project/release-readiness.md and plan.md, not in user docs or deploy/. aFrom has 0 hits in ui/. plan.md:332 (D23): no Go or Rust SDK planned. Note: 'UI compare' on that row is out of date, since the UI has a compare page (app.js:784) by build but not by time range.

### Collector (14)

#### COL-1
**deploy/compose.yml on main passes flags the pinned v1.0.0 image does not have, so the collector exits at start** · blocker · open · effort S

- **Evidence:** deploy/compose.yml:52 pins ghcr.io/kalyanchowdary2000/prioby:v1.0.0. deploy/compose.yml:53 passes -lock=, -fileio=, -runq=, -in=, -chan= and -gc=. `git show v1.0.0:collector/main.go` defines only -server, -fsync, -net, -calls, -flush, -node, -meta, -metrics, -check, -ping and -version (lines 104-114). Go's flag package exits with code 2 on an unknown flag. docs/install.md:25 tells users to run `docker compose -f deploy/compose.yml --profile parca up -d` from a checkout. 62 commits sit between v1.0.0 and HEAD, and every CHANGELOG entry is still under 'Unreleased'. deploy/kubernetes/prioby.yaml:54 already warns that these flags are 'newer than v1.0.0'; compose.yml does not.
- **Impact:** Anyone who clones main and follows the quick start gets a collector that restarts in a loop with 'flag provided but not defined: -lock' and never sends a wait profile. The e2e test misses this because it always adds compose.build.yml.
- **Fix:** Tag and publish v1.1.0 from HEAD and bump the image pins in compose.yml and the k8s manifests. Or, until then, remove the new flags from compose.yml on main. Add a CI check that runs the pinned image with the compose command and `-version`.
- **Verifier:** deploy/compose.yml:52 pins prioby:v1.0.0 and line 53 passes -lock/-fileio/-runq/-in/-chan/-gc. `git show v1.0.0:collector/main.go` defines only server, fsync, net, calls, flush, node, meta, metrics, check, ping and version, and it uses the default flag.Parse (ExitOnError, so an unknown flag exits 2). There is only one tag (v1.0.0), and `git log v1.0.0..HEAD` has 62 commits. CHANGELOG.md:3 is still 'Unreleased'. docs/install.md:20-25 tells users to run the command from a checkout. deploy/kubernetes/prioby.yaml:54 warns about the flags; compose does not. Caveat: users who download the release assets (release.yml:100 attaches the compose.yml from the tag) get a matching file. Only the checkout path, which install.md presents first, is broken.

#### COL-2
**Stack-walk budget is shared by the whole host, so quiet apps get only '[not unwound]' network stacks** · important · open · effort M

- **Evidence:** collector/sample.go:16 sets walksPerCPU = 2. sample.go:56 has one coin per stream (net/connect/dns) for the whole host. sample.go:62-69 moves that one shift from the host-wide walk rate. bpf/sample.h:45-48 draws every process's coin from the same cfg[i]. profile.go:204-212: a series with no walked event in the window goes under notUnwound. Live: GET /api/app?container=fw-webapp&since=15m returns network waits = only [{fn:'[not unwound]', calls:231, ns:10066424252}]. fw-platform-permify, fireweaveai-dev-container (64 calls, 1577 s) and ob-productcatalogservice (87 of 178 calls) also have '[not unwound]' rows. Busy neighbours (ob-frontend 142807 calls, bun-shop 39376) use up the budget.
- **Impact:** On a shared host, the apps a user most often opens to debug (low-traffic services) show no function for their network time, only '[not unwound]'. Totals stay correct, but the 'which function waits' answer is missing.
- **Fix:** Guarantee each PID a minimum: for example, always unwind a PID's first k rounds per window (an LRU per-PID counter in BPF reset by the collector each flush), or key the coin shift per PID or cgroup instead of per stream.
- **Verifier:** sample.go:16 has walksPerCPU=2. sample.go:56 has one stream each for net, connect and dns. tickStreams (sample.go:61-72) moves each stream's shift from a host-wide budget. bpf/sample.h coin_bits draws from cfg[i] with no per-PID term. In profile.go:204-212, a rest series with no walked cell goes to notUnwound. Re-ran GET /api/app?container=fw-webapp&since=15m: network waits = only [{fn:'[not unwound]', calls:236, ns:11672555003}]. Incoming requests also show '[not unwound]' at 11.76 s. This matches the known open item.

#### COL-3
**Network rounds whose two halves never join are dropped, including their time, so 'exact totals' is broken** · important · open · effort S

- **Evidence:** collector/join.go:134-138: expire() deletes pending halves older than 2 min and only counts them (j.dropped++). A duration half that never meets its stack is not added to agg.addRest. main.go:495 acknowledges that rounds longer than 2 min lose their stack. bpf/net.bpf.c:265 says a lost ring event is 'counted as a drop in user space by missing ids', but join.go has no gap detection, and an ID_NOSTACK round lost to a full ring is not counted anywhere. Live GET /api/hosts: collector status netUnjoined=45886 against traces=2158398. CHANGELOG 'Unreleased' says 'counts and summed times stay exact'.
- **Impact:** Network time and call counts are undercounted by the unjoined rounds (tens of thousands in the lab), most of all for long-polls and rounds open over 2 min, which are the slow calls users look for. The docs claim exactness.
- **Fix:** In expire(), return expired halves that have a duration and add them through r.net.addRest (or r.in.addRest), so their time is shared or shown as '[not unwound]'. Add a ring-drop counter (bpf_ringbuf_reserve failure into a per-CPU array) to /metrics. Fix the misleading comment.
- **Verifier:** join.go:126-140: expire() deletes pending halves older than ttl and only increments j.dropped. main.go:494 uses a 2-minute ttl and says so in a comment. main.go:83 (onDur) puts a sampled round's duration into the joiner. If its stack never arrives, or arrives more than 2 min earlier for a long round, the duration and its coin claim are lost and never reach addRest. net.bpf.c:265 claims ring-full losses are 'counted by missing ids', but nothing detects gaps, and ID_NOSTACK rounds lost to a full ring are not counted at all. Live /api/hosts: netUnjoined=46067, traces=2170791. Caveat: the unjoined counter mixes stack-only halves (no time to recover: duration lost or round still open) with duration-only halves (time lost). Only the second kind can be fixed with addRest, so the counter overstates the time lost. The CHANGELOG:6 claim 'counts and summed times stay exact' still does not hold for these rounds.

#### COL-4
**One optional probe failing to load stops the whole collector; -check does not test the kernel minimums for -lock and -runq** · important · open · effort S

- **Evidence:** collector/main.go:401-405: any trc.Enable error does `return 1`, which also takes down -fsync and -net. docs/support.md:20 says -lock needs 5.15 (bpf_task_pt_regs in bpf/lock.bpf.c go_runtime) and -runq needs 6.4 (task storage from a kprobe, bpf/runq.bpf.c:15-20,38). check.go:75-76 checks only >= 5.10 and check.go:117 only schedstat. Nothing checks 5.15 or 6.4 before loading.
- **Impact:** On Ubuntu 22.04 (5.15) or Debian 12 (6.1), turning on -runq (or -lock on 5.10) makes the collector exit 1 in a restart loop, and the user loses the default network and disk data too. -check reports the host as ready.
- **Fix:** Log and skip a probe that fails to enable (as is already done for optional hooks and for grpc/-calls), and report it in /status. Add -check lines for 5.15 (-lock) and 6.4 (-runq).
- **Verifier:** main.go:401-405: any trc.Enable failure logs and does `return 1`. main.go:381-386: an error from runqProbe() also returns 1, which takes down -fsync and -net too. check.go:75-76 checks only kernel >= 5.10, and check.go:117-118 checks only /proc/self/schedstat for -runq. docs/support.md:20 says -lock needs 5.15 and -runq needs 6.4. No check covers 5.15 or 6.4.

#### COL-5
**x86_64 and LTS kernels never run; BPF programs are never loaded in CI** · important · open · effort M

- **Evidence:** check.go:106-107 warns 'tested on arm64 only; amd64 builds but has not been run on a real host yet'. docs/project/release-readiness.md:270 lists B2 'x86_64 and LTS kernels' as 🔴 open. The live /api/hosts check shows kernel 7.0.14-linuxkit arm64. ci.yml runs only `scripts/check.sh collector` (docker build + go test). No *_test.go loads a BPF object (grep for NewCollection/loadX in tests: none). bpf/sock.h:22-23 and bpf/runq.bpf.c:22 note that the x86 vmlinux.h comes from a kernel without netns and with an empty sched_info (local CO-RE views), which has never been checked on a real x86 kernel. tests/e2e is not in CI.
- **Impact:** Most production hosts are x86_64 on 5.15, 6.1 or 6.8. Verifier rejections or CO-RE relocation failures there would only show up at a user's site, and the published amd64 image is unverified.
- **Fix:** Add a CI job that loads every BPF object with the verifier on several kernels (for example cilium/little-vm-helper or vimto with 5.15, 6.1, 6.8 on amd64 and arm64). Run tests/e2e once on a real x86 host.
- **Verifier:** check.go:106-107 has the 'tested on arm64 only' warning. release-readiness.md:270 lists B2 as open, and line 269 says amd64 was published before B2. ci.yml runs only `scripts/check.sh collector|sdks|config`; e2e is not in CI. No collector/*_test.go references NewCollection/LoadCollection/ebpf.Load. The CO-RE local views for the x86 header are at bpf/sock.h:22-23 and bpf/runq.bpf.c:22. Live host: kernel 7.0.14-linuxkit arm64.

#### COL-6
**kretprobes on tcp_recvmsg and vfs_fsync_range use the kernel's default maxactive** · important · open · effort S

- **Evidence:** collector/probes.go:163-167 attaches tcp_recvmsg with link.Kretprobe(sym, prg, nil), and probes.go:94 attaches vfs_fsync_range with nil options (the udp recv kretprobes at probes.go:187-190 too). waits.go:94-96 explains why the wait probes set RetprobeMaxActive 4096: 'the default limit (2 per CPU) of returns in flight would lose most of them'. In net.bpf.c:490-504, recv_exit is what sets r->last. If it is missed, net.bpf.c:396-402 treats the next send as part of the same round.
- **Impact:** Apps with more threads blocked in recv or fsync than about 2 per CPU (thread-per-request Java/JDBC, Ruby, sync Python, busy databases) lose kretprobes without any sign. Rounds then merge across requests (inflated latency, fewer calls) and fsyncs are lost. Not seen in tests: the e2e apps are Go and Node, whose non-blocking sockets rarely sleep in recv.
- **Fix:** Pass &link.KprobeOptions{RetprobeMaxActive: 4096, TraceFSPrefix: tracefsGroup} for these kretprobes too. Always call removeStaleKprobes (main.go:394-396 runs it only for waits and -in).
- **Verifier:** probes.go:98 attaches the vfs_fsync_range kretprobe with nil options. probes.go:163-167 attaches tcp_recvmsg with nil, and the udp/udpv6 recv kretprobes in the optional loop also use nil. waits.go:94-96 and in.go:66 pass RetprobeMaxActive 4096 with a comment explaining why. net.bpf.c:493-505: recv_exit sets r->last. Without it, the send path at net.bpf.c:396-402 keeps adding to the same round ('more sends inside the same round'), so rounds merge. A stale rsk[tid] entry also stays behind. Caveat: the impact is inferred from code and not observed.

#### COL-7
**Agent stops sending CPU data for 4-10 min after each collector redeploy; not explained or documented** · important · open · effort M

- **Evidence:** User memory lab-pitfalls.md (2026-12-18): 'After every collector redeploy, the Parca agent stopped sending CPU data for 4–10 min ... while uploading the new binary's debuginfo. Fix: docker restart prioby-ob-parca-agent-1'. Nothing in docs/ or CHANGELOG.md mentions it (grep for redeploy, 'agent stopped' and 'stops sending' finds only unrelated lines). Dockerfile:18 builds /prioby with -trimpath and no -s -w, so it is a new, full-DWARF build ID on every build. Root cause not established in the repo.
- **Impact:** Each collector upgrade or restart blanks every app's CPU data for minutes. The UI shows apps as idle, which looks like Prioby broke the agent.
- **Fix:** Reproduce and find the cause: the agent's debuginfo upload of the collector binary, or a shared tracer/BPF interaction. Meanwhile, document the symptom and workaround in install.md troubleshooting, and consider excluding the collector's own process from the agent or shipping a stripped binary.
- **Verifier:** Corrected evidence: the build line is collector/Dockerfile:18 (there is no top-level Dockerfile). It uses -trimpath with no -s -w, as stated. The only evidence for the stall is the lab memory note lab-pitfalls.md (2026-12-18): 4-10 min without CPU data after each collector redeploy, cleared by restarting the agent. The debuginfo-upload cause in that note is an explanation, not a verified one. A grep of docs/ and CHANGELOG.md finds no troubleshooting entry. Related: NOTES.md:405 records a different agent-restart issue with Java frames. The gap (undocumented and not root-caused) is real. The impact on users is extrapolated from one lab, so treat the severity as important pending a reproduction.

#### COL-8
**SIGTERM drops the current window and every pending window (no final flush)** · nice · open · effort S

- **Evidence:** collector/main.go:491-493: the flush goroutine returns on ctx.Done without flushing. main.go:547-548 returns 0 at once. sender.pending (writer.go:88, up to 30 windows kept while Parca was down) is in memory only.
- **Impact:** Every restart, rolling update or redeploy loses up to 10 s of waits per node. If Parca was down at the time, it loses up to 5 min of buffered windows.
- **Fix:** On ctx.Done, do one last flush and snd.send with a short timeout (for example 5 s) before returning.
- **Verifier:** main.go:491-493 returns from the flush goroutine on ctx.Done without a last flush or send. main.go:547-548 returns 0 at once. sender.pending (writer.go:88-90) lives only in memory, capped by max:30 (main.go:485).

#### COL-9
**Kubernetes label set differs from the agent's: pod labels, region and zone are missing on prioby series** · nice · open · effort S

- **Evidence:** deploy/kubernetes/parca-agent-config.yaml gives the agent namespace, pod, container, container_id, version, arch, kernel_version, region, zone, container_image, and a labelmap of every pod label (__meta_kubernetes_pod_label_(.+)). collector/meta.go:152-155 adds only namespace, pod, container and version.
- **Impact:** A Kubernetes user who filters by a pod label (for example {app="shop"}) or by zone sees the agent's CPU but none of Prioby's waits. Compare and the UI join only on container_id, version and container.
- **Fix:** In kubeSource.list, copy the pod's labels (sanitized like Prometheus labelmap, with the same labeldrop list) and the node's topology region and zone.
- **Verifier:** deploy/kubernetes/parca-agent-config.yaml sets region and zone (lines 31-35), container_image (29), and labelmap __meta_kubernetes_pod_label_(.+) with a labeldrop (42-46). collector/meta.go:152-155 sets only namespace, pod, container and version (from app.kubernetes.io/version).

#### COL-10
**Silent drops with no counter: Go calls of processes found between scans, ring-full events, missed hand-offs, idle futex totals** · nice · open · effort S

- **Evidence:** grpc.go read(): `p, ok := g.proc(c.Pid); if !ok { return }`, with no counter. The probe attaches only at scan() (startup and each flush, main.go:510-512), so a new Go process is not timed for up to one flush. grpc.bpf.c:187,198 ignore bpf_ringbuf_output errors. metrics.go:21-33 exports only traces, net_unjoined, writes and windows. inj.unjoined, handoffs/missed and stream shifts appear only in log lines (main.go:515-521).
- **Impact:** Operators cannot tell from /metrics or the Health page when data is being lost or how hard sampling is working (stream shift), so accuracy problems are invisible.
- **Fix:** Add counters for in_unjoined, grpc unknown-pid drops, ring reserve failures (a per-CPU BPF counter), handoff missed, and the current shift per stream to /metrics and /status.
- **Verifier:** One part of the evidence is wrong. grpcProbe.proc (grpc.go:442-467) resolves a new PID of an already-scanned executable lazily, so Go processes started between scans are not dropped in read(). The !ok return at grpc.go:405-407 hits only exited processes, unknown exes or a failed PIE bias lookup. A new binary is simply not probed until the next scan (up to one flush); that is a coverage delay, not a silent drop. The rest holds: grpc.bpf.c:187,198 ignore bpf_ringbuf_output results, and net.bpf.c:263-265 and in.bpf.c:104 have no failure counter. metrics.go:27-34 exports only build_info, traces, net_unjoined, series_written, write_errors, windows_dropped, pending_windows and last_write. in_unjoined, hand-offs/missed, idle futex drops and stream shifts appear only in logs (main.go:513-526).

#### COL-11
**Write path: a permanent 4xx is retried as if transient and blocks newer windows; no mTLS; compose hard-codes http://** · nice · open · effort S

- **Evidence:** writer.go:96-101: any writeRaw error keeps the window at the head of the queue and stops (`break`). 4xx (bad request, too large) is not told apart from 5xx or network errors, so newer windows wait until max=30 pushes the head out (writer.go:107-111). writer.go:71 uses http.DefaultClient: only system CAs, SSL_CERT_FILE and a bearer token, no client certificate. deploy/compose.yml:53 builds the server as "http://${PARCA}", and the agent uses --remote-store-insecure (compose.yml:36).
- **Impact:** One rejected window delays all data by up to 5 min and then drops 30 windows. Users with a TLS or mTLS Parca must edit the compose file.
- **Fix:** Drop (and count) a window on a 4xx other than 408/429. Add -tls-cert/-tls-key/-tls-ca flags or env. Make the scheme an env var in compose (PARCA_URL).
- **Verifier:** writer.go:96-101: any writeRaw error, including a 4xx (writer.go:76-79 returns all non-200 alike), keeps the head window and breaks. Newer windows wait until max pushes the head out (writer.go:107-111). writer.go:71 uses http.DefaultClient, with no client certificate support. compose.yml:53 hard-codes http://${PARCA}, and the agent uses --remote-store-insecure (compose.yml:36). Caveat: no 4xx from writeraw has been observed in practice.

#### COL-12
**e2e has not run since the sampling rewrite and never covers the optional probes** · nice · partial · effort M

- **Evidence:** The latest local tests/e2e/results file is e2e-2026-12-17T13-52-37-493Z.json (15 pass). The budgeted-sampling commits (3d38b6fa, collector/sample.go) are from 2026-12-19. tests/e2e/run.mjs has no PRIOBY_LOCK/FILEIO/RUNQ/IN/CHAN/GC or prioby_lock/prioby_in/prioby_runq/prioby_chan reference (grep: none). Pure-Go tests exist for share/spread/nextShift/claims (sample_test.go), but ReportTraceEvent dispatch (main.go:132-176) and the grpc onCall switch (main.go:433-457) have no test.
- **Impact:** Accuracy limits such as S4 (within 15%) and S5 (within 2%) are not re-checked after stack walks became sampled. -lock, -fileio, -runq, -in, -chan and -gc reach users without an end-to-end check.
- **Fix:** Re-run tests/e2e on HEAD and add scenarios that turn on each optional flag with one known wait per kind. Add a unit test feeding fake TraceEventMeta through ReportTraceEvent.
- **Verifier:** The newest tests/e2e/results file is e2e-2026-12-17T13-52-37-493Z.json. Commit 3d38b6fa (budgeted walks) is dated 2026-12-19, and `git log -- collector/sample.go` shows it as the latest change. tests/e2e/*.mjs has no PRIOBY_LOCK/FILEIO/RUNQ/IN/CHAN/GC or -lock/-runq references. No collector *_test.go references ReportTraceEvent (main.go:132) or the grpc onCall switch. Status partial is correct, since sample_test.go exists.

#### COL-13
**Nothing detects agent and collector writing different node labels** · nice · open · effort S

- **Evidence:** Live GET /api/hosts: the collector status has node="docker-host"; nodes = [{node:"docker-host", agent:0, collector:...}, {node:"ob-node", agent:..., collector:0}]. The lab collector and agent disagree. docs/existing-parca.md:41 only asks users to set the same NODE_NAME. main.go:216-222 falls back to the hostname, which inside a container is the container ID.
- **Impact:** Per-node views split one host into two half-empty nodes, and the Health page shows each as missing a component without saying why.
- **Fix:** Have the UI's Health page (or prioby -check) flag a collector node with no agent data and an agent node with no collector data, and suggest NODE_NAME. Also fix the lab's NODE_NAME.
- **Verifier:** Live GET /api/hosts: collector node 'docker-host'; nodes = [{docker-host, agent:0, collector:...}, {ob-node, agent:..., collector:0}]. The Health page (ui/app.js:833-837) renders each node independently. Its hint for the missing agent is 'Is the parca-agent container running?' and for the missing collector 'Send some traffic', with nothing about a NODE_NAME mismatch. Caveat: the default compose.yml sets NODE_NAME:-docker-host for both the agent (line 33) and the collector (line 55), so the split comes from lab config. The missing detection is still a real gap.

#### COL-14
**Processes that exit before the flush lose their container label on '[not unwound]' and slow-call series** · nice · open · effort S

- **Evidence:** profile.go:206-209 and 395-397 resolve Comm and Container at flush time with procKey (calls.go:168-171: /proc/<pid>/comm and cgroup). For a PID that has exited, both come back empty, so the series is written without container_id and the meta labels (meta.go:223 is keyed on container_id).
- **Impact:** Short-lived workers, cron jobs and processes that crashed lose their unsampled time from the app's page; it is written with no container.
- **Fix:** Cache procKey per PID when the first event of a PID arrives (rest keys already carry the PID), and use that cache at flush.
- **Verifier:** profile.go:206-209 (rest to notUnwound) and profile.go:395-397 (slow calls not unwound) call procKey at flush. procKey (calls.go:166-171) reads /proc/<pid>/comm and process meta, which come back empty for an exited PID. addLabels (main.go/meta.go area) adds container labels via mc.labels(container_id), so such series get no container_id and drop off the app page. calls.go also builds its keys with procKey(k.PID) at flush.

### UI and compare (18)

#### UI-1
**Compare page crashes for any app whose waits go past the first 5 kinds (connects, DNS, failed calls, locks, incoming requests)** · blocker · open · effort S

- **Evidence:** ui/app.js:788 SIG has 5 entries [Network, Disk, DB, HTTP, gRPC]; app.js:789-791 sets rows.sig = SIG[i] for every entry of out.waits, which has all 15 WAITS titles (tools/compare/compare.mjs:261-270, 196-217); app.js:807 reads r.sig[1], which is a TypeError when sig is undefined. Live apps have rows at index 5 and above: demo-store hot list includes 'Connecting (TCP connect) | main.chargePayment' and fw-server has Connecting, DNS and Failed-call rows (/api/app?container=fw-server&since=15m&match=auto). Not caught in the lab because no app there has two builds (/api/apps: every container has one version).
- **Impact:** Compare builds is in the main menu. For nearly every real networked app it shows 'Cannot read properties of undefined (reading '1')' and no verdict.
- **Fix:** Build the label and colour from KIND_LABEL/SIGNALS by WAITS title (or skip kinds with no SIGNALS entry, such as GC and incoming requests) instead of the 5-entry SIG array.
- **Verifier:** ui/app.js:788 SIG has 5 entries; app.js:789-791 sets sig: SIG[i] for every out.waits list; app.js:807 reads r.sig[1]. WAITS has 15 titles (compare.mjs:196-217). Live GET /api/compare?container=fw-server&a=1.3.14-slim&b=1.3.14-slim&match=auto&since=15m returned rows at index 5 (Connecting, 12), 6 (DNS, 6), 7 (Failed calls, 2) and 14 (Incoming requests, 10). With two real builds, rendering throws a TypeError. The lab cannot show it: every container in /api/apps has one version. Caveat: the e2e compare check uses match=^main\., which hides most rows past index 4, so it may not have caught this either.

#### UI-2
**Own-code scope ('match') is null for Bun/Node/JS apps because it uses only function names, never file paths** · important · open · effort M

- **Evidence:** ui/server.mjs:96-101 rootOf returns null for names without a dot ('handleOrder'); server.mjs:109-113 scopeOf picks only 'main' or a namespace named like the container. Live: /api/app?container=fw-server&since=15m&match=auto returns match=null, roots=[], hot=[]; CPU top is <anonymous> 2947 ms, (native) 2526, processTicksAndRejections 2526, emit, map, then. bun-shop: match=null, roots=[]. ob-currencyservice (Node, no SDK): match=null, CPU top is el0t_64_sync_handler / el0_svc. The files are there to use: in the fw-server JS CPU flame (/api/flame on queries.cpu) own code sits under /app/apps/fw-server/src/ (18 nodes) and /app/libs/pipekit/src/, against /app/node_modules/ (212), node:*, internal:*. The app page also has no free-text match box (app.js:461 offers only the root chips, which are empty here).
- **Impact:** For JS apps the runtime ranks above the user's code. There is no 'Biggest wait in your code' banner, /metrics has no prioby_function_* rows, and the UI gives no way to narrow the list except editing &match= in the URL.
- **Fix:** When no name root is found, scope by file: count frames whose file is outside node_modules/, node:, internal:, [native code] and [unknown] (fnTotals already returns files) as own code, and add a match input back to the app page.
- **Verifier:** server.mjs:96-101 rootOf returns null for undotted names; scopeOf (109-113) picks only main or a namespace named like the container. Live /api/app?match=auto: fw-server match=null, roots=[], hot=[], CPU top <anonymous> 3684 ms, processTicksAndRejections 3684, (native) 3632. bun-shop: match=null, roots=[]. ob-currencyservice: match=null, roots SonicBoom/Hook, CPU top el0t_64_sync_handler. The fw-server JS CPU flame has files to scope by: 290 node_modules nodes against 17 under /app/apps and 7 under /app/libs. There is no free-text match input: the only inputs in app.js are #appq, the flame 'Hide frames' and the Explore filters, and the chips at app.js:461 render only when roots is non-empty.

#### UI-3
**App page Functions table is no longer sorted by time measured: the sort ended up inside a comment** · important · open · effort S

- **Evidence:** ui/app.js:447 ends with '// two queries a moment apart: never more than its total.sort((x, y) => y.total - x.total)'. The .sort is commented out. It was live code before 52240edf (git show 52240edf^:ui/app.js line 374: '... total: measured(g.by) })).sort((x, y) => y.total - x.total)').
- **Impact:** The 'All' view lists functions in the order of their single largest kind row, not by total time. A function with CPU plus waits can sit below one with less total time. The kind buttons re-sort, so only the default view is wrong.
- **Fix:** Move the comment after the .sort(...) call on line 447.
- **Verifier:** app.js:447 ends with '// two queries a moment apart: never more than its total.sort((x, y) => y.total - x.total)', so the sort is inside the comment. git show 52240edf^:ui/app.js:374 had it as code. The kind click handler (app.js:477) re-sorts, but the restore at app.js:479 clicks only when fnKind.k is set, so the default All view stays in first-appearance order (largest single-kind row). Could be argued down to nice: a one-line fix, and only the order is wrong.

#### UI-4
**Marker frames '[not unwound]' and '[counted elsewhere]' are shown, ranked and gated as real functions** · important · open · effort S

- **Evidence:** grep finds no handling of 'not unwound' or 'counted elsewhere' in ui/ or tools/compare/; only docs/numbers.md:31 describes them. Live /api/app?container=fw-server&since=15m: the whole Network table is '[not unwound]' 471,924 ms over 1,808 calls, and Failed calls '[not unwound]' 240,070 ms. bun-shop Network is only '[not unwound]' (121 calls). This confirms the known host-wide coin budget: quiet apps get no network stacks. With hot=[] the banner falls back to app.js:398-402, so fw-server reads 'Slowest function: [not unwound] spent ... waiting on databases and services'. The row gets 'open ↗' and trace links (app.js:463), and compare() can put it in the --fail-over gate (compare.mjs:284-285).
- **Impact:** The headline answer for fw-server names a placeholder, not a function. A CI gate can fail on '[not unwound]' when host load changes between builds.
- **Fix:** Drop marker frames (names starting with '[') from choose(), from the banner and from the gate, and show '<x>% of this kind not unwound (busy host sampling)' as a note under the table.
- **Verifier:** grep finds 'not unwound' and 'counted elsewhere' only in docs (numbers.md:31, sdk/node.md:107), not in ui/ or tools/compare. Live fw-server /api/app: Network has the single row '[not unwound]' 527,492 ms / 1,989 calls, which is larger than the async HTTP top row (341 s). With hot=[], the banner at app.js:399 therefore names '[not unwound]'. Failed calls '[not unwound]' 240 s; bun-shop Network is only '[not unwound]' (128 calls). choose() (compare.mjs:253) filters only by match, so the marker can enter the gate (285) when match is null.

#### UI-5
**'Hot' functions and /metrics count incoming request time (and idle stream/channel waits) as waits** · important · open · effort S

- **Evidence:** ui/server.mjs:121 hotOf loops over every WAITS title, including 'Incoming requests', 'Waiting for gRPC stream messages' and 'Channel waits'; server.mjs:468 exports them as prioby_function_wait_seconds with kind='in'/'stream'/'chan'. Live /api/app?container=ob-frontend&since=15m&match=auto: hot[0] = {kind:'Incoming requests', fn:'main.(*responseRecorder).Write', ns:66093 ms, calls:8692}. app.js:400 then finds no SIGNALS entry for that kind and falls back to the 'Slowest function' banner, which names the outer handler main.(*logHandler).ServeHTTP. hotOf was written to avoid exactly that. The UI's measured() (app.js:500) leaves out stream and chan; hotOf does not. docs/api.md lists the metric kinds only up to 'stream'.
- **Impact:** The ob-frontend 'biggest wait' is wrong. The documented PriobySlowFunction alert fires on request latency, or on idle gRPC streams, attributed to a response writer.
- **Fix:** In hotOf skip Incoming requests, GC pauses, gRPC stream and Channel waits when filling `by` (keep `self`).
- **Verifier:** server.mjs:121 hotOf iterates every WAITS title. KINDS at server.mjs:439 includes stream, chan, gc and in; the metric row is built at ~468. Live ob-frontend /api/app?match=auto: hot[0] = {kind:'Incoming requests', fn:'main.(*responseRecorder).Write', ns:68.8 s, calls:8648}. SIGNALS (app.js:367-374) has no 'in' entry, so hotKind is undefined and the banner falls back to 'Slowest function'. docs/api.md:68 lists kinds only up to stream. The PriobySlowFunction rule (api.md:88-91) has no kind filter, so it fires on these rows.

#### UI-6
**Functions are identified by name only, so JS '<anonymous>', 'execute', 'then', 'run', 'call' merge unrelated code** · important · open · effort L

- **Evidence:** tools/compare/compare.mjs:91-92 fnTotals keys by fr.fn and keeps files[fr.fn] last-wins; flameTree (compare.mjs:107-108) merges children by name; neighbours (130-143) matches by name. Live fw-server JS CPU: the top row '<anonymous>' (2947 ms) adds up anonymous functions from drizzle session.js, http/request-id.ts (14.8% of CPU alone), rollouts.routes.ts, instrument-db-otel.ts, executor.service.ts and more (seen in /api/flame on queries.cpu). The async DB flame has 'execute' in bun-sql/session.js and in use-cases/sweep-deletable-flags.use-case.ts.
- **Impact:** For JavaScript and Python apps the top rows are mixes of many functions. Clicking one gives callers, callees and a file that belong to whichever function was seen last.
- **Fix:** Key frames as name plus file (for example '<anonymous> (request-id.ts)') in fnTotals, flameTree and neighbours when the name is anonymous or the profile is a JS/Python one; show the short file in the row.
- **Verifier:** compare.mjs:91-92 fnTotals keys by fr.fn, files[fr.fn] is last-wins; flameTree merges children by name (108); neighbours matches by name (136). Live fw-server CPU top row is '<anonymous>' 3684 ms. The JS CPU flame shows '<anonymous>' under several different files (drizzle bun-sql/session.js and pg-core select.js, among others). Effort could be M rather than L, since the change is key = name+file in three functions plus row display.

#### UI-7
**Kernel and libc frames show up as 'functions' in several kinds** · important · partial · effort M

- **Evidence:** compare.mjs:236 applies skipKernel only to /^prioby_(net|fsync):/, so prioby_lock, fileio, runq, chan and in keep their kernel leaf frames. compare.mjs:90 keeps kernel frames when the stack has nothing else. Live bun-shop (/api/app, 15m): DNS rows are __res_context_send, __res_context_query, _nss_dns_gethostbyname2_r, gethostbyname2_r, getaddrinfo. Incoming-request rows are tcp_sendmsg, __sock_sendmsg, __arm64_sys_sendto, invoke_syscall.constprop.0, do_el0_svc. fw-server Connecting rows include tcp_v4_connect, inet_stream_connect, __arm64_sys_connect, do_el0_svc. The Bun runtime frames processTicksAndRejections and (native) top the fw-server CPU list. Partial: network/fsync kernel leaves are skipped when a user frame exists, and flame 'Hide frames' exists (app.js:103).
- **Impact:** Function tables and the Other column are padded with syscall plumbing, and with -runq/-lock on, those kinds will list scheduler and futex frames as top functions.
- **Fix:** Apply skipKernel to every prioby_* wait type. When a stack is kernel/libc only, charge it to one '[kernel: <syscall>]' row, and hide well-known runtime frames ((native), processTicksAndRejections) from rows by default.
- **Verifier:** compare.mjs collect: skipKernel only for /^prioby_(net|fsync):/. fnTotals (90) keeps kernel and libc frames when nothing else has a file or address. Live 15m: bun-shop Incoming requests rows are tcp_sendmsg, __sock_sendmsg, __sys_sendto, __arm64_sys_sendto, invoke_syscall.constprop.0, do_el0_svc (380 s each). DNS rows for bun-shop and fw-server are __res_context_send ... getaddrinfo. fw-server Connecting rows include tcp_v4_connect, inet_stream_connect, __sys_connect. CPU lists (native) and processTicksAndRejections near the top. Partial status is right: the flame 'Hide frames' exists (app.js:103).

#### UI-8
**Async duplicate frames (handleOrder > handleOrder) are not collapsed in Bun JS CPU stacks** · important · open · effort S

- **Evidence:** Live /api/flame?since=1h on bun-shop queries.cpu (prioby_cpu): a node directly under a node of the same name and file, 'handleOrder app.ts' for 4.21 s of a 12.37 s total and 'chargePayment app.ts' for 2.16 s (fib is real recursion). fw-server shows the same for '<anonymous> session.js' (0.89 s), 'acquireConnection', 'findOne' and 'execute'. Not present in the async_wait flames over 6h (bun-shop async HTTP is handleOrder → chargePayment). flameTree (compare.mjs:100-114) and parseProfile (70-78) do no collapsing.
- **Impact:** Flame graphs for Bun apps show doubled async functions and deeper stacks. 'Called from' for the inner copy names the function itself.
- **Fix:** In parseProfile, collapse adjacent identical frames (same fn and file, no line change) for prioby_cpu. Or fix it at the source in the Bun SDK's JSC stack conversion.
- **Verifier:** Live /api/flame?since=1h on the app's queries.cpu (prioby_cpu). bun-shop: a same-name, same-file child under its parent for handleOrder /w/app.ts (5.42 s of 15.2 s) and chargePayment (2.95 s); fib is real recursion. fw-server: '<anonymous>' bun-sql/session.js 0.63 s, findOne 0.58, execute 0.42, executeQuery, provideConnection. flameTree and parseProfile do not collapse. The app source is not in the repo, so I could not rule out real recursion in handleOrder, but this is the known open item.

#### UI-9
**Time range is not in the URL and there is no absolute date/time picker** · important · open · effort S

- **Evidence:** ui/app.js:9-11: the range is an in-memory `custom` or the #since select, persisted only to localStorage. app.js:28-29 go()/href() build hashes without since/from/to. ui/index.html:234-236 offers only presets from 5m to 7d; the only other way is dragging on a chart.
- **Impact:** A link pasted to a teammate during an incident opens on their own default range. A reload loses a dragged range. Nobody can type 'yesterday 14:00-14:30'.
- **Fix:** Read and write since or from/to in the hash query (route() already parses it) and add two datetime-local inputs next to the select.
- **Verifier:** app.js:9-16: the custom range is in memory only. app.js:10 reads #since. app.js:877-879 saves only the preset to localStorage (prioby.since), and a dragged range is not saved at all. go()/href() (app.js:28-29) carry no since/from/to. index.html:234-236 offers only the presets 5m-7d.

#### UI-10
**App page has flame graphs only for CPU, Network and Disk: none for SDK async waits or other kinds** · important · open · effort S

- **Evidence:** ui/app.js:494 flames = [cpu, keys[0] (network), keys[1] (disk)]. Live: bun-shop's network is only '[not unwound]' (121 calls), while its async HTTP has 32,956 calls and 192 s (/api/app). fw-server async DB has 3,822 calls. Neither gets a flame toggle on its app page. They can only be reached through Explore (not in the menu) or the function page's flame of its main wait (app.js:682).
- **Impact:** For SDK apps (Bun, Node, Python gRPC) the most useful call paths are one or two pages away, and only per function.
- **Fix:** Add a flameToggle for every signal in signalsOf(out) that has rows (the queries are already in out.queries).
- **Verifier:** app.js:494 flames = [CPU, keys[0] network, keys[1] disk], filtered by non-empty. Live bun-shop: Network is only '[not unwound]' (128 calls), Async HTTP has 32,966 calls / 192 s. fw-server: Async DB 3,827 calls, Async HTTP 500 calls / 341 s. No flame toggle for these. The menu (index.html:225-228) has only Apps, Compare builds and Health, so Explore is not in the menu. The function page flame is at app.js:682.

#### UI-11
**Docs describe controls and views that no longer exist** · important · open · effort S

- **Evidence:** docs/quickstart.md:40 and docs/how-to-use.md:313 tell the user to type ^main\. in 'Only functions matching'. docs/ui.md:41 describes 'Only code in', 'Show all functions' and that box. None of these is rendered (grep finds the phrase only in the unused OWN_CODE_HINT at ui/app.js:33). docs/compare.md:104 says Compare shows 'a flame graph of build B colored by the change from A', but comparePage (app.js:770-810) has none: diffTree (views.js:112) is never imported and '#diff .fg' in app.js:888 matches nothing. The link 'ui.md#compare' is broken (the heading is '## Compare builds'). ui.md:51 says 'Open in Explore'; the link reads 'Open its flame graph' (app.js:135).
- **Impact:** The quick start's first 'see your own code' step fails for new users, and readers look for a diff flame graph that is not there.
- **Fix:** Either restore the match input (fits UI-2) and a diff flame on Compare (diffTree is ready), or rewrite quickstart/how-to-use/ui/compare docs to the chips and URL &match=; delete OWN_CODE_HINT.
- **Verifier:** Confirmed: quickstart.md:40 and how-to-use.md:313 tell users to type ^main\. in 'Only functions matching'. ui.md:41 describes 'Show all functions', 'Only code in' and that box. compare.md:104 promises a diff flame graph and links ui.md#compare, but the heading is '## Compare builds' (ui.md:113). diffTree (views.js:112) is not imported anywhere, and '#diff .fg' (app.js:888) matches nothing. Small correction: 'Open in Explore' is at docs/ui.md:55, not 51; the link text at app.js:135 is 'Open its flame graph'. Extra evidence: tests/e2e/run.mjs:324 and 331-332 still expect 'Gate: fail', 'Where the shares moved' and a #diff flame. Those were removed in 99e6bb7d (2026-12-17 20:59), so the e2e browser test also documents features that are gone.

#### UI-12
**Memory column and tile present sampled SDK heap as 'Memory in use'; wrong for Python, Java, .NET and Bun** · important · partial · effort S

- **Evidence:** ui/server.mjs:215 takes only prioby_memory inuse_space and line 238 its latest snapshot. Live /api/apps?since=15m: ob-recommendationservice (Python SDK) memBytes=27124, which shows as '26.5 KiB'. The Python SDK keeps objects allocated during 0.2 s of every 10 s (app.js:36), so this is not the process's memory. app.js:302 tooltip says the memory comes from the SDK for 'Node.js, Python, Ruby, Java, .NET', but Java and .NET send alloc_space only, so they always show '—'. For Bun with the SDK on (fw-server, bun-shop sdk=true), the tile says 'needs the Prioby SDK' (app.js:407), though SDK memory is off under Bun (known). Partial: the SDK page's MEMORY table (app.js:34-41) explains it.
- **Impact:** Users read '26.5 KiB' as the Python service's memory. Bun users are told to install an SDK they already run.
- **Fix:** Rename it to 'SDK live heap (sampled)' with per-language wording, show it only where it is meaningful (Node), and say 'not available under Bun' when the sender is bun.
- **Verifier:** server.mjs:215 uses only prioby_memory inuse_space; server.mjs:238 takes the latest point. Live /api/apps?since=15m: ob-recommendationservice memBytes=13886. The value changes between calls (the reviewer saw 27124); about 13.6 KiB is not the process's memory. app.js:302 tooltip lists Java and .NET, but the MEMORY table (app.js:38-39) says they send alloc_space, so the column always shows '—' for them. bun-shop and fw-server have sdk=true and memBytes=null, so the tile at app.js:407 says 'needs the Prioby SDK'. Could be argued down to nice because the SDK page explains it.

#### UI-13
**Compare gate judges idle-inclusive kinds and has no time-window or Bun-friendly mode in the UI** · important · partial · effort M

- **Evidence:** tools/compare/compare.mjs:284-285 gates every out.waits title per call, including 'Waiting for gRPC stream messages' and 'Channel waits (Go)'. Their own comments (199, 212) and ui.md say these include idle time, and the UI's measured() leaves them out (app.js:500). The UI's comparePage only takes versions (app.js:770-784), while the CLI also takes <from>/<to> windows (compare.mjs:11-12). Live: fw-server, bun-shop and bun-shop-load all carry version '1.3.14-slim', inherited from the Bun base image (/api/apps); compare.md:9 documents that caveat.
- **Impact:** CI fails when traffic patterns change idle time, not code. Apps without their own version label (common for Bun images) cannot be compared in the UI at all.
- **Fix:** Skip stream and chan (and optionally failed calls) in the gate; add a before/after time-window mode to the Compare page using the same compare().
- **Verifier:** compare.mjs:284-285 gates every out.waits title, including stream (WAITS comment 197-198), Channel waits (comment 212) and Incoming requests. The UI's measured() (app.js:500) leaves out stream and chan. The CLI accepts <from>/<to> windows (compare.mjs:11-12), but comparePage (app.js:770-779) and api.compare (server.mjs:361) require versions. Live: fw-server, bun-shop and bun-shop-load all show version 1.3.14-slim (the base image's label), which compare.md:9 warns about.

#### UI-16
**Browser code (app.js/views.js) has no logic tests** · important · partial · effort M

- **Evidence:** node --test ui/server.test.mjs tools/compare/compare.test.mjs: 31 pass. They cover server endpoints and compare(), including the mixed jsCpu case (compare.test.mjs:103). For app.js, scripts/check.sh:40 only runs node --check, and the only browser import tested is views.js sortValue (server.test.mjs:145). The compare-page crash (UI-1) and the lost sort (UI-3) are pure functions of the API output and slipped through.
- **Impact:** UI regressions ship silently. Two are live on main now.
- **Fix:** Move the pure parts (comparePage row building, figures, measured, the groups sort, estimateRuns) into views.js exports and add a few node:test cases against the fake Parca's /api/app and /api/compare output.
- **Verifier:** Corrected claim. node --test ui/server.test.mjs tools/compare/compare.test.mjs: 31 pass. scripts/check.sh:40 only runs node --check on ui/*.js. But a browser test does exist: tests/e2e/run.mjs:300-340 renders the app, compare, sdk, hosts and explore pages in Playwright and fails on missing text and page errors. It is stale: it expects 'Gate: fail', 'Where the shares moved' and '#diff .fg-n' on the Compare page (run.mjs:324, 331-332), and those were removed in 99e6bb7d (2026-12-17 20:59 +0530). The last result, tests/e2e/results/e2e-2026-12-17T13-52-37-493Z.json (15 pass), predates that commit. So the gap is that the e2e suite has not been run since the UI rewrite and would now fail, plus there are no unit tests for app.js's pure logic. Severity raised to important because the existing end-to-end check is broken.

#### UI-14
**SDK page hides gRPC calls and Bun JS CPU** · nice · open · effort S

- **Evidence:** Live /api/sdk?since=15m: ob-recommendationservice grpc={calls:8797, ns:8.58 s}, and the bun senders (bun-shop, fw-server) send prioby_cpu. ui/app.js:817-819 renders only DB and HTTP columns plus memory, and server.mjs:389 drops the 'cpu' rows. sdk_version, service '' (all three) are shown as 'not set'.
- **Impact:** The Python gRPC sender looks like it sends nothing but memory, and Bun senders' main signal (JS CPU) is not listed.
- **Fix:** Add a gRPC column and a 'JS CPU' yes/last-seen column (the data is already in the /api/sdk rows).
- **Verifier:** Corrected claim. The SDK page (app.js:817-819) has only DB, HTTP and Memory columns, so ob-recommendationservice's grpc {calls:8871, ns:8.8 s} from live /api/sdk is not shown. server.mjs:380-389 queries prioby_cpu but records nothing for it, only updating 'last': the cpu rows are not dropped, the JS CPU just gets no field. The bun senders still appear through their http and db data. Wrong part: sdk_version is '0.1.0' for all three senders and is shown; only service is '' and shows 'not set'.

#### UI-15
**API and Explore docs drift from the server** · nice · open · effort S

- **Evidence:** docs/api.md says /api/config returns {sourceUrl, sourceStrip}; server.mjs:146 also returns traceUrl. /api/dests accepts label=op (server.mjs:280), which is not in api.md. The metrics kind list in api.md stops at 'stream'; server.mjs:439 also emits lock, fileio, runq, chan, gc, in. api.md does not mention apps[].sdk, sides.jsCpu or the prioby_cpu rows in /api/sdk. Explore TYPE_NAMES (app.js:43-50) has no names for prioby_cpu (/api/types lists two: prioby_cpu:cpu and prioby_cpu:samples, both the same data), prioby_in, prioby_gc, prioby_slow, lock, fileio, runq or chan, so they show raw ids.
- **Impact:** Script writers miss fields. The Explore menu shows duplicate, unnamed JS CPU entries.
- **Fix:** Update api.md tables; add TYPE_NAMES for the new types and hide one of the two prioby_cpu types.
- **Verifier:** api.md:41 lists /api/config as {sourceUrl, sourceStrip}; server.mjs:146 also returns traceUrl. api.md:38 omits label=op, which server.mjs:280 accepts. api.md:68 lists kinds only up to stream, while server.mjs:439 has 15. api.md:34 apps fields omit sdk. Live /api/types lists prioby_cpu:cpu and prioby_cpu:samples, prioby_in, prioby_gc and prioby_slow. None of these has an entry in TYPE_NAMES (app.js:43-50), so they show raw ids.

#### UI-17
**Keyboard and screen-reader gaps: flame graph, sortable headers, chart range** · nice · open · effort M

- **Evidence:** ui/views.js:66-88: flame boxes are divs with only a click listener, with no tabindex or role (the container is role=img). ui/app.js:295 Apps headers get tabindex=0, but onAppsTable (app.js:313) handles click only, with no Enter/Space. Other tables' headers (app.js:258) are not focusable. A time range can only be picked by mouse drag (views.js:165-172). grep finds no keydown handler or aria-live anywhere in ui/.
- **Impact:** Keyboard users cannot sort, zoom a flame graph or pick a range. Loading and refresh are not announced.
- **Fix:** Use buttons inside th, add keydown Enter/Space, make flame nodes focusable (or point to the Table view), and add aria-live on #main loading.
- **Verifier:** grep finds no keydown or aria-live anywhere in ui/. app.js:295 gives the Apps headers tabindex=0, but onAppsTable (app.js:313) listens for click only. The flame container is role=img (views.js:44) and grep finds no tabindex in views.js. A range can only be dragged.

#### UI-18
**User-supplied regular expressions run unbounded on the server** · nice · open · effort S

- **Evidence:** ui/server.mjs:136 regex() compiles any 'match' (used at 113, 247, 329, 358) and 'hide' (182) with no length or complexity limit, then tests it against every function name and frame (compare.mjs:253, server.mjs:185). The only cap is 8000 chars on 'query' (server.mjs:70). Without UI_USER/UI_TOKEN the page is open (server.mjs:14).
- **Impact:** One catastrophic pattern (e.g. (a+)+$) blocks the single Node process: the page and /metrics stop answering.
- **Fix:** Cap match/hide at about 200 chars and reject nested quantifiers, or match by plain substring unless the value is wrapped in /…/.
- **Verifier:** server.mjs:136 regex() compiles any string with no length or complexity limit. It is used for match (113, 247, 329, 358) and hide (182, tested per frame at 185). Only 'query' is capped at 8000 chars (server.mjs:70). server.mjs:14 says there is no login without UI_USER or UI_TOKEN.

### SDKs (18)

#### SDK-1
**Node/Bun SDK: an invalid or zero PRIOBY_FLUSH makes it upload every millisecond** · important · open · effort S

- **Evidence:** sdk/node/index.cjs:29 `flushMs = 1000 * Number(process.env.PRIOBY_FLUSH || 10)` is never checked, and :314 `setInterval(flush, flushMs)`. With NaN or 0, Node sets the timer to 1 ms. I ran it locally against a counting HTTP server: PRIOBY_FLUSH=x gave 480 uploads in 2 s; PRIOBY_FLUSH=10 gave 0. The other SDKs reject a bad value and do not start: python __init__.py:342 float(), ruby prioby.rb:232 Float(), Java Agent.java:61, .NET Sdk.cs:31.
- **Impact:** One typo in an env var floods Parca with writeraw posts and burns app CPU on heap-profile reads and pprof encoding about 240 times a second. This breaks the spec's 'never slow the app' rule.
- **Fix:** Accept PRIOBY_FLUSH only if it is a finite number > 0. Otherwise warn and use 10, or say 'not started' like the other SDKs.
- **Verifier:** The Node part holds. index.cjs:29 is `1000*Number(process.env.PRIOBY_FLUSH||10)` with no check, and :314 is setInterval(flush, flushMs). I checked locally (Node 24): setInterval(fn, NaN) prints TimeoutNaNWarning and fires every 1 ms, and 0 does the same. The `uploading` guard (:358) allows only one upload at a time, so the real upload rate depends on server latency. The claim that the other SDKs reject a bad value is only true for text that is not a number. A value of 0 or below breaks them too. Python (__init__.py:318) and Ruby (prioby.rb:245) do sleep(max(0, every-0.2)), so PRIOBY_FLUSH=0 flushes about 5 times a second with tracemalloc or allocation tracing nearly always on (and, in Ruby, an each_object pass on every flush). Java (Agent.java:61,73): Thread.sleep(0) gives a busy flush loop. A negative value makes Thread.sleep throw IllegalArgumentException, which catch(Throwable) swallows, so the loop spins at 100% of a core. .NET (Sdk.cs:31,64): a negative TimeSpan (other than -1 ms) makes Thread.Sleep throw ArgumentOutOfRangeException outside the try, on a background thread. That unhandled exception ends the app's process, which breaks 'never stop the app'. Corrected claim: no SDK checks that PRIOBY_FLUSH is a finite number above 0. Fix it in all five SDKs, not only Node.

#### SDK-2
**All SDKs still say 0.1.0 after ~1,300 changed lines since v1.0.0, and the release job skips versions already published** · important · open · effort S

- **Evidence:** `git diff --stat v1.0.0..HEAD -- sdk`: 11 files, +1314/-80 (Bun CPU, Bun.sql/postgres.js/Bun.redis, PRIOBY_COUNT in Ruby/Java/.NET, exact JDBC). Every version is still 0.1.0: package.json:3, index.cjs:13, pyproject.toml:3, __init__.py:30, prioby.gemspec:3, prioby.rb:21, Agent.java:41, java/build.sh:11, Prioby.csproj:12, Sdk.cs:21. The jobs skip a version that is already on the registry: release.yml:102-104, :136, :158 skip-existing, :181, :205 --skip-duplicate, :229.
- **Impact:** If v1.0.0 published 0.1.0, the next tag silently publishes none of the new SDK code. The sdk_version label also cannot tell the old build from the new one.
- **Fix:** Bump every SDK to 0.2.0. Add a check.sh step that fails when the ~10 hard-coded version strings disagree.
- **Verifier:** Checked. Tag v1.0.0 exists and `git diff --stat v1.0.0..HEAD -- sdk` gives 11 files, +1314/-80. 0.1.0 is hard-coded in package.json:3, index.cjs:13, pyproject.toml:3, __init__.py:30, prioby.gemspec:3, prioby.rb:21, Agent.java:41, java/build.sh:11, Prioby.csproj:12 and Sdk.cs:21. release.yml:136 and :181 skip a version that is already published, :158 uses skip-existing and :205 uses --skip-duplicate. Caveats: (1) I could not see whether 0.1.0 was ever published. docs/sdk/README.md:16 says 'until a registry shows the package, install from this repository', so the silent no-op only happens if the v1.0.0 publish succeeded. (2) Some self-checks hard-code the string as well (python __main__.py:97,123; java/build.sh:20; dotnet/build.sh:15), so a bump must touch those. They give partial protection against drift, but there is no single check that all copies agree.

#### SDK-3
**No way to turn SDK memory off: Python loses up to 28% of requests, .NET adds 55 MiB** · important · open · effort S

- **Evidence:** No PRIOBY_MEMORY or similar setting exists (grep over sdk/ and docs/ finds nothing). Memory always runs: python __init__.py:322-324 (tracemalloc in every loop), ruby prioby.rb:247-248, Java Agent.java:90, .NET Sdk.cs:33-38. docs/sdk/README.md:95 gives Python 8,617 → 6,218 (−28%) and 'Async hooks alone, no memory: −5%'. README.md:98 gives .NET +55 MiB and idle CPU 0.1–0.2% → 0.5–3.4%. docs/project/release-readiness.md:149 still lists the Python memory default as an open owner decision.
- **Impact:** A Python user who only wants async waits or PRIOBY_COUNT still pays the memory cost. The same goes for a .NET user who only wants PRIOBY_COUNT, and .NET then has almost nothing else to report.
- **Fix:** Add PRIOBY_MEMORY=0|1 to all SDKs and print it on the startup line ('memory: off (PRIOBY_MEMORY=0)'). Consider making it default to off for Python.
- **Verifier:** grep for PRIOBY_MEMORY over sdk/ and docs/ finds nothing. Every startup line prints a fixed 'memory: on' (python __init__.py:346, prioby.rb:236, Agent.java:70, Sdk.cs:70). Memory starts with no condition: the Python loop at :322-324, the .NET EventPipe session at Sdk.cs:33-57, and the Java ObjectAllocationSample stream. The docs/sdk/README.md cost table gives Python 8,617→6,218 (−28%) and 'Async hooks alone, no memory: −5%', and .NET +55 MiB with idle CPU 0.1–0.2%→0.5–3.4%. release-readiness.md section 8 still lists 'Python SDK memory default: On or opt-in' as an owner decision.

#### SDK-4
**Bun prioby_cpu: 59% of the JS CPU is one '(native)' frame with no caller** · important · open · effort S

- **Evidence:** GET /api/flame?query=prioby_cpu:...{container_id=<bun-shop>}&since=15m&min=0: total 10,263 ms. Root child '(native)' has v=6,105 ms, all of it self time, with no children. index.cjs:346 names a frame with no name and no sourceURL '(native)' and keeps a trace made only of such frames. docs/sdk/node.md:107 says Bun's native time with no JS on the stack 'stays in the agent's CPU'.
- **Impact:** Most of the 'JS CPU (Bun SDK)' series cannot be acted on. It also overlaps the agent's CPU (the same native time), and the shares of real app functions shrink.
- **Fix:** In cpuCells, drop a trace when none of its frames has a sourceURL, or count it in one total instead of a stack.
- **Verifier:** I repeated the call: GET /api/flame with prioby_cpu:cpu:nanoseconds{container_id=~"0e038fa0…"} (bun-shop), since=15m, min=0. Total 9,947 ms. The root child '(native)' has v=5,895 ms, all of it self time, with no children (59%). /api/app?container=bun-shop puts '(native)' first in cpu, at share 0.586. index.cjs:346 names a frame with no name and no sourceURL '(native)', and :347 keeps a trace that has any frames at all. This contradicts docs/sdk/node.md ('Bun's native time with no JavaScript on the stack ... stays in the agent's CPU'). The same frame is also large on fw-server: 4,000 ms, under processTicksAndRejections.

#### SDK-5
**Bun async functions appear twice in a row in prioby_cpu stacks (known item, still open)** · important · open · effort S

- **Evidence:** bun-shop prioby_cpu flame: 'all > handleOrder > handleOrder > chargePayment > chargePayment > fetch' (737 ms) and 'handleOrder > handleOrder > priceOrder' (842 ms). /api/function fn=handleOrder gives lines [8: 3.68 s, 10: 2.05 s, 9: 1.63 s, 11]. cpuCells (index.cjs:342-355) and appFrames (:381-390) do not collapse repeated frames. The prioby_async stacks for the same app have no duplicates ('handleOrder > chargePayment'). docs/sdk/node.md:105-112 lists Bun limits but not this one.
- **Impact:** Flame graphs show a function as its own caller, and time per caller is split oddly.
- **Fix:** In cpuCells, merge a frame into the one before it when both have the same name and file and JSC repeats an async function's resume frame (the line 8 frame). Keep real recursion such as fib. Document it until fixed.
- **Verifier:** The live bun-shop prioby_cpu flame has the leaf path 'all > handleOrder > handleOrder > chargePayment > chargePayment > fetch' (474 ms in my 15-minute window; the reviewer saw 737 ms, which is ordinary drift). cpuCells (index.cjs:342-355) and appFrames (:381-390) have no step that merges repeated frames. Bun limits are listed at node.md:105-112, but this one is missing.

#### SDK-6
**Bun SDK stacks keep runtime frames ('[unknown]' processTicksAndRejections, '[native code]' <anonymous>), so they outrank the app's own code** · important · open · effort S

- **Evidence:** GET /api/app?container=fw-server&since=15m: match=null, hot=[]. 'Async database calls (SDK)' top rows are '<anonymous>' (3,827 calls) and 'processTicksAndRejections' (3,827). The JS CPU rows start '<anonymous>', '(native)', 'processTicksAndRejections'. /api/function on these frames: processTicksAndRejections file='[unknown]', <anonymous> file='[native code]'. capture() at index.cjs:46 filters only the SDK's own file. bun-shop also returns match=null.
- **Impact:** On a real Bun app the page's headline and top functions are runtime internals, not the app's functions. This is the SDK half of the known 'match is null for fw-server' item.
- **Fix:** In capture() and cpuCells, drop frames whose file is '[native code]', '[unknown]', empty or 'node:*' (keep them in the middle of a stack only if needed). The UI scope fix for a null match stays separate.
- **Verifier:** I repeated the calls. /api/app?container=fw-server&since=15m gives match=null and hot=[]. The top cpu rows are processTicksAndRejections (4,053 ms), (native) (4,000) and <anonymous> (3,842). The top rows of 'Async database calls (SDK)' are <anonymous> (3,822 calls) and processTicksAndRejections (3,822). In prioby_async, /api/function gives processTicksAndRejections file='[unknown]' and <anonymous> file='[native code]'. Small correction: in prioby_cpu, processTicksAndRejections has file '' (empty), not '[unknown]'. Caveat for the fix: <anonymous> in prioby_async also merges real app anonymous functions (lines 149 and 43), so filter on file, not on name. capture() at index.cjs:46 filters only the SDK's own __filename. appFrames drops only SDK frames and node:async_hooks.

#### SDK-8
**The Bun path (bun:jsc, an undocumented API) is not tested in CI or in the release** · important · open · effort S

- **Evidence:** scripts/check.sh:28 runs only `node sdk/node/index.cjs`. ci.yml:31-48 installs Node, Python and Ruby but not Bun. release.yml:128 runs only the Node self-check before npm publish. The Bun self-check exists (index.cjs:456-480). It relies on jsc.profile() as a side effect to set the sampler interval (index.cjs:308) and on samplingProfilerStackTraces (:345). docs/sdk/node.md:114: 'tested with Bun 1.3.14 ... a later Bun can change either'. I ran `bun sdk/node/index.cjs` with Bun 1.4.5 locally and it printed 'self-check ok', so it passes today but nothing guards it.
- **Impact:** A Bun release that changes bun:jsc can silently stop prioby_cpu or the wait hooks, or let the sampler buffer grow without limit, and CI will not notice.
- **Fix:** Add a setup-bun step and `bun sdk/node/index.cjs` to the sdks CI job and to the npm release job.
- **Verifier:** Checked. scripts/check.sh:28 runs only `node sdk/node/index.cjs`. ci.yml's sdks job sets up Node 22, Python 3.12 and Ruby 3.3, with no Bun. grep for 'bun' in .github/workflows finds no setup-bun. release.yml runs `node sdk/node/index.cjs` before npm publish. The Bun self-check exists (index.cjs:455-482, the `process.versions.bun` branch) and depends on bun:jsc profile() and samplingProfilerStackTraces(). Bun 1.4.5 is installed locally, which is consistent with the reviewer's 'self-check ok' run. I did not rerun it.

#### SDK-9
**Python/Ruby 'memory' is shown as 'Memory in use' but holds only bytes allocated in a 0.2 s window** · important · open · effort S

- **Evidence:** GET /api/apps?since=15m: ob-recommendationservice (Python SDK) memBytes=20447. ui/server.mjs:215-238 takes the latest prioby_memory inuse_space value. ui/app.js:407 labels it 'Memory in use ... latest, from the SDK'. The SDKs send objects allocated in the 0.2 s window that are still alive: python __init__.py:10-12, ruby prioby.rb:9-11, docs/sdk/README.md:80-81.
- **Impact:** A Python service using hundreds of MB shows 'Memory in use 20 KB'. Users will distrust the number, or the tool.
- **Fix:** Send these as a separate sample type or label (e.g. window_inuse), and leave them out of the apps list's memory. Or rename the tile per language.
- **Verifier:** Repeated GET /api/apps?since=15m: ob-recommendationservice (Python SDK) memBytes=5245, about 5 KB, even smaller than the 20,447 the reviewer saw. ui/server.mjs takes the latest inuse_space point per container_id, and ui/app.js:407 labels it 'Memory in use' / 'latest, from the SDK'. The Python and Ruby SDK header comments and the docs/sdk/README.md memory table say the value counts only objects allocated in 0.2 s of every 10 s and still alive.

#### SDK-10
**Ruby memory walks the whole heap on every flush while holding the GVL** · important · open · effort M

- **Evidence:** prioby.rb:164-173: memory_cells calls ObjectSpace.each_object over every object every PRIOBY_FLUSH, to find the few allocated in the 0.2 s window. Measured locally (Ruby 2.6, the only local Ruby; with 2M live strings): one each_object + allocation_sourcefile pass took 59 ms. The published Ruby cost (+0.6%, docs/sdk/README.md:96) comes from a small lab app.
- **Impact:** Rails or Sidekiq processes with millions of objects pause every 10 s, in every Puma worker, which hurts p99 latency. The cost grows with heap size, not with the sampled window.
- **Fix:** Measure on Ruby 3.3 with a Rails-sized heap. Document the pause, or make Ruby memory opt-in (see SDK-3). Ruby has no API that lists only the traced objects.
- **Verifier:** prioby.rb:164-173 (memory_cells) runs ObjectSpace.each_object over every live object on every flush (called from flush at :203). Its cost grows with the heap, not with the 0.2 s window, and it holds the GVL. I did not reproduce the reviewer's 59 ms measurement, so the exact pause is unverified. The code path is certain, and ruby.md says Rails and Sidekiq are untested.

#### SDK-11
**Java SDK does not cover the async calls the spec names (CompletableFuture, sendAsync, reactive clients)** · important · open · effort L

- **Evidence:** spec.md:9 lists 'Java CompletableFuture' as a reason for SDKs, and spec.md:79 gives 'Java HttpClient.sendAsync'. Agent.java:30-38 covers only blocking HttpClient.send (ThreadPark with HttpClientImpl.send on the stack) and JDBC. The shortcut comment says 'sendAsync with no later wait and other clients are not covered'. java.md:50-51 says the collector already names blocking JDBC.
- **Impact:** The Java SDK adds little over the collector for what the SDK layer is for. Spring WebClient/Reactor Netty, Lettuce, gRPC-java, R2DBC, OkHttp async and async Mongo waits stay unnamed.
- **Fix:** Choose and document the scope. The smallest useful step is timing sendAsync and the CompletableFuture it returns from the caller's stack (the same java.lang.classfile wrapping as Jdbc.java). Then add Lettuce and gRPC-java.
- **Verifier:** Agent.java:30-38: HttpClient.send through jdk.ThreadPark with HttpClientImpl.send on the stack, plus JDBC. The shortcut comment says 'sendAsync with no later wait and other clients are not covered'. spec.md:9 gives Java CompletableFuture as a reason for SDKs, and spec.md section 6 lists 'Java HttpClient.sendAsync' as a hook. So the spec and the code disagree, and the Java SDK covers no async client. Effort L is fair for reactive or Netty clients.

#### SDK-12
**Popular client libraries are not hooked (per language)** · important · partial · effort L

- **Evidence:** Hooked now. Node (index.cjs:110-240): pg, mysql2, ioredis, mongodb, node-redis 5, fetch, http/https, grpc-js unary; under Bun also Bun.sql, postgres.js, Bun.redis. ORMs that sit on those drivers work: drizzle frames (queryWithCache, execute) appear in fw-server's 'Async database calls (SDK)'. Python (__init__.py:200-203): asyncpg, psycopg async, aiohttp, httpx async, grpcio unary. Ruby (prioby.rb:127-128): pg, Net::HTTP. Java: HttpClient.send, JDBC. Missing, by the code's own lists: Node undici.request, Prisma, gRPC streams, mysql2 PoolCluster, node-redis 4 (index.cjs:12, node.md:45,54). There is also no code for mysql (mysqljs), mssql/tedious or kafkajs. Python: redis.asyncio, motor/pymongo async, aiomysql/asyncmy, grpc.aio, streams (python.md:59; no hook in __init__.py). Ruby: mysql2, trilogy, redis, non-Net::HTTP clients (ruby.md:43). Ruby's async case (fiber scheduler) is not tested in the lab (ruby.md:42).
- **Impact:** Apps on these libraries get no names for their async waits from the SDK, even though the startup line looks healthy.
- **Fix:** Add in order of reach: Node undici.request (Elasticsearch 8 and other clients use it) and node-redis 4; Python redis.asyncio and grpc.aio; Ruby redis-client and mysql2/trilogy. Each is a small wrap in the existing pattern, plus a fake in the self-check.
- **Verifier:** Checked. Python _hook (__init__.py:200-203) hooks only asyncpg, psycopg, aiohttp, httpx and grpc. python.md says grpc.aio and streams are not timed. Ruby hook (prioby.rb:126-128) hooks only pg and net-http, and ruby.md says mysql2, redis and other HTTP clients are not hooked and the fiber scheduler is untested in the lab. node.md lists Prisma, undici.request, gRPC streams and mysql2 PoolCluster as not hooked, and node-redis 4 as not hooked. The status 'partial' is right.

#### SDK-13
**Bun limits still open: no memory, no PRIOBY_COUNT, no Worker threads, no hooks for auto-installed packages** · important · partial · effort L

- **Evidence:** Memory: index.cjs:294 (inspector has no HeapProfiler.startSampling). GET /api/apps gives memBytes null for bun-shop and fw-server, both sdk=true. PRIOBY_COUNT: index.cjs:247 prints 'not available under Bun'. Workers: node.md:92 and :108 (the preload does not run in Workers; a busy Worker's JSC buffer grows about 0.2 MB/s when BUN_JSC_useSamplingProfiler=1). Auto-install: index.cjs:104-108 and node.md:99 (no pg, mysql2, ioredis etc. hooks without a node_modules folder). The cost is now measured: node.md:103, +2.0% CPU and +13.9 MB.
- **Impact:** Bun users get no memory view. In apps with Workers, only the main thread is named, and setting the documented JSC variable can leak memory.
- **Fix:** Memory: send bun:jsc heapStats() object-type counts as a gauge (no stacks), or accept the gap in docs. Workers: tell users to import the SDK at the top of the Worker file. Detect Workers and warn at startup.
- **Verifier:** /api/apps gives memBytes null with sdk=true for both bun-shop and fw-server. index.cjs:247 prints 'PRIOBY_COUNT is not available under Bun'. index.cjs:294 has the comment that Bun's inspector has no startSampling. node.md covers Workers (the preload does not run in them; a buffer grows about 0.2 MB/s) and auto-install (no pg, mysql2 or other hooks without node_modules), and states the cost (+2.0% CPU, +13.9 MB). All of these are documented limits, not bugs. The status 'partial' is fair.

#### SDK-14
**Self-checks and the judge skip the main recording paths of many hooks** · important · partial · effort M

- **Evidence:** Node self-check: pg only as a broken module (index.cjs:496-497). There is no grpc-js test, and node-redis is not tested under Node (node.md:45). The Bun self-check asserts only the hook names for Bun.sql and Bun.redis (index.cjs:473), not callers or times. Python self-check: only a fake asyncpg; no psycopg, aiohttp, httpx or grpc (python.md:83). Ruby self-check (prioby.rb:349-417): failures, fork and count only; no pg or Net::HTTP recording. Java self-check (Agent.java:393-398): JDBC and count only; no HttpClient.send and no memory. .NET build.sh: startup line and count only; no memory. lab/tool-matrix/fw-judge.mjs has no prioby_cpu or prioby_calls (grep count 0), although spec.md:123 says SDK data is scored there. CI tests one runtime per language (ci.yml:40,43,46: Node 22, Python 3.12, Ruby 3.3). The Node 20 loader-thread path (index.cjs:260-265) and Python 3.11 are not tested.
- **Impact:** A library update that changes a hooked method can break naming silently: the hook still 'attaches', so the startup line looks fine.
- **Fix:** For each hook, add a fake to the self-check that asserts the caller and call count, as the mysql2, ioredis and mongodb fakes already do. Add prioby_cpu to fw-judge for bun-sdk. Add Node 20 and Python 3.11 to the CI matrix.
- **Verifier:** Checked. The Bun self-check (index.cjs:474-475) asserts only the hook names on the startup line, and busyLoop in prioby_cpu. It does not check callers or times for Bun.sql or Bun.redis. The Ruby self-check tests a broken pg, fork, labels and count, with no pg or Net::HTTP recording. The Java check runs JdbcCheck (Agent.java:396,443-452), but not HttpClient.send. The Python __main__ fakes only asyncpg, plus a broken aiohttp and asyncpg. In lab/tool-matrix/fw-judge.mjs, grep for prioby_cpu|prioby_calls counts 0. The *-sdk targets score only prioby_async and memory (:41-47), and :50 leaves the SDK targets out by default. CI pins one runtime per language. On Node 22 in CI, the 22.15+ registerHooks path runs, so the loader-thread path at index.cjs:260-265 (Node 20 to 22.14) is untested. Small caveat: spec.md lines 118-123 mention only prioby_async and prioby_memory, not prioby_cpu, so missing prioby_cpu in the judge is a coverage gap rather than a broken promise of the spec.

#### SDK-7
**No SDK sends its last batch when the process exits** · nice · open · effort M

- **Evidence:** None of the five SDKs has an exit hook. A grep for beforeExit|atexit|at_exit|addShutdownHook|ProcessExit in index.cjs, __init__.py, prioby.rb, Agent.java and Sdk.cs finds nothing. Node: index.cjs:314 setInterval(...).unref(). Python: daemon thread (__init__.py:336). Ruby: plain thread loop (prioby.rb:242). Java: daemon (Agent.java:76). .NET: IsBackground (Sdk.cs:67).
- **Impact:** A script, batch job or quick trial that runs for less than PRIOBY_FLUSH (10 s) sends nothing, which looks like the SDK is broken. Every deploy or restart also loses up to the last 10 s of data.
- **Fix:** Flush once at exit with the existing 10 s limit: Node beforeExit/SIGTERM, Python atexit, Ruby at_exit, Java shutdown hook, .NET ProcessExit.
- **Verifier:** The facts are right. grep finds no beforeExit, atexit, at_exit, ShutdownHook, ProcessExit or SIGTERM in sdk/. The flush threads are unref, daemon or background (index.cjs:314, __init__.py:336, Agent.java:76, Sdk.cs:67), and Ruby's Thread.new loop at prioby.rb:242 is killed at exit. The severity is inflated, though. The SDKs are for long-running services; losing at most the last 10 s of a delta profile at a deploy is minor; and node.md says on purpose that uploads 'do not keep a finished program running'. Short scripts and batch jobs are a real but secondary case. The fix is still worth doing, as polish.

#### SDK-15
**Call semantics differ between hooks: aiohttp counts each request twice, Node fetch stops at the headers** · nice · open · effort S

- **Evidence:** python __init__.py:135-136 wraps both ClientSession._request and ClientResponse.read. read() runs after _request has reset _inside, so one request that reads its body is recorded as 2 calls (python.md:50 lists both). Node: index.cjs:231 wraps fetch with wrap(), which stops when the fetch promise settles (headers). index.cjs:93-101 times http/https until 'close' (body read), and node.md:49 states the body is included for http only.
- **Impact:** calls and time per call for aiohttp are off by 2x. Node fetch and http waits for the same request are not comparable.
- **Fix:** aiohttp: count calls only in _request and add read() time without a call (or mark it inside). Document that fetch time ends at the headers, or extend it to the end of the body.
- **Verifier:** __init__.py:135-136 wraps both ClientSession._request and ClientResponse.read with _wrap('http'). _wrap (:95-113) resets _inside when _request finishes, so a later read() adds a second record: 2 calls for one request that reads its body. python.md documents both rows ('until the headers', 'the body') but not the doubled count. In Node, fetch is wrap()ped (index.cjs:231), so it settles at the headers, while wrapRequest (:93-101) times http/https until 'close'. node.md documents that http/https includes the body.

#### SDK-16
**Java startup line always claims 'hooks: HttpClient.send, JDBC; memory: on'** · nice · open · effort S

- **Evidence:** Agent.java:70 prints the line as a fixed string. It does not depend on whether java.sql is present (:65), whether Jdbc.install failed (:66) or whether JFR starts (rs.start runs later in its own thread, :135). spec.md:35 requires 'the hooks that attached and whether memory is on'.
- **Impact:** On a jlink image without java.sql, or when JFR fails, the line still says everything is on, and users debug the wrong thing.
- **Fix:** Build the hooks list from what actually happened (JDBC exact, JDBC via SocketRead, or none). Print memory after JFR reports RUNNING.
- **Verifier:** Agent.java:70 prints 'hooks: HttpClient.send, JDBC ... memory: on' as a fixed string. It ignores whether java.sql is present (:65), whether Jdbc.install failed (:66, only a warning), and whether JFR starts: rs.start() runs later on the prioby-jfr thread (:135), and failures there are only warned. java/build.sh:20 asserts this exact fixed line.

#### SDK-17
**Ruby db calls carry no operation label** · nice · open · effort S

- **Evidence:** prioby.rb:56 calls Prioby.record('db') without the SQL, and flush (:196-201) labels only kind. spec.md:71 limits operation to Node, Python and Java 25+, but pg's exec and exec_params get the SQL text as their first argument.
- **Impact:** Ruby db waits cannot be split per query as the other languages' can.
- **Fix:** Pass a[0] to record, run it through the same verb-and-table parse (copy sqlOp), and apply the 50-label cap.
- **Verifier:** prioby.rb:56 calls Prioby.record('db') with no SQL, and record(kind) (:36) takes no operation. flush labels only kind. spec.md section 5 limits operation to Node, Python and Java 25+, so this matches the spec, but it is a real feature gap.

#### SDK-18
**SDK docs disagree with the code and with each other** · nice · open · effort S

- **Evidence:** spec.md:24 and index.cjs:3 use `--require @prioby/sdk`, but the package is `prioby` (package.json:2, README.md:16); following the spec, Node fails to start with 'Cannot find module'. No language page shows a registry install (no `npm install prioby`, pip, gem, NuGet or Maven coordinates; grep finds none), even though README.md:16 says the packages are published. spec.md:9 and :79 list .NET async (HttpClient, Npgsql, AsyncLocal) as SDK hooks, but dotnet.md:3 and Sdk.cs:4 hook none. README.md:3 says the SDK reports 'two things'; spec.md:13 says four. README.md:7 omits node-redis for Node, which node.md:45 lists. README.md:94's Bun cost predates the CPU sampler (node.md:103). plan.md:124 says call counts are 'not built', plan.md:135 says Bun CPU has no layer, and IMPLEMENTATION.md:220 says 'no SDK emits prioby_calls': all stale. spec.md:3 still says 'draft for review', and B12 is still 'Proposed' (spec.md:115, IMPLEMENTATION.md:77,200).
- **Impact:** New users copy a command that does not work, or look for hooks that do not exist. The spec is the contract, and it has never been signed off.
- **Fix:** Replace @prioby/sdk with the real names. Add a 'from the registry' line to each language page. Fix the .NET lines in the spec. Update the plan and IMPLEMENTATION rows. Ask the owner to close the spec review.
- **Verifier:** Checked. spec.md:24 and :29 and index.cjs:3 say `@prioby/sdk`, but package.json:2 has the name 'prioby'. grep finds no `npm install prioby`, pip, gem or dotnet-add install lines in docs. spec.md:9 and §6 list .NET async (HttpClient, Npgsql) as hooks, while dotnet.md:3 says the collector already names .NET async. README.md:3 says 'two things' and spec.md:13 says 'four things'. README.md:7 (Node row) omits node-redis. plan.md:124 says 'not built', plan.md:135 says the Bun SDK 'does not name CPU', and IMPLEMENTATION.md:220 says 'prioby_calls: no SDK emits it'. All three are stale. spec.md:3 still says 'draft for review', and IMPLEMENTATION.md:77 says 'waits for review (B12)'. One small correction: README.md:16 does not claim the packages are published. It says 'The release workflow publishes them; until a registry shows the package, install from this repository'. The missing registry install lines are still a gap.

### Install, release, ops (15)

#### OPS-1
**One-command install and quickstart on main start a collector that exits: compose.yml pins the v1.0.0 image but passes flags v1.0.0 does not have** · blocker · open · effort S

- **Evidence:** deploy/compose.yml:52 image ghcr.io/kalyanchowdary2000/prioby:v1.0.0; :53 passes -lock= -fileio= -runq= -in= -chan= -gc=. `git show v1.0.0:collector/main.go` lines 104-114 define only server, fsync, net, calls, flush, node, meta, metrics, check, ping, version, and line 115 is plain flag.Parse() (ExitOnError, so exit 2 on an unknown flag). The new flags arrived in compose.yml with b7485396 (2026-12-18). docs/quickstart.md:8-10 (git clone, then compose up) and docs/upgrade.md:18-19 (git pull, then up -d) both use this file. Nothing caught it: the e2e test installs with compose.build.yml (tests/e2e/README.md S1), and CI only runs `docker compose config -q` (scripts/check.sh config()).
- **Impact:** Anyone following the quickstart or the upgrade steps from main gets a prioby container stuck in a restart loop with 'flag provided but not defined: -lock'. They see no waits and never reach 'healthy'.
- **Fix:** Publish the next release (OPS-2). Until then, remove the six new flags from deploy/compose.yml, or pin the compose file to a tag that matches its flags. Add one CI step that runs the pinned image with the compose command line plus -version.
- **Verifier:** Checked: deploy/compose.yml:52 pins prioby:v1.0.0 and :53 passes -lock=/-fileio=/-runq=/-in=/-chan=/-gc=. `git show v1.0.0:collector/main.go` defines only server, fsync, net, calls, flush, node, meta, metrics, check, ping and version, then calls plain flag.Parse() (CommandLine, ExitOnError). b7485396 dated 2026-12-18. docs/quickstart.md:8-10 uses git clone plus deploy/compose.yml. docs/upgrade.md:18-19 uses git pull plus up -d. tests/e2e/README.md:19 (S1) installs with compose.build.yml. scripts/check.sh:35-38 only runs `config -q`. One caveat: the v1.0.0 release-asset compose.yml (install.md:13 curl download/v1.0.0) has no such flags, so the curl path still works. The git-clone quickstart is broken.

#### OPS-2
**No release since v1.0.0: 62 commits and the whole Unreleased changelog exist in no published image** · blocker · open · effort S

- **Evidence:** git tag gives only v1.0.0 (2b6cb877, 2026-12-17); `git rev-list --count v1.0.0..HEAD` = 62. CHANGELOG.md '## Unreleased' covers Bun JS CPU, the overhead cut, -in/-lock/-fileio/-runq/-chan/-gc, the new UI, the kind PID translation and the control-plane OOM fix (480 MB to 150 MB). deploy/kubernetes/prioby.yaml:53 uses v1.0.0 with a 512Mi limit (:69) and tolerates every node (:50). docs/kubernetes.md:113-119 tells kind users to build the image themselves. docs/install.md:97-102 documents flags the published image lacks. The live lab runs an unreleased build: GET http://localhost:7191/api/hosts returned version "dev".
- **Impact:** Users get the old UI and the higher-overhead collector. They also hit docs that describe features their image lacks, and on Kubernetes, control-plane nodes may OOM-kill the collector.
- **Fix:** Rename Unreleased to '## v1.1.0' and follow CONTRIBUTING.md:82: bump the pins, tag, push. Include OPS-3 first.
- **Verifier:** `git tag` = v1.0.0 only; rev-list v1.0.0..HEAD = 62. CHANGELOG.md:3 '## Unreleased', and :15 records the 480 MB to 150 MB control-plane fix. prioby.yaml:53 pins v1.0.0, :50 tolerates every node (operator: Exists), :68 has a 512Mi limit. The manifest comment at :54 and kubernetes.md:113 both admit the gap ('newer than v1.0.0', 'Until a release has it, build the image'). The docs are honest, but users still get none of it. GET /api/hosts returned version "dev". Minor line correction: the limit is on :68, not :69.

#### OPS-4
**Never run on x86_64 or on a distribution kernel, only on Docker Desktop's LinuxKit 7.0 arm64 VM; CI has x86 Ubuntu runners but only builds there** · blocker · open · effort M

- **Evidence:** GET http://localhost:7191/api/hosts returns check 'kernel 7.0.14-linuxkit' and 'architecture arm64'. collector/check.go:106-107 warns on every amd64 host ('amd64 builds but has not been run on a real host yet'). docs/install.md:7, README.md:153 and docs/project/release-readiness.md:270 (B2 'open', 'Nothing to run them on here'). .github/workflows/ci.yml jobs run on ubuntu-24.04 (x86_64, real kernel with BTF) but only `docker build` plus go test, which never loads eBPF.
- **Impact:** Most servers are x86_64 on 5.15, 6.1 or 6.8 kernels. Whether the probes load and the numbers hold there is unknown, and every amd64 user sees a warn line at start.
- **Fix:** Add a CI job on ubuntu-24.04 and ubuntu-22.04 (kernels 6.8 and 5.15, x86_64, AppArmor on; hosted runners allow privileged Docker) that runs `node tests/e2e/run.mjs` on push to main or nightly.
- **Verifier:** GET /api/hosts shows 'kernel 7.0.14-linuxkit' and 'architecture arm64'. collector/check.go:106-107 marks every non-arm64 host not-ok with 'amd64 builds but has not been run on a real host yet'. The check is non-fatal, so it is a warn line. release-readiness.md:270 lists B2 as open. ci.yml runs only `sh scripts/check.sh collector` on ubuntu-24.04 and ubuntu-24.04-arm (a docker build with go test), so it never loads eBPF. Blocker is justified: the project's own readiness doc lists it as a blocker.

#### OPS-3
**SDK versions not bumped since v1.0.0: the next tag will skip publishing every SDK change without an error** · important · open · effort S

- **Evidence:** sdk/node/package.json:3, sdk/python/pyproject.toml:3, sdk/ruby/prioby.gemspec:3, sdk/java/src/prioby/Agent.java:41 and sdk/dotnet/Prioby.csproj:12 are all at 0.1.0. `git diff --stat v1.0.0 HEAD -- sdk` shows 11 files, +1314/-80, including the Bun support. In .github/workflows/release.yml each publish job skips an existing version: npm `already on npm; exit 0`, pypi `skip-existing: true`, rubygems and maven curl-and-exit-0, nuget `--skip-duplicate`. The release checklist in CONTRIBUTING.md:82 does not mention SDK versions.
- **Impact:** A v1.1.0 tag goes green while npm, PyPI, RubyGems, NuGet and Maven keep the v1.0.0 SDKs. Bun users who install the 'prioby' package get no Bun support.
- **Fix:** Bump all five SDKs to 0.2.0 and add 'bump SDK versions' to the CONTRIBUTING.md release steps. Optionally, fail a publish job when sdk/<lang> changed since the previous tag but its version did not.
- **Verifier:** All five SDKs are at 0.1.0 (node package.json:3 name 'prioby', pyproject:3, gemspec:3, Agent.java:41, csproj:12). `git diff --stat v1.0.0 HEAD -- sdk` = 11 files, +1314/-80. Each release.yml publish step skips silently: :136 npm exit 0, :158 skip-existing, :181 RubyGems exit 0, :205 --skip-duplicate, :229 Maven exit 0. The CONTRIBUTING.md Releases paragraph (line 84 in the current file) says 'each at its own package version' but has no bump step.

#### OPS-5
**End-to-end test not re-run since the collector's sampling rewrite** · important · partial · effort S

- **Evidence:** The newest tests/e2e/results file is e2e-2026-12-17T13-52-37-493Z.json. The collector changed after that: a5d5fd04 and 676d201d, 2026-12-19 ('stacks drawn in proportion to duration to a budget', 'stacks walked to a budget'). tests/e2e/README.md S5 and S7 need counts within 2% of the app's own. scripts/check.sh says e2e is separate and not in CI.
- **Impact:** The overhead cut changed how stacks are recorded. No one has confirmed that the 15 user-facing scenarios (counts, ms per call, compare gate) still pass on main.
- **Fix:** Run `node tests/e2e/run.mjs` now and commit the result file, then move it into CI (OPS-4).
- **Verifier:** The newest file in tests/e2e/results is e2e-2026-12-17T13-52-37-493Z.json. The last commit touching that directory is 89fe9466 (2026-12-17). a5d5fd04 and 676d201d both landed 2026-12-19 05:33. 22 collector commits came after 2026-12-17 14:00. release-readiness.md:303 still cites the 12-17 15/15 runs, and NOTES.md has no later run. Status is effectively open for the current code; the harness exists, so partial is acceptable.

#### OPS-6
**-lock, -fileio and -in write to tracefs, but the start check only tests that tracefs exists; untested on AppArmor/SELinux hosts** · important · open · effort S

- **Evidence:** collector/check.go:79-81: the tracefs check is only exists('/sys/kernel/tracing/events'). collector/waits.go:96 (Kretprobe RetprobeMaxActive 4096) and :124-129 (OpenFile kprobe_events O_WRONLY), and collector/in.go:66-69 (the tcp_recvmsg kretprobe returns an error when the attach fails), write kprobe_events. waits.go:95 says 'it needs tracefs (checked at start)'. In deploy/compose.yml:51-73 the collector is not privileged and has no security_opt, so the host's default Docker LSM profile applies. docs/support.md:32 lists 'AppArmor/SELinux-enforcing hosts' as untested. SECURITY.md:16 says /sys/kernel/debug is needed only for the sched_process_free tracepoint.
- **Impact:** On a host whose LSM blocks writes under /sys/kernel/debug, -check reports 'ok', but -lock/-fileio skip their return probes and -in fails to attach. Users get missing data with no FAIL line pointing at the cause.
- **Fix:** When those flags are on, make the tracefs check open kprobe_events for writing and report FAIL/warn. Test on Ubuntu with AppArmor (OPS-4), document any security_opt needed, and correct SECURITY.md:16.
- **Verifier:** The gap is real, but the failure is louder than claimed. collector/check.go:79-81 only tests that tracefs exists. In waits.go the core -lock and -fileio kretprobes have why="" (lines 259, 261, 276, 278). An attach failure at :99-100 therefore returns an error and does not skip the probe. probes.go:46 passes that error to tracer.Enable, and main.go:402-404 logs 'probe <type> failed' and returns 1. -in's tcp_recvmsg kretprobe (in.go:66-69) fails the same way. So on a host whose LSM blocks writes to kprobe_events, `-check` reports ok, but the collector with -lock/-fileio/-in exits 1 and goes into a restart loop. That also stops fsync and net. The impact is a crash loop whose log names the attach error, with no check line pointing at tracefs write permission. It is not silent missing data. removeStaleKprobes (waits.go:123-130) ignores write errors. SECURITY.md:16 ('tracefs, for the sched_process_free tracepoint') is incomplete, and support.md:32 lists AppArmor/SELinux as untested. Caveat: I did not verify that Docker's default AppArmor profile denies this write (from memory, its `deny /sys/[^f]*/** wklx` rule would). The fix stands: do a write probe in the check when these flags are on, test on Ubuntu, and fix SECURITY.md.

#### OPS-7
**CI misses Kubernetes manifests, the demo-lab compose, Bun, the browser UI code and the compare Action** · important · partial · effort S

- **Evidence:** scripts/check.sh config() validates deploy/compose.yml (3 variants) and deploy/demo/compose.yml only. deploy/kubernetes/*.yaml and deploy/demo-lab/compose.yml are never parsed. `grep -rn bun .github scripts` matches only 'ubuntu', so the Node SDK's Bun path (bun:jsc, prioby_cpu) is never run. ui/app.js and ui/views.js get only `node --check`, and the only UI test is ui/server.test.mjs (31 tests, all pass locally). .github/actions/prioby-compare/action.yml is not exercised. There is no go vet or lint step.
- **Impact:** A broken manifest, a Bun regression in the SDK or a UI rendering bug reaches users with CI green. The OPS-1 pin/flag mismatch slipped through the same way.
- **Fix:** Add `kubectl apply --dry-run=client` or kubeconform on deploy/kubernetes, `docker compose -f deploy/demo-lab/compose.yml config -q`, a setup-bun step running `bun sdk/node/index.cjs`, and `go vet ./...` in the Dockerfile test stage.
- **Verifier:** Checked: scripts/check.sh config() lines 34-45 validate compose.yml (3 variants) and deploy/demo/compose.yml only. It never checks deploy/kubernetes/*.yaml or deploy/demo-lab. Grepping .github and scripts for bun, case-insensitive and excluding ubuntu, finds only release.yml 'bundle'. That means no Bun run. ui/*.js only get `node --input-type=module --check`. The only tests are ui/server.test.mjs and tools/compare/compare.test.mjs. No workflow uses .github/actions/prioby-compare. There is no vet or lint step in collector/Dockerfile, .github or scripts. I did not re-run the 31 UI tests. Status partial is fair.

#### OPS-8
**Kubernetes liveness probe depends on Parca: a Parca outage restarts every collector in the cluster** · important · open · effort S

- **Evidence:** deploy/kubernetes/prioby.yaml:73-77: livenessProbe exec `/prioby -server http://parca...:7070 -ping`, periodSeconds 300, default failureThreshold 3. collector/check.go has no Parca reachability check among its fatal start checks (lines 75-117), so restarted pods come up and fail again. docs/install.md:116 promises that 30 unsent windows are kept and resent while Parca is down.
- **Impact:** After about 15 minutes of Parca downtime, kubelet kills every node's collector at once. The resend buffer is lost and each node pays repeated eBPF reloads. The outage behaviour then differs from the documented one.
- **Fix:** Make liveness an httpGet on the collector's own :9464/status (the process is alive). Move the Parca write check to a readinessProbe, or drop it.
- **Verifier:** prioby.yaml:73-77: an exec liveness probe runs `/prioby -server ... -ping` every 300 s with the default failureThreshold. main.go:274-279 pings Parca only in -check mode. Normal start does not need Parca, so restarted pods start, collect, and are killed again after about 3x300 s. The claim that pods 'fail again' is right in that sense, though not at start. This contradicts install.md:116 (30 windows kept and resent), and a restart drops that buffer.

#### OPS-9
**Kubernetes tested only in a one-node kind cluster; no real or managed cluster, no Helm chart, manifests not in release assets** · important · partial · effort M

- **Evidence:** docs/kubernetes.md:7-8 ('Not yet tested on a real node'). docs/project/release-readiness.md:311 (Helm chart not started). release.yml 'GitHub release' attaches only deploy/compose.yml, parca-agent.yaml and parca.yaml, so docs/kubernetes.md:27,34 needs a clone of main. The DaemonSet in deploy/kubernetes/prioby.yaml has no priorityClassName, readinessProbe or updateStrategy.
- **Impact:** Teams on EKS, GKE or AKS are the main audience and run an untested path. They must apply manifests from a moving branch, and collectors can be evicted under node pressure.
- **Fix:** Attach deploy/kubernetes/*.yaml to the GitHub release, add priorityClassName: system-node-critical, and run the kind e2e plus one managed-cluster run. Add a Helm chart later if users ask for one.
- **Verifier:** docs/kubernetes.md:8 says 'Not yet tested on a real node'. release-readiness.md:311 says the Helm chart is not started, and :271 says B3 is not done on a real node. release.yml:100 attaches only deploy/compose.yml, parca-agent.yaml and parca.yaml. kubernetes.md:27,34 apply files from the repository. grep finds no priorityClassName or updateStrategy in deploy/kubernetes, and the only readinessProbe is in ui.yaml:54, so prioby.yaml has none.

#### OPS-10
**No tested way to run Parca with auth, TLS or durable storage: the only tested setup is localhost-only and in memory** · important · partial · effort M

- **Evidence:** docs/install.md:154 token proxy 'Not tested here'. docs/install.md:164 --enable-persistence 'Not tested here'. docs/kubernetes.md:62 NetworkPolicy 'not tested here'. deploy/compose.yml:36 agent --remote-store-insecure. deploy/compose.yml:88 'Data is lost when the container is removed'. SECURITY.md:30 says Parca's write endpoint has no authentication. SECURITY.md:36 says the UI's basic auth is plain text without TLS.
- **Impact:** Moving past a single test machine means building an unverified proxy, TLS and persistence setup alone. A mistake there exposes every profile (function names, file paths) or loses all data on restart.
- **Fix:** Ship and e2e-test a compose overlay with Caddy in front of Parca (TLS, bearer token, gRPC pass-through for the agent) and Parca persistence on a volume. Reference it from install.md.
- **Verifier:** Checked: install.md:154 (token proxy, 'Not tested here.'), install.md:164 (--enable-persistence, 'Not tested here.') and kubernetes.md:62 (NetworkPolicy, 'not tested here'). compose.yml:36 sets --remote-store-insecure and compose.yml:88 says 'Data is lost when the container is removed'. SECURITY.md:30 says WriteRaw has no authentication, and SECURITY.md:36 says 'basic auth is plain text without TLS'. Mitigation already in place: Parca and the UI bind to 127.0.0.1 by default (compose.yml:86 PARCA_BIND).

#### OPS-11
**Vulnerability reporting route in SECURITY.md is not confirmed enabled** · important · open · effort S

- **Evidence:** SECURITY.md:40 tells reporters to use GitHub private vulnerability reporting (Security tab). docs/project/release-readiness.md:310 says 'GitHub settings (vulnerability reporting, description, topics) | open: the owner's account'. Not checked against GitHub (no external calls in this review).
- **Impact:** If the setting is off, a reporter finds no 'Report a vulnerability' button and either gives up or files a public issue, which the policy forbids.
- **Fix:** Turn on private vulnerability reporting in the repository settings and mark the release-readiness row done, or add a fallback contact to SECURITY.md.
- **Verifier:** SECURITY.md:40 points reporters to GitHub private vulnerability reporting. release-readiness.md:310 lists 'GitHub settings (vulnerability reporting, description, topics)' as open, the owner's account. I could not check the setting itself, since that needs an external call. Caveat: the setting may already be on and the doc stale.

#### OPS-12
**Release and versioning are manual: 8 files of pins, local builds report 'dev', :latest moves on pre-releases** · nice · partial · effort S

- **Evidence:** `grep -rl 'prioby:v1.0.0|download/v1.0.0'` finds README.md, deploy/compose.yml, deploy/kubernetes/prioby.yaml and ui.yaml, docs/install.md, docs/kubernetes.md, docs/existing-parca.md, docs/how-to-use.md and release.yml, all bumped by hand per CONTRIBUTING.md:82. deploy/compose.build.yml:5-9 passes no VERSION build arg, so /status says 'dev' (GET /api/hosts: "version":"dev"). release.yml has the comment 'shortcut: a pre-release tag ... also moves :latest'.
- **Impact:** A missed pin is what produced OPS-1. Bug reports from source builds carry no version, as SUPPORT.md:29 notes.
- **Fix:** Add a small scripts/bump-version.sh that rewrites the pins, and a release job that fails when deploy/ pins differ from the tag. Pass VERSION from `git describe` in compose.build.yml.
- **Verifier:** Confirmed, with one more pin the finding missed. ui/app.js:234 hardcodes `const REL = ".../releases/download/v1.0.0"`. The CONTRIBUTING release grep only covers `README.md docs` plus the three deploy files, so this pin will be missed on the next release. Full pin list: README.md, ui/app.js, deploy/compose.yml, deploy/kubernetes/prioby.yaml and ui.yaml, docs/install.md, kubernetes.md, existing-parca.md, how-to-use.md, and release.yml (comment only, :5). deploy/compose.build.yml passes no VERSION build arg, and the Dockerfile default is ARG VERSION=dev at :10 and :21. Live /api/hosts reports "dev". release.yml:51 has the :latest pre-release shortcut. SUPPORT.md:29 asks reporters for the commit on self-built images.

#### OPS-13
**Ops docs contradict each other or are out of date** · nice · open · effort S

- **Evidence:** docs/install.md:34 'The first run builds the image' contradicts :16 'nothing is built'. docs/existing-parca.md:55 'upload volume per host has not been measured' contradicts install.md:166-173 (measured). docs/troubleshooting.md:21 says kind cannot work ('run on a real host'), but docs/kubernetes.md:111-125 gives the workaround. GPL-SOURCE.md:3 says 'v0.1.0 and later, once published'; :7 lists only fsync/net/calls, but collector/bpf also has lock, fileio, runq, in and grpc .bpf.c; :10 says the only vendored patch is ruby.go, but 2e9fcbfd and 23f94f49 also patch interpreter/dotnet/*.go and processmanager/processinfo.go. docs/compare.md:104 links ui.md#compare, but the heading is 'Compare builds' (ui.md:113); scripts/check-links.mjs passes because it does not check anchors. release-readiness.md:273 still says B5 SDK publish is 'open' after the v1.0.0 commit 'SDKs published'.
- **Impact:** Readers get conflicting instructions, e.g. on kind. The GPL source notice lists the wrong probes.
- **Fix:** Fix the listed lines, and make check-links.mjs check #anchors against the target file's headings.
- **Verifier:** Each item checked: install.md:16 says 'nothing is built' and :34 says 'The first run builds the image'. existing-parca.md:55 says 'has not been measured', while install.md:166-173 gives measurements. troubleshooting.md:21 says 'run on a real host or VM', but kubernetes.md:111-125 gives the kind workaround. GPL-SOURCE.md:3 says 'v0.1.0 and later, once published'. :7 lists only fsync/net/calls, but collector/bpf also has fileio, grpc, in, lock and runq .bpf.c. :10 names only ruby.go, but 2e9fcbfd touched interpreter/dotnet/{dotnet,instance,pe}.go and processinfo.go, and 23f94f49 touched processinfo.go. Those are Go files, so 'no GPL files changed' still holds. compare.md:104 links ui.md#compare, but the heading is '## Compare builds' (ui.md:113), and check-links.mjs:17 strips the #fragment. release-readiness.md:273 says B5 is open, after 2b6cb877 'SDKs published as prioby'.

#### OPS-14
**Dependabot misses the UI base image and the SDK package manifests** · nice · open · effort S

- **Evidence:** .github/dependabot.yml covers github-actions, gomod /collector, docker /collector and npm /lab only. ui/Dockerfile:3 pins node:24-slim by digest, and no entry updates it. The SDKs (sdk/python, sdk/ruby, sdk/dotnet with Lib.Harmony, sdk/node) have none.
- **Impact:** The UI image's Node base and the .NET SDK's dependency fall behind on security fixes unless someone checks by hand.
- **Fix:** Add docker /ui, nuget /sdk/dotnet and pip /sdk/python entries to dependabot.yml.
- **Verifier:** dependabot.yml covers only github-actions /, gomod /collector, docker /collector and npm /lab. ui/Dockerfile:3 pins node:24-slim by digest, and nothing updates it. Correction: sdk/python (pyproject:8 dependencies = []), sdk/ruby (no add_dependency) and sdk/node have no dependencies, so pip and npm entries would do nothing. The real gaps are docker /ui and nuget /sdk/dotnet, which has three PackageReferences: Microsoft.Diagnostics.NETCore.Client, TraceEvent, and Lib.Harmony 2.4.2 added after v1.0.0. Related stale line: CONTRIBUTING.md says the .NET SDK has 'two, MIT libraries from Microsoft', but it now has three, one not from Microsoft.

#### OPS-15
**No install path without Docker or Kubernetes: no binary in the release, no systemd unit** · nice · open · effort M

- **Evidence:** docs/project/release-readiness.md:69 and :311 ('Install without Docker (systemd, static binary)': not started). release.yml publishes only images and the three compose files; it attaches no prioby binary.
- **Impact:** Hosts that run services under systemd without Docker (common on VMs and bare metal) cannot install Prioby without building from source.
- **Fix:** Attach the CGO-free linux/amd64 and arm64 binaries already built in collector/Dockerfile to the release, plus a sample prioby.service with the needed capabilities.
- **Verifier:** release.yml:100 attaches only the three compose/agent/parca files. collector/Dockerfile:18 already builds a CGO_ENABLED=0 static /prioby per TARGETARCH. release-readiness.md:69 and :311 list install without Docker (systemd, static binary) as not started.

### Coverage vs other profilers (17)

#### COV-1
**Accuracy tables were never re-measured after the 2026-12-19 change to sampled stacks (or after the Go net/http and Bun JS CPU work)** · important · open · effort S

- **Evidence:** The newest judge result is lab/tool-matrix/results/fw-2026-12-17T05-55-47-479Z.json (go, java, python only). The commits that switched to budgeted, sampled stack walks (3d38b6fa, a5d5fd04, 676d201d) are dated 2026-12-19. docs/numbers.md:28-31 now says 'a function's share is an estimate on a busy host'. README.md:114-129 still prints per-function percentages from the old full-walk collector. git log -- lab/tool-matrix/results shows no judge run after 2026-12-17; only overhead runs on 12-18 and 12-19.
- **Impact:** The headline 'how much of the real wait each tool put on the right function' numbers describe a collector that no longer ships. On a busy host the shared-out estimates and '[not unwound]' frames (COV-3) could drop cells below the 10% line, and nothing would show it.
- **Fix:** Run fw-judge.mjs for all 8 targets plus bun-sdk and node-sdk with the shipped image and defaults, with the Online Boutique load running beside them, then update the README tables from that run.
- **Verifier:** Confirmed. The newest fw-*.json is fw-2026-12-17T05-55-47-479Z (only go-plain, java-plain and python-plain). The sampled-stack commits 676d201d and a5d5fd04 are dated 2026-12-19. On 12-18 and 12-19, git log -- lab/tool-matrix/results shows only overhead runs (78630a0f, 735dce5d). The Go net/http per-caller work (ee004368) is dated 12-18 and was never judged. docs/numbers.md:31 says shares are estimates on a busy host. Effort is probably closer to M than S: 10 targets, the README tables and the support tables all need redoing.

#### COV-2
**README and troubleshooting contradict support.md on Go network and Bun CPU** · important · open · effort S

- **Evidence:** README.md:103 says 'Go 4 of 5, missed network'. README.md:118 lists Go network as 'app only', and README.md:150 lists Go network as per-app only. docs/support.md:40 and docs/how-to-use.md:232 say net/http client requests are named on kernel 6.6+ (the lab Go getShippingQuote uses httpClient.Get, lab/tool-matrix/apps/go/main.go:105). docs/troubleshooting.md:39 still lists 'Go HTTP clients' as unnamed. README.md:110 says 'Bun 2 of 5, missed ... CPU', while CHANGELOG Unreleased and docs/sdk/node.md (Bun section) say the SDK now names JS CPU (prioby_cpu).
- **Impact:** Users and evaluators get two answers to 'does Prioby name Go HTTP waits / Bun CPU', and the public comparison understates the product in some places and is unverified in others.
- **Fix:** After the COV-1 rerun, update the README language tables, the Support table and troubleshooting.md:39 from the measured cells.
- **Verifier:** Confirmed. README.md:103 says Go is '4 of 5 · missed network', :118 says Go Network: Prioby 'app only', and :150 lists Go under per-app-only network. :110 says Bun 'missed ... CPU'. docs/support.md:40 and how-to-use.md:231 (the Go row, not :232) say net/http client calls are named on kernel 6.6+. troubleshooting.md:39 still lists 'Go HTTP clients' as unnamed. The lab Go app calls httpClient.Get at main.go:105. CHANGELOG.md:5 announces 'Bun functions named' (prioby_cpu). The README cells come from the 12-17 runs, which predate ee004368 (12-18).

#### COV-3
**Host-wide coin budget leaves quiet apps' waits under '[not unwound]' (known item, confirmed live)** · important · open · effort M

- **Evidence:** collector/sample.go:55-74: one shift per event kind (net, connect, dns, in) for the whole host, with budget = walksPerCPU(2) x NumCPU. There is no per-process floor. docs/numbers.md:31 describes the '[not unwound]' fallback. Live: GET /api/app?container=fw-platform-restate&since=15m&match=auto shows Incoming requests '[not unwound]' 465 calls/5.85 s against 110 named. demo-store Incoming shows '[not unwound]' 24. fw-server shows network '[not unwound]' 1,796 calls/477 s and failed calls '[not unwound]' 180/240 s.
- **Impact:** On a shared host, low-traffic services, which are often the slow ones users are hunting, get exact totals but no function, the same result as stock tools.
- **Fix:** Add a per-process (or per-cgroup) floor, for example always walk the first N events of each process and kind per 10 s window, before the host-wide coin applies.
- **Verifier:** Confirmed with a caveat. collector/sample.go:55-58 has one stream per kind (net, connect, dns, in) for the whole host. tickStreams sets budget = walksPerCPU(2, sample.go:16) x NumCPU, and there is no per-process floor. The live numbers must be read without match=auto, because with match=auto restate's scope is now ^main and every wait list is empty. GET /api/app?container=fw-platform-restate&since=15m gives Incoming '[not unwound]' 472 calls / 7.37 s. demo-store gives Incoming '[not unwound]' 23 and DNS '[not unwound]' 12. Caveat: fw-server's network wait being 100% '[not unwound]' (2,002 calls / 508 s, no named row at all) is a documented Bun limit (docs/sdk/node.md:107: 'The collector's own network waits stay [not unwound]'), not evidence of the coin budget. Use restate and demo-store as the evidence.

#### COV-4
**The page's own-code scope ('match=auto') is null for most non-Go apps and wrong for containers with Go helpers** · important · open · effort M

- **Evidence:** ui/server.mjs:107-114: the scope is Go 'main' or a root equal to a container-name word. ui/server.mjs:127: hotOf returns no 'hot' when there is no scope. Live with match=auto: match=null and hot=[] for fw-server, bun-shop (Bun), ob-currencyservice, ob-paymentservice (Node), ob-adservice (Java), ob-emailservice (Python), fw-platform-restate (Rust). fw-server CPU is then topped by '<anonymous>' 0.74, '(native)' 0.65 and processTicksAndRejections 0.65, and ob-currencyservice by el0t_64_sync_handler. fw-platform-postgres gets match '^main[./]' from runc's Go 'main.parseSignal' (the roots list includes github.com/opencontainers/runc/libcontainer), so its own-code CPU shows only main.parseSignal 0.07.
- **Impact:** For JS, Bun, Java, Rust and most Python apps, the app page headline is empty and the function tables are led by runtime and kernel frames. For C apps with a Go helper in the container, the real code is hidden.
- **Fix:** Add per-language rules: JS frames whose file is outside node_modules and runtime paths, a Java package root other than java/jdk/sun/io.grpc, the Rust crate named like the binary. Ignore processes that are not the container's main process (runc, healthchecks) when choosing a root.
- **Verifier:** The gap is real, but one fact has changed. ui/server.mjs:107-112 sets scope to Go 'main' or a root matching a container word, and hotOf (:119-127) adds nothing to hot when re is null. Live with match=auto: match=null and hot=0 for fw-server (CPU led by processTicksAndRejections 0.71, <anonymous> 0.70, (native) 0.70), bun-shop ((native) 0.59 above handleOrder 0.355), ob-currencyservice and ob-paymentservice (el0t_64_sync_handler first), ob-adservice, ob-emailservice and ob-redis-cart. Correction: fw-platform-restate now has match '^main[./]' (its roots include github.com/opencontainers/runc/libcontainer), not null. Its CPU shows only main.parseSignal at 0.009, and every wait section is empty. So restate belongs with postgres (match '^main[./]', main.parseSignal 0.041) in the 'wrong scope from the runc helper' group, which makes that part worse than reported. Also, numbers.md:58 says 'The Prioby page scopes an app to its own code, so [idle pools] stay out of its functions'. That is false for these apps.

#### COV-5
**Ruby has no CPU profile at all** · important · open · effort M

- **Evidence:** README.md:109 says 'Ruby 4 of 5, missed CPU'. lab/tool-matrix/results/fw-2026-12-17T05-10-27-028Z.json has ruby-plain cpu/parca=n 0%. docs/project/NOTES.md:349 says stock Parca for Ruby stays at 0% because the agent ships the unpatched library (arm64 offset 1320 instead of 1328, and native resume). CPU for every language comes from the stock agent (support.md:78).
- **Impact:** Ruby users get waits but no 'which method burns CPU', which is the first thing any profiler user (rbspy, Pyroscope, Datadog) expects.
- **Fix:** Send the two library fixes upstream to the Parca/OTel profiler. Until then, let the collector, which already has the patched library, emit Ruby CPU samples, or document the gap in support.md's table.
- **Verifier:** Confirmed. README.md:109 says Ruby 'missed CPU'. In fw-2026-12-17T05-10-27, the ruby-plain cpu cell has parca verdict n, share 0. NOTES.md:349: 'Stock Parca for Ruby stays at 0% ... the stock agent ships the unpatched library. Only our collector has the fix.' The patch is the gc_objspace offset 1320 to 1328 (NOTES.md:345). I did not find 'native resume' on the cited line, so drop that detail or cite where it is. support.md:78 confirms CPU comes from the stock agent for every language but Bun.

#### COV-6
**Off-CPU data that the docs rely on (Java HTTP, async Rust network) never appears on the Prioby page, and at shipped settings it is about 10% of real time** · important · open · effort M

- **Evidence:** README.md:112/150 and docs/support.md:42 say Java network is 'named by the stock agent's off-CPU data'. ui/server.mjs has no wallclock or off-CPU query (grep finds none). ui/app.js:48 only gives the type a label for Explore. deploy/compose.yml:37 sets --off-cpu-threshold=0.1, and docs/numbers.md:33 says Parca's values are then about 10% of the real time. fw-2026-12-17T05-10-27-028Z.json at shipped settings: java net/parca y 12%, rust net-async/parca y 11%.
- **Impact:** A Java or async-Rust user who opens the app page sees their HTTP wait only per app. The 'named' claim holds only if they go to Explore, pick the agent's wallclock type and multiply by 10.
- **Fix:** Show the agent's off-CPU per function on the app page in its own section, scaled by 1/threshold and labelled as sampled. Otherwise reword the README/support claims to 'in Explore, sampled'.
- **Verifier:** Confirmed. grep for wallclock|off-cpu|offcpu|off_cpu in ui/server.mjs finds nothing. ui/app.js:48 only labels parca_agent:wallclock for Explore. deploy/compose.yml:37 has --off-cpu-threshold=${OFF_CPU:-0.1}, and numbers.md:33 says the values are then about 10% of real time. fw-...05-10-27: java net parca '12% of the true 92183 ms (off-CPU)', rust net-async parca '11% of the true 113226 ms'. README.md:112 and :150 and support.md:42 still say Java network is 'named by the stock agent's off-CPU data'.

#### COV-7
**Memory coverage is uneven and partly hidden: Go, Java and .NET memory never show on the Apps list, and Python's 'Memory in use' is a 0.2 s window** · important · partial · effort M

- **Evidence:** ui/server.mjs:215,238: the Apps list and memory tile read only prioby_memory inuse_space. Java and .NET send alloc_space (docs/sdk/README.md:82-83) and Go's scraped 'memory' type is never read, yet the tooltip at ui/app.js:302 says memory comes from the SDK for Java and .NET. Go memory needs an app code change (net/http/pprof) and a scrape block that ships commented out (deploy/parca.yaml, docs/install.md:177). Rust, C and C++ have no memory source (support.md:41). Live /api/apps: memBytes null for every app except ob-recommendationservice (Python SDK) at 13,886 bytes, the live bytes of objects allocated in a 0.2 s window (docs/sdk/README.md:80), shown as 'Memory in use'.
- **Impact:** Users expect a heap per app like pprof or Pyroscope. Most apps show '—', and the one number shown is off by orders of magnitude from the process's real memory.
- **Fix:** Show the Java/.NET allocation rate and Go's scraped heap on the app page. Label Python and Ruby memory as 'sampled share by function', not 'memory in use'. Document 'no memory' for Rust/C in support.md.
- **Verifier:** Partly wrong. Only the Apps list (ui/server.mjs:215, :238) reads prioby_memory inuse_space alone, so Java and .NET (alloc_space) show '—' there while the tooltip at ui/app.js:302 says memory comes from the SDK for Java and .NET. The app page does show alloc_space: it uses compare.mjs collect, which queries every prioby_memory sample type (tools/compare/compare.mjs:231, :235), and /api/sdk does the same (server.mjs:378). Go's scraped 'memory' type is read nowhere outside Explore, which is correct as reported. The deploy/parca.yaml:8-23 scrape is commented out. Live /api/apps: memBytes is null for every app except ob-recommendationservice, now 39,914 bytes (it varies). docs/sdk/README.md:80 confirms that number is the live bytes of objects allocated in a 0.2 s window.

#### COV-8
**Python SDK memory is always on, with no switch, and costs 19-28% of throughput** · important · open · effort S

- **Evidence:** sdk/python/prioby/__init__.py reads only PRIOBY_COUNT (211), PRIOBY_VERSION/SERVICE (262-265), PRIOBY_TOKEN (294), PRIOBY_SERVER and FLUSH (341-342), and PRIOBY_SDK_ENABLED (444). There is no memory toggle. docs/sdk/README.md:95 gives -19%, -25% and -28%, with async hooks alone at -5%. docs/project/release-readiness.md:96 says 'decide the default' and is still open.
- **Impact:** Python users who want only async waits named pay a large throughput cost or cannot use the SDK.
- **Fix:** Add PRIOBY_MEMORY=0 (or make memory opt-in) and print it in the startup line.
- **Verifier:** Confirmed. In sdk/python/prioby/__init__.py the only env reads are PRIOBY_COUNT (211), PRIOBY_VERSION/SERVICE (262-265), PRIOBY_TOKEN (294), PRIOBY_SERVER/FLUSH (341-342) and PRIOBY_SDK_ENABLED (444). tracemalloc starts unconditionally at 320-324. docs/sdk/README.md:95 gives -19%, -25% and -28%, and 'Async hooks alone, no memory: -5%'. release-readiness.md:96 says 'no per-feature switch ... Decide the default'. A startup line already exists ('memory: on', docs/sdk/python.md:41), so the fix only needs the switch.

#### COV-9
**Bun is still the weakest runtime: no memory, disk waits never named, native time and Workers unnamed** · important · partial · effort M

- **Evidence:** Live /api/apps: bun-shop and fw-server have sdk=true and memBytes=null. docs/sdk/node.md (Bun section) says: memory off (no HeapProfiler.startSampling), native time stays as kernel frames and addresses, Worker threads are neither sampled nor timed, and it depends on the internal bun:jsc module. README.md:127 lists Bun disk as 'counted, not named', and fw-2026-12-17T05-10-27-028Z.json has bun disk/fw=n 0%. The SDK has no fs hook (the hooks listed are fetch, http, pg, ioredis, Bun.sql, postgres.js, Bun.redis, node-redis).
- **Impact:** A Bun app gets JS CPU and async DB/HTTP names only with the SDK. Its fsync waits, memory and Worker code stay unnamed even then.
- **Fix:** In the SDK under Bun, wrap fs.fsyncSync, fsync and fdatasync (and their promise forms) to time them under the caller as prioby_async kind=fsync. Document the memory gap in support.md as an open item tied to the Bun version.
- **Verifier:** Confirmed. Live /api/apps: bun-shop and fw-server have sdk=true and memBytes=null. docs/sdk/node.md:98 says memory is off (no HeapProfiler.startSampling). :107 says native time stays as kernel frames and addresses and the collector's network waits stay [not unwound]. :108 says Worker threads are not sampled or timed. sdk/node/index.cjs requires node:fs only for helpers (lines 107, 416, 457, 494); it has no fsync hook. README.md:127 says Bun disk is 'counted, not named', and the 05-10-27 bun disk cell is fw '0% of the true 1587 ms'.

#### COV-10
**Bun JS CPU (prioby_cpu) has no ground-truth measurement and is missing from the profile-type glossary** · important · open · effort S

- **Evidence:** lab/tool-matrix/fw-judge.mjs:43 has bun-sdk with sdk:["db","net"] only, and grep for prioby_cpu in fw-judge.mjs finds nothing. docs/numbers.md:5-20 lists every prioby_* type except prioby_cpu (grep finds prioby_cpu only in docs/sdk/spec.md, docs/sdk/node.md and CHANGELOG). The only check is the self-check in node.md ('checks that prioby_cpu names it').
- **Impact:** The newest headline feature ('Bun functions named') is the only signal type without a measured accuracy, and users reading numbers.md cannot learn what prioby_cpu counts.
- **Fix:** Add a cpu cell to the bun-sdk judge target that reads prioby_cpu for scoreOrders, and add a prioby_cpu row to numbers.md.
- **Verifier:** Confirmed. lab/tool-matrix/fw-judge.mjs:43 has bun-sdk with sdk:["db","net"], and grep finds no prioby_cpu in fw-judge.mjs. The docs/numbers.md profile-type table (lines 5-19) has no prioby_cpu row. grep -l prioby_cpu over docs, README and CHANGELOG finds only docs/sdk/node.md, docs/sdk/spec.md and CHANGELOG.md. Severity important is defensible because this is the headline Bun feature. Nice would also be fair.

#### COV-11
**Network wait per function is still missing without an SDK for Node, Bun, Java, async Rust and writer-thread libraries** · important · partial · effort L

- **Evidence:** docs/support.md:40-50: Node and Bun are 'app only'. Java is 'app only by Prioby'. Rust async network is 'app only'. Lettuce and Netty writer threads are not followed (only StackExchange.Redis). Pipelined Redis is miscounted (docs/numbers.md:41: 3,947 rounds for 4,090 commands). NOTES.md:797 'Still open': HTTP/2 via golang.org/x/net/http2, gRPC NewStream/SendMsg, gRPC dport. Done so far: Go gRPC and net/http, .NET, Python and Ruby.
- **Impact:** For Node, the second most common backend runtime, and for JVM apps on Netty/Lettuce/Reactor, the core promise ('the function behind the network wait, no code change') does not hold.
- **Fix:** Decide per runtime: extend the hand-off follow (futex_wake_mark) to Netty and Lettuce thread names, add Java SDK hooks for Netty/Reactor clients, and state the Node/Bun SDK requirement in the README headline table.
- **Verifier:** Confirmed. support.md:40-48 lists Node and Bun network as app only, Java as 'app only by Prioby', and Rust async as app only. :50 says Lettuce and Netty are not followed. numbers.md:41 gives 3,947 rounds for 4,090 commands. NOTES.md:797 lists the open items as cited. Correction to the fix: NOTES.md:767 says Lettuce and Netty writer threads are 'woken through an eventfd, not a futex', so extending futex_wake_mark by thread name will not work. The follow needs an eventfd wake path. Effort L stands.

#### COV-12
**Incoming requests are seen for HTTP/1.x cleartext only: gRPC, HTTP/2 and HTTPS servers are invisible** · important · open · effort M

- **Evidence:** docs/support.md:64 and docs/numbers.md:45 say 'Not seen: HTTPS, HTTP/2 and gRPC servers'. Live: of the Online Boutique services queried with /api/app?...&match=auto, only ob-frontend (HTTP/1) has an 'Incoming requests' section. ob-cartservice, ob-currencyservice, ob-adservice, ob-paymentservice, ob-emailservice and ob-recommendationservice (all gRPC servers) have none.
- **Impact:** In gRPC microservice estates, per-route latency and error share, a RED view users expect, is missing for every backend service.
- **Fix:** Time Go gRPC server handlers with the existing uprobe_multi approach (grpc.(*Server).handleStream or processUnaryRPC). For other languages, use the SDKs' server hooks.
- **Verifier:** Confirmed. support.md:64 and numbers.md:45 say HTTPS, HTTP/2 and gRPC servers are not seen. Live GET /api/app?container=X&since=15m (no match): ob-frontend has 15 Incoming rows (151,245 calls). ob-cartservice, currencyservice, adservice, paymentservice, emailservice, recommendationservice, checkoutservice, shippingservice and productcatalogservice all have 0. -in is on, since restate and demo-store show Incoming. Note: the SDKs have no server hooks today, so the non-Go half of the fix is new work, and effort is more like M-L.

#### COV-14
**Lab covers one glibc image and one version per runtime; musl and other runtimes are undocumented, and unnamed '?' frames appear live** · important · open · effort M

- **Evidence:** lab/tool-matrix/apps/*/Dockerfile are all Debian/glibc with floating tags (oven/bun:1, golang:1, node:24-slim, python:3.12-slim, ruby:3.3-slim, eclipse-temurin:21-jre). musl is documented only for Python (docs/numbers.md:60, support.md:66). Ruby names were verified on 3.3 arm64 only (NOTES.md:351). grep for php, deno, erlang, beam, perl, graalvm, pypy or jruby in README.md, docs/*.md and docs/sdk/*.md finds nothing. release-readiness.md:87 says those unwinders are 'on but never tested'. Live CPU shows '?' frames: ob-redis-cart '?' 0.32 under aeMain, and fw-platform-postgres '?' 0.05.
- **Impact:** Alpine-based Node, Java and Ruby images and other Ruby or Python versions are common in production, and users cannot tell from the docs what they will get. Unnamed '?' frames have no explanation in troubleshooting.
- **Fix:** Add an Alpine variant and one older LTS version per language to the judge. Add an 'other runtimes: untested' line and a '? frames' entry (no symbols, no unwind tables) to support.md and troubleshooting.md.
- **Verifier:** Confirmed with a caveat. Every lab Dockerfile FROM line is Debian or glibc with a floating tag: oven/bun:1, golang:1, node:24-slim, python:3.12-slim, ruby:3.3-slim, eclipse-temurin:21-jre, rust:1-bookworm, dotnet 10.0. musl is mentioned only for Python (support.md:66). grep for php|deno|erlang|beam|perl|graalvm|pypy|jruby in README.md, docs/*.md and docs/sdk/*.md finds nothing. release-readiness.md:87 says 'Unwinders are on but never tested or mentioned'. Live: ob-redis-cart CPU has '?' at 0.26. The fw-platform-postgres '?' frame did not reproduce in the current 15-minute window. Severity is arguably nice for the runtime list and important only for Alpine.

#### COV-16
**Java CPU names are lost after stock-agent restarts until the JVM restarts; root cause unknown and not in troubleshooting** · important · open · effort M

- **Evidence:** docs/project/NOTES.md:404-405 (P11): 'after several agent restarts against the same running JVM, the agent stops naming that JVM's frames until the JVM restarts. Root cause not known.' docs/troubleshooting.md:38 covers unnamed Java frames only through CAP_CHECKPOINT_RESTORE and does not mention this.
- **Impact:** Every agent upgrade or DaemonSet rollout can silently drop Java CPU names for long-running JVMs.
- **Fix:** Reproduce it with the shipped agent, report it upstream, and add a troubleshooting entry ('restart the JVM after an agent restart if Java CPU shows 0%').
- **Verifier:** Confirmed. The finding is at NOTES.md:405 (the evidence on :404 shows Java CPU going to 0% after an agent recreate and back to 24-65% after a JVM restart). grep for 'agent restart|restart the JVM|restarts' in troubleshooting.md and support.md finds only an unrelated tracer-restart row (troubleshooting.md:25). troubleshooting.md:38 covers only CAP_CHECKPOINT_RESTORE. This is a stock-agent bug, so the Prioby-side work is a troubleshooting line (S) plus an upstream report.

#### COV-13
**Lock, file I/O and run-queue waits are unmeasured for Java, .NET, Rust, C and Node, and idle pools count as contention** · nice · partial · effort M

- **Evidence:** docs/support.md:66: 'Java, .NET, Rust, C and Node.js were not tested for these three, and their idle thread pools still count as lock waits'. docs/numbers.md:58: Online Boutique idle pools were 390 to 1,830 s per service in 140 s. Only Go idle threads are filtered (numbers.md:57).
- **Impact:** For lock contention per language (async-profiler's lock mode, Datadog's lock profiles), users of JVM and .NET get futex totals dominated by idle workers and no measured accuracy.
- **Fix:** Add lab cases for a JVM monitor, a .NET lock and a Rust Mutex. Filter known idle park sites per runtime (Unsafe.park under ThreadPoolExecutor.getTask, the .NET TP worker wait) the way Go's are filtered.
- **Verifier:** Confirmed. support.md:66 says 'Java, .NET, Rust, C and Node.js were not tested for these three, and their idle thread pools still count as lock waits'. numbers.md:58 gives 390 to 1,830 s per service in 140 s. numbers.md:57 says only Go idle threads are filtered. Related: the numbers.md:58 mitigation ('the Prioby page scopes an app to its own code') does not apply to these apps, because match=auto is null for them (COV-4). That makes this closer to important on the app page.

#### COV-15
**Python and Ruby disk accuracy in the README is a judge artifact (GIL/GVL), published without the caveat** · nice · open · effort S

- **Evidence:** README.md:121 gives Python disk 51% and README.md:126 gives Ruby disk 29%. Recent runs give Python disk 36%, 46% and 40% (fw-...05-10-27, 05-15-36, 05-55-47) and Ruby 19% (05-10-27). docs/project/NOTES.md:348 says the /stats time includes GIL/GVL waits behind /cpu requests, that fsync time does not change, and to read the percentages from a --kinds disk,db,net run (Ruby 79%, Python 85%).
- **Impact:** The lowest cells in the public table make Prioby look weak at disk for Python and Ruby for a reason the notes say is the test, not the tool.
- **Fix:** Print the wait-only run's percentages with a footnote, or change the judge to time fsync alone inside the app's /stats.
- **Verifier:** Confirmed. README.md:121 shows Python disk 51% and :126 shows Ruby 29%. The result files give python-plain disk 36% (05-10-27), 46% (05-15-36) and 40% (05-55-47), and ruby-plain disk 19% (05-10-27). NOTES.md:348 explains the GIL/GVL effect and says to read these from a --kinds disk,db,net run. The README carries no such caveat.

#### COV-17
**Signals that traditional profilers have are missing, or reachable only in Explore** · nice · partial · effort M

- **Evidence:** Go block, mutex, goroutine and heap profiles come only from an app-side net/http/pprof plus a commented-out scrape (deploy/parca.yaml, docs/install.md:177). The app page and compare read only prioby_memory for memory (ui/server.mjs:215; tools/compare/compare.mjs:231), so scraped Go profiles show only in Explore (ui/app.js:688). There is no exception or error profile and no thread or goroutine count signal (grep for exception, goroutine count or thread count in README.md, docs/*.md and docs/sdk/*.md finds only install.md:177). Live memory and allocations are split by language (docs/sdk/README.md:76-83), never both. Go WaitGroup, Cond and time.Sleep are not timed (support.md:76).
- **Impact:** Users coming from pprof, async-profiler, Datadog or Pyroscope look for allocations as well as heap, goroutine and thread counts, and exceptions, and find none, or find them only in a generic flame-graph view.
- **Fix:** Surface Go's scraped profiles (heap, allocs, mutex, block, goroutine count) on the app page when present, and list these signals as not covered in support.md.
- **Verifier:** Confirmed. deploy/parca.yaml:8-23 has the Go pprof scrape (memory, block, mutex, goroutine) commented out, and install.md:177 says to uncomment it. The UI reads only prioby_memory and prioby_cpu types outside Explore (server.mjs:215, :378; compare.mjs:231), so scraped Go profiles appear only in Explore. support.md:76 says sync.WaitGroup, sync.Cond and time.Sleep are not timed. I did not separately verify that no doc mentions exceptions or thread counts. The claim is plausible but rests on the reviewer's grep.

### Missed topics (critic) (12)

#### CRT-1
**The page offers 'Last 24 hours' and 'Last 7 days', but the lab's Parca holds only about 1.2 hours, and the page never says where data starts** · important · open · effort S

- **Evidence:** GET /api/apps?since=24h: the first bucket with data is 38 of 40, starting 2026-12-19T13:51Z, with now at 15:03Z. Parca's /metrics process_start_time_seconds is 2026-12-18T21:23Z, so Parca has run for about 17.7 h but kept about 1.2 h. GET /api/apps?since=7d: all data falls in the last of 40 buckets. ui/index.html:235-236 offers 24h and 7d. ui/app.js has no marker for the oldest data. docs/install.md:160-163 explains Parca's memory limit only in prose.
- **Impact:** A 24 h or 7 d chart looks like the app was idle and then spiked. Comparing a version deployed even a few hours ago fails with 'no CPU profiles for … version X'. The user cannot tell missing data from no activity.
- **Fix:** Find the oldest point once (one series query over the widest range), draw a 'data starts here' marker, and warn in the compare version picker when a version is older than that. Add sizing guidance based on measured series counts, not only memory.

#### CRT-2
**Slow-call labels (start, duration) make every slow call its own Parca series; the limits table does not count them** · important · open · effort M

- **Evidence:** collector/profile.go:338-340 sets labels["start"] and labels["duration"] on every prioby_slow series. GET /api/values?type=prioby_slow:net_wait:nanoseconds:calls:count:delta&label=start returned 7,152 distinct values for since=15m and 13,613 for since=1h. docs/install.md 'Limits' says 'Series per window: not capped, one series per (process, port)' and leaves slow calls out. docs/existing-parca.md:55 says 'two profile types per process'. The other side of this, Parca's 1.2 h retention, is in CRT-1. That these series take a large share of Parca's memory is not measured.
- **Impact:** Parca's series index grows with every slow call, about 5 per process every 10 s. That likely shortens how far back users can look, and nothing in the docs warns operators who size Parca for an existing fleet.
- **Fix:** Measure Parca memory and retention with slow calls on and off. Then make slow calls opt-in or cut them to 1 per window, and add them to the Limits table and existing-parca.md 'Storage'.

#### CRT-3
**App page drops wait time whose stack has no named frame, with no row or note, so the table disagrees with the tiles** · important · open · effort S

- **Evidence:** GET /api/apps?since=15m shows bun-shop netNs 189.0 s and fw-server 611.4 s. GET /api/app?container=bun-shop&since=15m lists one network row, '[not unwound]' 2.2 s. fw-server lists one row, '[not unwound]' 527.9 s. GET /api/flame with the bun-shop network query: 186.9 s of the 189.0 s sits under hex frames (0x39de5bb > 0x8265b > …) and then kernel frames. tools/compare/compare.mjs:85-93 (fnTotals) adds every sample to total but gives no function to an all-address stack. The /api/app response has no wait totals (keys: sides, cpu, waits, memory, cpuTotalNs, …). ui/app.js:385 builds the tiles from the apps list.
- **Impact:** For Bun (and any unsymbolized code), the tile shows 189 s of network wait while the function table accounts for 2 s. Users conclude that the table is wrong, or that the wait is tiny.
- **Fix:** In compare(), add an '[unnamed frames]' row for each kind (kind total minus the named rows), or show 'n% of this wait is attributed' above each table.

#### CRT-4
**UI server sends unbounded, uncached, uncancelled queries to Parca; time range has no upper bound; a cold /metrics scrape took 24 s** · important · open · effort M

- **Evidence:** tools/compare/compare.mjs:236: collect() runs all queries at once with Promise.all (cpu, calls, slow, jsCpu, 15 WAITS × 2, memory types: about 37 merges). ui/server.mjs:121: hotOf() runs about 31 more at once, so one /api/app call is about 68 Parca merges. There is no cache across requests (only the types cache at server.mjs:60-64). server.mjs:476-493 does not abort when the browser goes away, and compare.mjs:155 lets each query run up to 120 s. server.mjs:49-52 accepts any since (e.g. 9999d). Live: GET /metrics took 24.17 s (cold, 35 apps); the next scrape took 0.003 s. docs/api.md:71 cites 12 s for 20 apps.
- **Impact:** A few users clicking around, or a Prometheus restart, can put hundreds of merge queries on Parca at once, and queries for closed pages keep running. A cold /metrics scrape fails at Prometheus' default 10 s timeout.
- **Fix:** Put one global semaphore in parcaClient.get, pass an AbortSignal tied to req 'close', cap the range (e.g. 7d), and add a short cache keyed by URL for /api/app and /api/apps.

#### CRT-5
**Bun: with the documented settings, a busy Worker thread grows the JSC sampler buffer without limit; only a doc sentence guards against it** · important · open · effort S

- **Evidence:** docs/sdk/spec.md:92: 'never in a Worker, where the preload does not run: a busy Worker's buffer grows without limit … not in apps with busy Worker threads'. docs/sdk/node.md:108 says the same. docs/how-to-use.md:255 gives BUN_JSC_useSamplingProfiler=1 as the Bun recipe. sdk/node/index.cjs never handles Workers: grep -i worker finds nothing; the only references to the sampler variable are lines 17 and 310 (the startup warning).
- **Impact:** An app that starts using Workers later, or a user who skips the note, leaks memory in production until the process is OOM-killed. The SDK says nothing.
- **Fix:** In the preload, wrap globalThis.Worker so that the first Worker prints one warning on stderr (or stops the sampler), and add the case to the Bun self-check.

#### CRT-6
**Incoming-request route labels keep emails, JWTs and dashed or dotted tokens in the path verbatim** · important · open · effort S

- **Evidence:** collector/in.go:204-213 replaces a path segment only when isID() is true. in.go:216-241: isID accepts all digits, hex of 16 digits or more, a UUID, or token(). in.go:243-258: token() returns false for any character that is not a letter or digit. So 'alice@example.com' ('@', '.') and a JWT 'eyJhbGciOi….….' ('.', '-', '_') stay in the label. SECURITY.md:28 says 'No SQL text, request data … are read'. (TRK-8 covers the SECURITY.md wording; this is the redaction code.)
- **Impact:** With -in on, user emails, reset or magic-link tokens and session IDs in URL paths are sent to Parca as label values, shown in the UI's Routes table and kept as long as Parca keeps data. They also fill the 100-route cap, so real routes become 'other'.
- **Fix:** In isID, treat a segment as :id when it contains '@', has 3 dot-separated base64url parts, or is 20+ characters of [A-Za-z0-9_-]. Add these cases to in_test.go.

#### CRT-8
**Versions of supported Parca and agent are not stated for users adding Prioby to a Parca they already run** · important · partial · effort M

- **Evidence:** docs/upgrade.md:7: 'Tested together: Parca server v0.30.1, parca-agent v0.52.1. Other versions have not been tested.' docs/existing-parca.md (whole file, 56 lines) states no required versions, and its 'Storage' section (line 55) still says 'two profile types per process'. collector/go.mod:5-7 vendors the profiler pinned to parca-agent v0.52.1's fork, and the collector runs it next to whatever agent version the user has.
- **Impact:** Existing Parca users, the main install path for a companion tool, cannot tell whether their versions work. If their versions differ from the tested pair, nothing covers what happens, and the storage guidance understates the load.
- **Fix:** State the supported versions in existing-parca.md. Run the collector against one older and one newer Parca and agent, and record the results. Update 'Storage' with the current profile types and the slow-call series (CRT-2).

#### CRT-7
**An app's network waits include the SDK's own uploads to Parca** · nice · open · effort S

- **Evidence:** Live, GET /api/chart?by=dport over each app's network query, 15 m: bun-shop 7081 187.67 s and 7070 1.41 s (the SDK's writeraw to Parca). For ob-recommendationservice the only network wait is 1.39 s to port 7090 (I took 7090 to be the lab Parca's port from the task brief and did not check it inside the container). docs/project/release-readiness.md:86 lists 'Own traffic: SDK uploads to Parca show as app network waits' and §12 never closes it. grep of collector/*.go and docs/ finds no exclusion or mention.
- **Impact:** Apps with an SDK show Parca as a dependency they wait on. The time is counted in the apps list netNs and in /metrics prioby_app_wait_seconds, and for quiet apps it can be their only network wait.
- **Fix:** In the collector, drop rounds to the -server host:port, or mark them (e.g. proto="prioby") so the UI leaves them out. Mention it in the troubleshooting doc.

#### CRT-9
**No health alerts shipped for the data pipeline; SDK upload failures are not counted anywhere** · nice · open · effort S

- **Evidence:** docs/install.md:118 lists the collector metrics (prioby_last_write_timestamp_seconds, prioby_windows_dropped_total, …) but no alert uses them. docs/api.md:82-88 has one example alert, for slow app functions only. git ls-files has no alert-rules file, ServiceMonitor or dashboard (grep alert|rules|grafana|prometheus: none). The deploy/kubernetes/prioby.yaml:62 metrics port has no scrape config. docs/sdk/spec.md:46: on error the SDKs 'drop the batch, log once per minute', with no counter. sdk/node/index.cjs:374-376, sdk/python/prioby/__init__.py:327-328 and sdk/dotnet/Sdk.cs:65 drop the batch with only a warning.
- **Impact:** A stalled collector, Parca outages, the agent's CPU gaps after a redeploy (COL-7) or an SDK that fails every upload go unnoticed until someone opens the page and sees gaps.
- **Fix:** Ship deploy/prometheus-rules.yaml with 3 alerts: last write older than 2 min, windows dropped rising, unjoined rising. Show each SDK sender's 'last seen' age as stale on the SDK page.

#### CRT-10
**Series carry no collector version, so data before and after a collector change mixes in compare** · nice · open · effort S

- **Evidence:** collector/profile.go:322-346 sets comm, pid, container_id, dport, proto, le, start/duration, op, route/status/port. collector/meta.go:221-223 adds node and container labels. None of them is the collector's version (the SDKs send sdk_version: ui/server.mjs:375). The meaning of stacks changed with the 2026-12-19 sampling rewrite ('[not unwound]', '[counted elsewhere]' markers), as the task brief states.
- **Impact:** A before/after compare, or the CI gate, whose two windows straddle a collector upgrade reports shifts per function that come from the collector's change, not from the app.
- **Fix:** Add a prioby_version label to each series (it changes only on upgrade), and have compare warn when the two sides differ.

#### CRT-11
**UI times are local hh:mm with no date and no time zone** · nice · open · effort S

- **Evidence:** ui/views.js:8 clock() shows hour and minute only. ui/app.js:512 and 518 (peak and slice times), 563 (slowest calls 'When' column) and 604 also use toLocaleTimeString with no date and no time zone. ui/index.html:235-236 offers 24h and 7d ranges.
- **Impact:** On 24 h or 7 d views a slow call at '09:14' could be any day. Screenshots and links shared across teams in different time zones show different times with nothing to say so.
- **Fix:** Add the date when the range spans more than one day, and the zone abbreviation (timeZoneName: 'short') in chart axes and tables.

#### CRT-12
**UI login is one shared credential for everyone, and the server logs no requests or Parca errors** · nice · open · effort S

- **Evidence:** ui/server.mjs:33-36: one UI_USER/UI_PASSWORD and one UI_TOKEN, with no per-namespace or per-app scope and no limit on failed logins (server.mjs:481-483). server.mjs:491-492 sends Parca failures to the browser as 502 and logs nothing; the only console output is the start line at server.mjs:500. Live: GET /api/types and /healthz return 200 with no login on the lab, which runs without UI_* set.
- **Impact:** In a shared cluster every team sees every team's profiles (function names, file paths, routes), and logins cannot be revoked per person. Operators have no server-side record of failing Parca queries or of who used the page.
- **Fix:** Log one line per 4xx/5xx and per slow request. Document the SSO proxy setup (oauth2-proxy) for per-user access, and note in ui.md that the login is not scoped by namespace.
