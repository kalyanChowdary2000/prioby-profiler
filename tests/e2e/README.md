# End-to-end test

One command tests Prioby the way a user meets it, on one Docker host. It installs the try-it stack (`deploy/compose.yml`: Parca, the collector, the Prioby UI) and runs the demo shop in two builds plus a Node.js app with the SDK. Then it checks every scenario below against the apps' own timings.

```sh
node tests/e2e/run.mjs
```

It takes about 7 minutes, longer when it builds the images for the first time, and removes everything it started. `--shots` also saves the UI screenshots to `docs/img/ui-*.png`; `--keep` leaves both stacks running and prints the command that removes them.

Needs Docker with Compose on Linux 5.10 or newer with BTF (Docker Desktop works), Node.js 20 or newer, and the ports 7080 (Parca), 7181 (UI) and 9180 (shop) free. The test uses its own Compose projects (`prioby-e2e`, `prioby-e2e-demo`) and its own node label (`e2e-node`). It does not touch other containers; S15 checks that. Each run writes `tests/e2e/results/e2e-<time>.json`: the host, each scenario's status and its numbers. The exit code is 1 if a scenario failed.

The run of the release v1.3.0 is [`e2e-2026-12-25T01-10-05-247Z.json`](results/e2e-2026-12-25T01-10-05-247Z.json) (built from commit 02c657e3; Linux 7.0, arm64): all 17 scenarios passed. What the README and the quick start quote from this test comes from it.

The fast checks without a kernel (unit tests, image builds, compose files, links) are `sh scripts/check.sh`, which CI runs on every push.

## Scenarios

| # | Scenario | What the test does | Passes when |
|---|---|---|---|
| S1 | Install | `docker compose -f deploy/compose.yml -f deploy/compose.build.yml --profile parca up -d --build` (the images built from this repository) | the collector and the UI report healthy; Parca answers; the UI page loads |
| S2 | Host checks | `prioby -check` inside the running collector | Parca reachable, container labels from Docker, node label set; FAIL lines counted, warnings listed |
| S3 | Apps appear | starts the demo shop (build `1.0`), the Node.js app with the SDK, and load on both; stops the load 75 s later | the UI's Apps page lists `demo-shop` 1.0 with network and disk waits |
| S4 | Database and network waits | the UI's app page for `demo-shop` 1.0, own code only (`^main\.`) | `main.listProducts` (Postgres) and, on Linux 6.6 and newer, `main.getShippingQuote` (Go's HTTP client waits on its own goroutine: [support](../../docs/support.md)) are named, with ms per call within 15% of the app's own `/stats`; destination ports 5432 (Postgres) and 8080 (shipping) are both seen |
| S5 | Disk flushes | the same page, disk table | `main.saveReceiptSync`'s fsync count is within 2% of the app's call count; time per fsync is not longer than the whole function |
| S6 | Labels | Parca's series for the waits and for the CPU samples | both carry `container=demo-shop`, `version=1.0`, `node=e2e-node` |
| S7 | CPU per function | the same page, CPU table (calls from `-calls=main.scoreOrders`) | `main.scoreOrders` has a CPU share, and its call count is within 2% of the app's. Skipped, with the reason, on kernels without `uprobe_multi` (before 6.6) |
| S8 | SDK data | the UI's SDK page and the Node.js app's page | the app is listed under its `PRIOBY_SERVICE` and joined to its container; async `listProducts` (database) and `getShippingQuote` (HTTP) within 20% of the app's own timing; live memory names `renderCatalogRows` |
| S9 | Compare builds | replaces the shop with build `2.0`, which does five times the CPU work in `scoreOrders`; then the UI's compare of 1.0 vs 2.0 with a 20% gate | the gate names `main.scoreOrders`; `main.listProducts`, which did not change, moved less than 20%. Every function that the gate names is in the result file |
| S10 | Compare in CI | `tools/compare/compare.mjs` with the same versions and `--fail-over 20` | exit code 1, and the same rows and regressions as the UI |
| S11 | Hosts and status | the UI's Hosts page (the collector's `-metrics` `/status`) | no failed check; last write under 2 minutes ago; no write errors, no dropped windows; Parca has CPU and waits from `e2e-node` |
| S12 | Call paths and history | the UI's flame graph, function panel, chart and label values for the demo shop's network waits | `main.listProducts` is in the flame graph with `database/sql` under it; its panel has the app table's calls and wait (within 1%), a `main.` caller and a `database/sql` callee, and its calls per time slice add up to its total (within 2%); the chart's calls per version equal Parca's; CPU by `container` lists both apps |
| S13 | The UI in a browser | Chromium (Playwright image) opens every page and clicks through them | each page shows its data (apps, functions, `2.0 is slower than 1.0`, SDK sender, host, Explore's query); in Explore, clicking `main.listProducts` in the flame graph opens its panel with `database/sql`; on the app page, the incoming requests are listed per route, the function panel opens with its steps, its caller and its charts, and the flame graph opens (the names that the guides use); no link leaves the page (to Parca's own page or elsewhere); no browser errors |
| S16 | Optional probes | the collector runs with `-lock`, `-fileio`, `-runq`, `-in`, `-chan`, `-gc`, `-unix` and `-off-cpu` on from S1; reads its log and Parca's `prioby_in`, `prioby_fileio`, `prioby_lock`, `prioby_runq`, `prioby_chan`, `prioby_gc`, `prioby_offcpu` for `demo-shop` 1.0 | the `-lock`, `-fileio`, `-in` and `-off-cpu` probes attached; `prioby_in` has the routes `GET /db`, `GET /net`, `POST /disk`, `GET /cpu`, with `GET /db` requests within 5% of the app's `listProducts` calls; `prioby_fileio` has writes. A probe this kernel cannot run (`-runq` before 6.4; `-chan`, `-gc` before 6.6) is listed as skipped; lock, run-queue, channel, GC and off-CPU totals are recorded, not required |
| S17 | Accuracy | `truth.py`, started with the demo, makes calls for 60 s in every way an app waits (quick and slow ones, a 1 MB upload, a reply in ten pieces, a connection left idle, TLS, an open event stream, no answer, refused, a DNS lookup, one request from two functions) and counts and times them itself; a neighbour makes as many calls as it can (some 10,000 a second) | each function's calls are within 3% of its own count (or 2 calls), and the time per call within 10% (or 5 ms); the request that two functions make is counted as exactly, and its split, which comes from sampled stacks, is within 20 points |
| S14 | Parca outage | load on, Parca stopped for 40 s, started again | during the outage the collector holds windows and counts write errors; afterwards nothing is pending, nothing was dropped, and Parca has fsyncs stamped inside the outage |
| S15 | Remove | `down -v` of both projects | no container of either project left; every container that ran before the test still runs |

## Not covered here

| What | Why | Where it is tested instead |
|---|---|---|
| Kubernetes | kind, k3d and minikube with the Docker driver run nodes in nested PID namespaces, so a run there says little about a real node | by hand in small clusters ([status](../../docs/kubernetes.md#status)); a managed cluster is still open ([gaps](../../docs/project/gaps.md)) |
| x86-64 hosts, other kernels | this runs on the host it is started on | run it on each; the result file records kernel and arch |
| Eight languages, accuracy per language | the demo is Go and Node.js | `lab/tool-matrix/fw-judge.mjs` (docs/project/NOTES.md) |
| Your own Parca server, a token, a proxy | needs your setup | docs/existing-parca.md |
