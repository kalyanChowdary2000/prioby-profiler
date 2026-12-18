# Changelog

## Unreleased

- **Incoming requests per route** (collector `-in`, off by default): every HTTP/1.x server in any language, no code change: requests, 5xx share, average and p50/p95/p99 per route (`GET /orders/:id`), under the handler that answered (`prioby_in`, `/api/routes`, **Requests to this app** on the app page). 8,398 of 8,400 test requests counted, means within 0.4 ms. HTTPS servers and gRPC/HTTP/2 servers are not seen.
- **Outgoing TLS:** no more bogus rounds: a connection that offers HTTP/2 (ALPN) is not timed by rounds, and `close_notify` and handshake records start no round (each closed Go TLS connection added a false "reset" call before).
- **Go waits per goroutine** (kernel 6.6+): `sync.Mutex`/`RWMutex` waits under `prioby_lock` (`lock="go-mutex"`; futex waits `lock="futex"`, 99.8% of the test program's own time), channel waits (`-chan`, `prioby_chan`, shown but not added: idle workers wait there) and GC stop-the-world pauses (`-gc`, `prioby_gc`, a line on the app page).
- **Lock waits without the noise:** futex waits of idle Go runtime threads are dropped (87% of the lock time on the demo host; with them `-lock` swamped Parca). Idle thread pools of other runtimes are still counted, so `-lock` stays a tool to turn on while you look.
- **Python names again** for apps started after the collector (a libc layout kept across exec lost them for lock, network and disk waits). Alpine (musl) Python images stay unnamed.
- **Kubernetes tested end to end in kind:** the collector translates nested PIDs (kind, k3d; the agent needs `--pid-namespace-translation-mode=auto` there), no longer runs out of memory on control-plane nodes (it reads Go line tables in place: about 480 MB → 150 MB), manifest fixes for v1.0.0's flags and the UI's non-root check.
- **SDKs:** `PRIOBY_COUNT` in Ruby, Java 25+ and .NET (the .NET SDK adds Lib.Harmony, MIT); Java 25+ times every JDBC query exactly, with the `operation` label.
- **The Prioby page:** trace links from each slowest call (`TRACE_URL`); **Share of the app** over every kind of wait in your code; kinds Parca has no data for are left out instead of failing the page.
- **Overhead benchmark** (`lab/tool-matrix/overhead.mjs`): apps' requests per second and p50/p99 without a profiler, with the agent, with Prioby's defaults and with every probe on, and what the profiler itself uses.
- **Layer badges and sortable tables.** Each app shows **L1** (kernel, no code change) and **L3** when it sends SDK data; `/api/apps` gives `sdk`. Click any column title to sort a table.
- **New kinds of wait** (collector flags `-lock`, `-fileio`, `-runq`, off by default): lock waits (futex), file reads and writes (`op=read|write`), and time ready to run but waiting for a CPU, per function (`prioby_lock`, `prioby_fileio`, `prioby_runq`). Short waits are summed without a stack. Go `sync.Mutex` waits are not seen (goroutines park).
- **Network kinds:** every network call carries `proto` (tcp, udp, grpc, grpc-stream, http) and `reply` (none, closed, reset, refused, timeout, error). The page shows Network, Connecting, DNS, Failed calls and gRPC streams apart. Data written before this change has no `proto` and does not show under Network.
- **Latency percentiles:** the collector counts every call in a power-of-two latency bucket (`le`); the function page shows p50, p95, p99 and the buckets (`/api/latency`).
- **Slowest calls:** the 5 slowest calls of each process every 10 seconds, with start time, kind and destination (`prioby_slow`, `/api/slow`), on the app page and the function page.
- **Go client calls:** gRPC unary calls, stream receives and `net/http` requests per caller, for PIE binaries too; stacks up to 127 frames.
- **SDKs:** mysql2, ioredis and mongodb (Node) and JDBC (Java) hooks; database calls carry an `operation` label (`SELECT orders`); `PRIOBY_COUNT` (Node, Python) times each run exactly.
- **The Prioby page:** a function's own time (**Its own**), bottom-up flame graphs and a box to hide frames, source links (`SOURCE_URL`, `SOURCE_STRIP`), the function page split by port, query, failure and read/write, and an **Other** column on the Functions table for the less common kinds.
- **Operations:** page login (`UI_USER`/`UI_PASSWORD` or `UI_TOKEN`), pprof download (`/api/pprof`), `/metrics` for alerts, a GitHub Action that comments the build comparison on a pull request.
- **Demo store:** buttons for failed calls, lock contention and file reads.
- **One row per function.** The app page's Functions table and a function's steps show each function once, with its CPU, network, disk and SDK time side by side, instead of once per kind. The function page and the trace chart every kind of work, not only the biggest wait. Runs are only estimated when the function's steps agree on how often it ran.
- **The function page says what each number counts.** Runs are exact with `-calls`, else estimated from the function's steps (earlier the page showed network round trips as runs); time per run adds CPU and waits once (SDK calls that the network already timed are not added twice). New: network waits per destination port (`/api/dests`), share of the app, now vs normal, callers with their time per call, the lines that wait, a flame graph of the paths through the function, and a line on what Prioby does not see. Slices are whole 10-second windows. The app page's headline names the deepest function of your own code that waits (`hot` in `/api/app`); Go `-fm` wrapper rows are gone; charts keep one color per kind of work.
- **Inlined functions:** `compare.mjs` and the page read Parca's inlined lines in the order Parca sends them (caller first), so an inlined function's time is no longer charged to the function that called it.
- **A page for each function** (`#/fn`): how many times it ran, time per run (average, fastest and slowest window), total time by CPU, network and disk, first and last seen, and every window it ran in with its start, end, runs and time per run.
- **Trace a function:** on the app page, a function's time split by CPU, network, disk and SDK calls, then each step inside it with its time per call; click a step to follow it (`/api/steps`). Every kind of function has its own filter button, with its count.
- **Demo store with load buttons** (`deploy/demo-lab`): a checkout in four steps (database, payment API, fsync, CPU) and buttons for a traffic spike, a slow database, a payment burst, a disk-flush storm and a CPU burn, to watch each one in Prioby.
- **New, simpler Prioby page.** Three pages: Apps, Compare builds, Health; a light/dark switch and one color per kind of work. Apps is an activity monitor: sort by CPU, memory, network, disk or time waiting, with a live dot and an activity line per app, under the install commands to copy. One app is one page with every source (Parca agent CPU, Prioby network and disk waits, SDK async calls and memory): totals with lines, peak times, and every function with its load line over the range, calls, total time and time per call. Compare builds answers "is the new build slower?" in one line, then per function before → after. Health is a green/red checklist. **Live** refreshes the page every 10 seconds. New endpoint `/api/fnseries`: the load lines of many functions in one query per slice.
- **The Prioby page is easier to read.** Apps: the app that waited longest first, with a bar, a filter box, clickable rows; Prioby's and Parca's own containers hidden behind a checkbox. One app: totals at the top, a version menu, your own code by default (Go's `main`, or a namespace named like the container), one-click namespace filters, kernel frames left out of the network and disk tables, empty sections as one line. The time range is remembered. `compare.mjs` also leaves kernel frames out of its network and disk rows.
- **gRPC:** Go gRPC clients are timed per unary call under the function that made it (`prioby_net`, kernel 6.6+, no code change). Python (`grpcio`) and Node.js (`@grpc/grpc-js`) SDKs time gRPC unary client calls (`prioby_async`, `kind="grpc"`).
- **HTTP/2:** cleartext HTTP/2 connections are no longer timed as rounds; one round was not one call there, and quiet connections showed waits that did not exist.
- **Server sockets** are found by their listening port, so a server on a port inside the ephemeral range (gRPC's 50051) is no longer timed as a client.
- **.NET single-file and self-contained apps** get .NET function names.
- **StackExchange.Redis** (.NET): Redis waits show under the method that made the call, not under the library's writer thread (kernel 5.16+).
- Tested on Google's Online Boutique ([NOTES](docs/project/NOTES.md#online-boutique-2026-12-17)).

## v1.0.0 — 2026-12-17

- **The Prioby page** (`ui/`, image `prioby-ui`, http://localhost:7171 with the Compose file): apps with their database, network and disk waits; one app's functions with calls and time per call, and per function its calls and time per call over time, callers, callees, file and lines; Explore: any profile type, label filters, a chart split by a label, and a flame graph with zoom and search; compare two builds with the gate of `compare.mjs` and a flame graph of the change; SDK data; each host's collector status and checks ([docs/ui.md](docs/ui.md)). Reads Parca's query API; Parca is not changed. You no longer need Parca's own page: the docs, the Compose file and the manifests do not link to it, and `PARCA_LINK` is gone.
- Collector `-metrics` also serves `/status` (JSON: version, node, start-up checks, write counters) for the page.
- **Renamed profile types:** `fireweave_net` → `prioby_net`, `fireweave_fsync` → `prioby_fsync`, `fireweave_ping` → `prioby_ping`. Data written before keeps the old names ([upgrade](docs/upgrade.md)).
- Moved: `compare.mjs` to `tools/compare/`; plan, implementation log, NOTES and release readiness to `docs/project/`; the SDK spec to `docs/sdk/spec.md`.
- End-to-end test on one Docker host, 15 scenarios ([tests/e2e/](tests/e2e/README.md)); link check and UI tests in CI.
- Opt-in SDKs for Node and Bun, Python, Ruby, Java and .NET (`sdk/`, [docs/sdk/](docs/sdk/README.md)): the function behind async DB and HTTP calls (`prioby_async`) and memory by stack (`prioby_memory`). Off unless `PRIOBY_SDK_ENABLED=1`. Version 0.1.0, named `prioby` on npm, PyPI and RubyGems, `Prioby` on NuGet, `io.github.kalyanchowdary2000:prioby` on Maven Central.
- Lab judge scores the SDKs; results page has an SDK table with the cost per language.
- One-command install (`deploy/compose.yml`): the stock agent, already set up, plus the collector, with an optional Parca server to try it on one machine.
- `-calls`: counts calls of named native functions (`prioby_calls`, kernel ≥ 6.6). `tools/compare/compare.mjs`: two time windows of one app, per function (CPU, waits per call, CPU per call). Agent labels `container_id` and `version`.
- Collector: `-check` host report, and the same checks at start with a clear `FAIL` line; `node`, `container`, `version` labels (Kubernetes: `namespace`, `pod`) from the Docker socket or the Kubernetes API (`-meta`); failed writes kept and resent (5 minutes); `-metrics`; exit 1 when the tracer stops; flag validation; `PRIOBY_TOKEN` bearer token; CA certificates, licenses and OCI labels in the image.
- Kubernetes manifests (`deploy/kubernetes/`), demo app (`deploy/demo/`), try-it server on 127.0.0.1.
- compare: by version (`--a version=…`), no npm install, SDK data, `--match`, `--fail-over` CI gate.
- SDKs: never stop the app; one startup line; fork-safe (gunicorn, Puma); `PRIOBY_TOKEN`, `PRIOBY_SERVICE`; `sdk_version` label; version 0.1.0; Node `http`/`https`, Python `psycopg` async and `httpx`; `python -m prioby -m <module>`.
- Guides: how to use Prioby (Docker, Kubernetes, plain hosts, SDKs, CI), support, quick start, the Prioby page, numbers, compare, Kubernetes, existing Parca, troubleshooting, upgrade ([docs/](docs/README.md)). CI and release workflows.

## v0.1.0 — not released (its content shipped in v1.0.0)

First release: the eBPF collector next to stock Parca.

- `prioby` collector: names the function behind database and network waits (`prioby_net`, timed per outgoing TCP round, per destination port) and disk waits (`prioby_fsync`, exact fsync counts), using the OTel eBPF profiler's unwinders for Java, .NET, Python, Node, Ruby, Go, Rust and C.
- Ruby 3.3 on arm64 named (patched profiler in `third_party/`, `during_gc` offset).
- Images for linux/arm64 and linux/amd64 (amd64 not yet run on an x86 kernel); `-version` flag.
- Health check (`-ping`), capability check at start-up, frame-type counter in the log.

Known gaps: see README "Support".
