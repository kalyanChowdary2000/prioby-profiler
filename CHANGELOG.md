# Changelog

## Unreleased

- **New look for the Prioby page.** An indigo theme (light and dark), a home page with what Prioby does, the install commands to copy and the headline numbers, and on each app a line that names the function that waited longest.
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
