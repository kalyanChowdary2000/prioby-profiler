# Implementation plan for `plan.md`

> **History.** This page is a record and is not kept up to date: it describes older versions, with a Parca agent beside the collector. What is open today is in [gaps.md](gaps.md); how Prioby works today is in the [docs](../README.md).

How to execute [plan.md](plan.md): the order, the concrete tasks with the files they touch, what blocks what, and when each step is done. `plan.md` stays the master: its phases, gates and rules apply here unchanged. Start every working session with the hard-rules block (plan.md §12).

**One repo (D17):** everything is in `prioby-profiler` (Step 1, done 2026-12-16); every later step works only inside this repo.

**Three layers (D20), two releases (D18):** v0.1.0 ships L1 (the eBPF collector next to stock Parca, Steps 1–8). v1.0.0 adds L2 (CPU sampling rate on the stock agent) and L3 (one opt-in SDK per language), Steps 9–18. P2 and P3 move to v1.1.

Written 2026-12-16 against `prioby-profiler` `3972f88` and `ebpf.git` `308dfa9`; revised the same day after Step 1 (`71e27d8`) for D18–D22. Estimates are rough working days for one person, not measurements.

`OLD` = the earlier, unpublished lab (the lab before Step 1; kept until removed by hand). Paths without a prefix are relative to the `prioby-profiler` root.

---

## 1. Where things stand

| Phase / step | State | Evidence |
|---|---|---|
| P0 | Done | D16; pins in NOTES Phase 0 |
| Step 1 (consolidation) | **Done**, not pushed (`a611775`, `71e27d8`) | Check passed: `npm ci`; image build incl. `go generate` + `go test`; `fetch-upstream.sh` at the pins; `fw-judge.mjs --targets go-plain,python-plain` gave the same 24 verdicts as `fw-2026-12-16T08-53-55-742Z.json` (`results/fw-checks/consolidation-check-2026-12-16.json`) |
| P1 | Items 1–5 verified in review; item 6 not done | `replace` matches parca-agent; both `.bpf.c` have `SEC("license") = "GPL"`; types `fireweave_net/fsync/ping (renamed prioby_* in D28)` (`main.go:72,92`); `hasCap` (`main.go:87`); `int ret` in `recv_exit` (`net.bpf.c:153`); `tcp_close` deletes (`net.bpf.c:179`) |
| P4 | Half done | `SkipNativeResume` at `main.go:98` (`ebpf.git` `561bd4a`) |
| P9 | Docker Desktop only | NOTES Phase 9 |
| Later phases | See each step's **Done** line in §3 | — |
| P5 | Blocked (D23) | D9; no layer planned until a customer runs Bun |
| P6 | Superseded by P12/P13 (D20) | — |

**Facts that shape the order (checked 2026-12-16):**
- Step 1 left two things open: the running lab containers were started from `OLD` and are not yet recreated from the new paths; `ebpf.git` still needs its pointer README and archiving (owner).
- **The judged lab is not reproducible from the repo.** The `tm-*-plain` containers (`tm-java-plain`, `tm-dotnet-plain`, `tm-python-plain`, `tm-go-plain`, `tm-ruby-plain`, `tm-node-noflags`) were made with one-off `docker compose run` commands (label `oneoff=True`; e.g. Java's entrypoint overridden to `java` to drop the `-javaagent`). Those commands are written down nowhere. Step 1b fixes this.
- **All 8 lab apps embed Pyroscope's SDK** (Java: `pyroscope.jar` as `-javaagent` in its Dockerfile; .NET: Dockerfile + compose; Go: `go.mod`/`main.go`; Python: `requirements.txt`/`app.py`; Ruby: `Gemfile`/`app.rb`; Rust: `Cargo.toml`/`main.rs`; Node and Bun: `package.json` + server). D21 cannot remove Pyroscope "without touching the apps": either the SDK code stays dormant, or it is stripped and the baseline rerun (B11).
- **CPU and memory are scored only by `judge.mjs`.** `fw-judge.mjs` drives only `/disk`, `/db`, `/net` load; `judge.mjs` also drives `/cpu` (→ `scoreOrders`) and `/memory` (→ `renderCatalogRows`) and holds the CPU-share and memory scoring (around lines 230–300; Parca memory via scrape jobs). Porting it is a real piece of work, not a few lines.
- `lab/coroot` is used only by `judge.mjs`. After D21 nothing runs it (B10).
- `build-table.mjs` builds `tools-by-language.html` from `results/judge-*.json`, `raw-*.json`, `obi-*.json` and `fw-*.json`. The frozen `judge-*.json` keep working after `judge.mjs` is deleted. Line 722 still prints the old path `research/tool-matrix-lab/results/`.
- **L2 needs no code:** the stock agent's flag `--profiling-cpu-sampling-frequency` (`upstream/parca-agent/flags/collector.go:36`) sets the rate; the lab sets it via `AGENT_SAMPLING_HZ` (default 19). `third_party/` is used only by fwcollector, which does no CPU sampling, so patching it would not change sampling. The ~5% CPU figure is fwcollector's; the stock agent measured 8–28% of one core with off-CPU at 1 (NOTES Phase 9). 1000 Hz cost is unmeasured.
- The eBPF build is **arm64 only**: `bpf2go -target arm64` (`probes.go:23-24`) and one arm64 `bpf/vmlinux.h`. The profiler side ships both arches (`tracer.ebpf.amd64`, `.arm64`).
- The Ruby offset is `ruby.go:1682` (`gc_objspace = 1320`); placeholder names at `ruby.go:113-114`. The frame counter is fed at `main.go:40`.

---

## 2. Blockers (owner, not code)

| # | Blocker | Blocks | State |
|---|---|---|---|
| B1 | Push access to `kalyanChowdary2000` repos | every push | **Resolved**: `gh` active account is `kalyanChowdary2000`. Plain `git push` may still use another keychain login |
| B3 | License for our Go code and the lab | Step 5 | **Decided: D26** (Apache-2.0; eBPF C GPL-2.0) |
| B4 | Image registry and name; keep binary name `fwcollector`? | Step 5 | **Decided: D27** (`ghcr.io/kalyanchowdary2000/prioby`; binary `prioby`, renamed in Step 1b) |
| B5 | "Prioby" name check | publishing | Open, owner searches |
| B6 | Off-CPU threshold default 0.1 | install doc, Step 7 | Recommended 0.1 in `docs/install.md` (NOTES sampling test); the lab judge keeps 1. Owner may change |
| B7 | P5 (Bun) go / no-go | P5 | Open; not needed for v0.1.0 or the SDK track |
| B8 | How the benchmark page presents Parca, Pyroscope, Coroot (the lab and results become public with the repo); after D21 Pyroscope and Coroot appear only from frozen results | Step 8 | Open |
| B9 | D22 open items (plan §3.2): Go network, real async Rust network, Bun CPU/disk names, Bun memory. Add Go/Rust SDKs, unblock P5, or amend D22 | v1.0 scope | **Decided: D23** (no layer planned; no Go/Rust SDK; P5 stays blocked) |
| B10 | `lab/coroot` after D21: keep as frozen config or delete | Step 1b | **Decided: D24** (delete `lab/coroot/`, keep the frozen results) |
| B11 | Pyroscope SDK code in the 8 apps: leave dormant (no baseline change) or strip it (rerun the baseline) | Step 1b | **Decided: D25** (dormant for v0.1.0; README line; clean up in v1.1) |
| B12 | SDKs: build new or wrap existing open-source SDKs | Step 10 (P12) | Evidence in `docs/sdk/spec.md` §7: Parca has no Pyroscope `/ingest`, so the Pyroscope SDKs cannot be repointed; no engine reports the initiating function of an async call. **Proposed:** build; reuse each runtime's heap profiler for memory. Owner review |

(The separate fork repo that P4 used to need is gone: D17 vendors the patch in `third_party/`.)

---

## 3. Order of work

```
v0.1.0 — L1, the eBPF product (D18)
Step 1   Consolidate into prioby-profiler ............ done
Step 1b  D21: one judge, reproducible lab ............ done
Step 2   P1 finish ................................... done
Step 3   P4 Ruby, vendored patch ...... done ─────────┐
Step 4   Build: x86 + version ... done ──┐              │
         Step 5  P10 release files ... done (image push at the v0.1.0 tag)            │
                         Step 6  P9 real nodes ... OPEN (needs nodes) │
                         Step 7  P7 judge rerun ... done ◄┘
                         Step 8  P8 docs + page ... done ──► v0.1.0 (after Step 6)

v1.0.0 — L2 + L3
Step 9   P11 sampling rate ............ measured; default proposed (owner)
Step 10  P12 SDK spec ........ drafted; waits for review (B12)
Step 11  P13 Node SDK ......... done (async 100%, memory 95%)
Step 12  P14 Python SDK ....... done (memory costs −19 to −25% req in lab; default: owner)
Step 13  P15 Ruby SDK ......... done (memory 97%, no measurable cost)
Step 14  P16 Java SDK ......... done (JFR: net 99.5%, alloc 45%, −0.7%)
Step 15  P17 .NET SDK ......... done (EventPipe: memory 96%, no cost)
Step 16  P18 Bun SDK .......... done (Node SDK via --preload: async 100%; no memory in Bun)
Step 17  P19 judge for SDK types .. done (SDK column + results-page table)
Step 18  P20 SDK packaging and docs .. docs + package files done; publishing waits (owner) ──► v1.0.0

v1.1
Step 19  P2 compare script (2.5 d) → Step 20 P3 uprobe counter (4 d)
If decided: P5 Bun names (not estimated), Go/Rust SDKs (B9)
```

**Estimates:** v0.1.0 about 15.5 working days after Step 1 (once B3/B4 are decided). v1.0.0 about 31–52 more days; the SDK numbers are the proposal's, not measured. Step 9 can run in parallel with Steps 2–8: it is a flag change and a measurement.

**SDK order** (D20): Node, Python, Ruby, then Java, .NET, Bun — largest gap surface first, and Node also proves the spec.

---

## 4. Steps

### Step 1 — Consolidate into `prioby-profiler` — **done** (`a611775`, `71e27d8`)

Kept as the record of what was done. Differences from the list below: `OLD/pyroscope-lab` was **not** moved (D21), and `pyroscope.jar` is not fetched by `scripts/fetch-upstream.sh`. Item 10 is still open.

1. **Collector with history:** in `OLD/ebpf`, `git subtree split -P companion -b collector-split`; in `prioby-profiler`, `git subtree add --prefix collector OLD/ebpf collector-split`.
2. **Docs:** copy `NOTES.md`, `architecture.html` → `docs/` (one commit; message cites `ebpf.git` `308dfa9`, where their history stays).
3. **Lab:**
   - `OLD/research/tool-matrix-lab` → `lab/tool-matrix/`; `OLD/research/tools-by-language.html` → `lab/` (`build-table.mjs` writes `../tools-by-language.html`, which still resolves).
   - `OLD/parca-lab` → `lab/parca/`: only what the lab uses (`docker-compose.yml`, `parca.yaml`, `parca-agent*.yaml`, scripts the NOTES cite). `medusa*`, `seed.sh` and `bench.sh` belong to another experiment; leave them out unless the compose file needs them.
   - `OLD/pyroscope-lab` → `lab/pyroscope/` without `agent/pyroscope.jar`; `OLD/coroot-lab` → `lab/coroot/`.
4. **Judge dependencies:** `lab/package.json` with `@grpc/grpc-js` 1.14.7 and `@grpc/proto-loader` 0.7.15 (+ lockfile); `OLD/custom_ui/proto` → `lab/proto/` (Apache-2.0, Parca's and Google's; keep their LICENSE). In `judge.mjs:74-77` and `fw-judge.mjs:44-47`, replace the `custom_ui` paths with `lab/` (`createRequire` on `lab/package.json`, `includeDirs: [lab/proto]`).
5. **Collector paths:**
   - `collector/go.mod:1` → `github.com/kalyanChowdary2000/prioby-profiler/collector`.
   - `collector/Dockerfile`: build context = repo root (`COPY collector/...`), so P4's `third_party/` is in reach.
   - `collector/compose.yml` → `lab/compose.yml`, `build: { context: .., dockerfile: collector/Dockerfile }`, still on the external `parca-lab_default` network (check the network name after moving `lab/parca`).
6. **Fetch script and ignores:** `scripts/fetch-upstream.sh` clones parca, parca-agent and Parca's profiler fork at the pins into `upstream/`, and downloads `pyroscope.jar` at its recorded version. `.gitignore`: `upstream/`, `lab/node_modules/`, `lab/pyroscope/agent/pyroscope.jar`, the bpf2go outputs (from `ebpf.git`'s `.gitignore`).
7. **Scrub before commit (D16):** remove the local home paths from the 14 result files, or leave the run logs out and keep only the `*.json` verdict files; re-grep for `/Users/`, tokens, hostnames. Keep every `fw-*.json` and `raw-*.json` that NOTES or the page cites.
8. **Paths in docs:** NOTES (deploy/rollback commands, file references), `architecture.html`; plan.md already uses the target paths.
9. **Check:** `npm ci` in `lab/`; `docker build -f collector/Dockerfile -t fwcollector .`; bring up `lab/parca`, the apps, `lab/compose.yml`; `node lab/tool-matrix/fw-judge.mjs --targets go-plain,python-plain` gives the same verdicts as `fw-2026-12-16T08-53-55-742Z.json`.
10. **After the check:** commit `ebpf.git` a README that points to `prioby-profiler`, push, then archive `ebpf.git` on GitHub (owner action). Remove the `OLD` copies only when you are satisfied.
- **Done when:** the step 9 check passes using only `prioby-profiler` + `upstream/`; nothing reads from `OLD`. **Passed** 2026-12-16.

### Step 1b — D21: one judge, a reproducible lab — **done** (NOTES "Step 1b")

As run: the port was checked against the newest saved `judge.mjs` results for the same plain targets, not a fresh `judge.mjs` run (the Pyroscope and Coroot servers were already gone). The agent's off-CPU setting is now in `lab/parca/.env`.

1. **Write the plain variants down** (first, before anything is removed): for each judged container, read `docker inspect <name>` (`Config.Entrypoint`, `Config.Cmd`, `Config.Env`, image, network) and add it as a service in `lab/tool-matrix/docker-compose.yml` (a `plain` profile), with the same container name. Recreate the containers from the repo and rerun `fw-judge.mjs --targets go-plain,python-plain`: same verdicts as the Step 1 check. This also recreates the lab from the new paths.
2. **Port CPU and memory into `fw-judge.mjs`:** add `/cpu` and `/memory` to its load table `W`; port `judge.mjs`'s Parca CPU-share and memory scoring (and the query code: `parcaCall("ProfileTypes")`, `parca_agent:samples:count:cpu:nanoseconds:delta`) — Parca rows only, no Pyroscope or Coroot. Thresholds from plan §9 (CPU ≥ 10% share, memory ≥ 30%). `--kinds` gains `cpu,memory`.
3. **Check the port:** run both judges on the same targets once. Parca CPU and memory verdicts must match `judge.mjs`'s Parca row from that run; record both in NOTES. (The frozen CPU results came from apps with perf-map settings, plan §1.2 footnote ³, so compare against a fresh `judge.mjs` run, not the frozen file.)
4. **Remove:** delete `lab/tool-matrix/judge.mjs`; remove the `tm-pyroscope` service; Pyroscope SDK code stays in the apps (D25): check each app still starts and serves `/stats` with no Pyroscope server. Delete `lab/coroot/` (D24). Keep every `results/judge-*.json` (frozen; `build-table.mjs` reads them).
5. **Paths:** `build-table.mjs:722` old path → `lab/tool-matrix/results/`; plan §9 and NOTES commands no longer mention `judge.mjs`.
- **Done when:** `fw-judge.mjs` scores DB, network, disk, CPU and memory for stock Parca and fwcollector on all 8 targets; the judged lab comes up from `lab/` alone; `judge.mjs` and `tm-pyroscope` are gone; `tools-by-language.html` rebuilds.

### Step 2 — Finish P1 — **done** (NOTES "P1"; one stale comment path fixed, no tickets)

- Write the P1 verification into `docs/project/NOTES.md`, quoting the lines in §1.
- Item 6, registration points for a new profile type: `newAgg(...)` calls (`collector/main.go:72,92`), `traceReporter` fields, `agg.flush` labels (`collector/profile.go:161-166`), `writeRaw` (`collector/writer.go`); judges query types by name. The server accepts any type name (plan §6).
- **Done when:** NOTES has all six items with file:line; no mismatch (or a ticket for each).

### Step 3 — P4 Ruby, vendored patch — **done** (NOTES "P4"; gate met: Ruby disk/DB/network 79/84/99%)

1. **GC counter first** (`collector/main.go:40`): frames named `(garbage collection)` or `(running)` are counted under their own type (e.g. `ruby-gc`), not as named Ruby frames. Extend `stats_test.go`. Deploy; the log line shows `ruby-gc` high on the current build.
2. **Vendor the profiler:** `git subtree add --prefix third_party/opentelemetry-ebpf-profiler https://github.com/parca-dev/opentelemetry-ebpf-profiler e145e0e53748 --squash` (unmodified, one commit). Record the base commit in NOTES.
3. **Patch:** `third_party/opentelemetry-ebpf-profiler/interpreter/ruby/ruby.go:1682` `1320` → `1328` (Ruby 3.3, arm64 branch), its own commit.
4. **Point the collector at it:** `go mod edit -replace go.opentelemetry.io/ebpf-profiler=../third_party/opentelemetry-ebpf-profiler`, then `GOOS=linux GOARCH=arm64 go mod tidy` (plan rule 10 exception).
5. Rebuild, deploy, `node lab/tool-matrix/fw-judge.mjs --targets ruby-plain`; check the frame log.
6. Optional after the gate: upstream PR with the NOTES "Ruby track" evidence. If it merges, drop `third_party/` and go back to the module pin.
- **Done when:** plan P4 gate: `ruby-gc` near 0; Ruby disk/DB/network named within a few points of 70/83/99%.

### Step 4 — Build: x86_64 and version — **done** (NOTES "Step 4"; x86 builds, not yet run on an x86 kernel)

1. **x86_64 eBPF:** add an x86 `vmlinux.h` (on an x86 BTF kernel: `bpftool btf dump file /sys/kernel/btf/vmlinux format c`), one per arch (`collector/bpf/arm64/`, `collector/bpf/x86/`); change `probes.go:23-24` so `bpf2go` builds both targets with the matching include path. Check `BPF_KPROBE` / `BPF_KRETPROBE` compile for both.
2. **`-version`:** `var version = "dev"` + a `-version` flag in `main.go`; `-ldflags "-X main.version=$VERSION"` in the Dockerfile.
3. **Multi-arch image:** `docker buildx build --platform linux/arm64,linux/amd64 -f collector/Dockerfile .`
- **Done when:** both images build; `-version` prints the tag; arm64 image passes the Step 1 judge check.

### Step 5 — P10 release files — **done** except the image push (NOTES "Step 5")

As built: third-party licenses are in `licenses/`, not `THIRD_PARTY/` (on macOS `THIRD_PARTY` and `third_party` are the same folder); generated by `scripts/third-party.sh`.

| File | Content |
|---|---|
| `LICENSE` | Our Go code and lab (B3) |
| `collector/bpf/LICENSE` | GPL-2.0 text (SPDX headers already say GPL-2.0) |
| `THIRD_PARTY/` | LICENSE and NOTICE of every module linked into the binary, generated: `GOOS=linux GOARCH=arm64 go list -deps -f '{{with .Module}}{{.Path}} {{.Dir}}{{end}}' ./collector \| sort -u`, copy `LICENSE*`, `COPYING*`, `NOTICE*`. NOTICE owed today: `go-freelru`, `grpc`. Re-run per release |
| `GPL-SOURCE.md` | Where the GPL-2.0 eBPF source is: `collector/bpf/`, and `third_party/opentelemetry-ebpf-profiler/support/ebpf` (in this repo after Step 3), with build instructions |
| `README.md` | Product statement; ours vs reused; support matrix (plan §4.4); quick start; repo layout; link to plan and benchmark (B8) |
| `SECURITY.md` | Capabilities and host access, why `CHECKPOINT_RESTORE`, kernel ≥ 5.10 with BTF, WriteRaw has no auth (Parca on a private network), how to report issues |
| `docs/install.md` | One `docker run`: `--cap-add` ×6, `--pid host`, `--cgroupns host`, `-v /sys/kernel/debug:/sys/kernel/debug`, `-server http://<parca>:7070 -fsync -net`; run the stock parca-agent too; rollback = stop the container |
| `CHANGELOG.md` | v0.1.0 |

- Push the image (B4) with tags `v0.1.0` and the commit.
- **Done when:** someone with no context follows `docs/install.md` against their own Parca server and sees `prioby_net` / `prioby_fsync` (plan P10 gate).

### Step 6 — P9 real nodes — **partly**: the CI `bpf` job loads the probes on GitHub's Ubuntu 22.04/24.04 x86_64 and arm64 kernels (Step 26); the e2e test and the judge on such a host are open

1. Deploy form for customers: DaemonSet (`deploy/daemonset.yaml`) if the first customers run Kubernetes; the `docker run` from Step 5 covers plain hosts.
2. Nodes: one arm64, one **x86_64**, kernels other than 7.0 (one near 5.10, e.g. a 5.15 or 6.1 LTS kernel).
3. On each: probes attach, one function named, fsync counts exact; `fw-judge.mjs` subset (the lab from `lab/` brought up there).
4. Overhead with the NOTES Phase 9 method.
- **Done when:** plan P9 gate; numbers in NOTES; plan §4.4 moves x86_64 and the kernels to "tested".

### Step 7 — P7 judge rerun — **done** (NOTES "P7": 71/76 same, 5 expected changes, no regression)

- `node lab/tool-matrix/fw-judge.mjs` on all 8 targets, all five kinds (after Step 1b it also scores the Ruby CPU cell).
- Expected change vs `fw-2026-12-16T08-53-55-742Z.json`: Ruby disk/DB/network named; everything else within a few points.
- **Done when:** plan P7 gate; delta table in NOTES.

### Step 8 — P8 docs and results page — **done** except the tag (NOTES "Step 8"; `v0.1.0` waits for Step 6)

- NOTES and `docs/architecture.html`: Prioby name, prefix rule, Ruby cells, gap map (plan §3), P9 numbers.
- Results page: fix `build-table.mjs:89` (Java network: off-CPU, not Pyroscope's lock hook); mark the Pyroscope and Coroot rows as frozen 2026-12 results (D21, B8); footnote every Parca disk/DB/network cell with the off-CPU setting; state the tested arches and kernels.
- **Done when:** plan P8 gate. Tag **v0.1.0**.

### Step 9 — P11 CPU sampling rate, L2 — **measured** (NOTES "P11"); gate needs the owner to choose the default (proposed: 19 Hz, opt-in 100 Hz)

- No code. Set `AGENT_SAMPLING_HZ` (→ `--profiling-cpu-sampling-frequency`) to 19, 100, 1000 in `lab/parca`; run the plan P11 prompt: agent and server CPU/memory, storage growth, lost samples (if the agent reports them; otherwise "not sure"), `fw-judge.mjs` CPU verdicts, the 5 ms burst test.
- Pick the default and the opt-in tier; write them into `docs/install.md` and plan §4.4.
- **Done when:** plan P11 gate.

### Step 10 — P12 SDK spec — **drafted** (`docs/sdk/spec.md`); gate "spec reviewed" waits for the owner

- `docs/sdk/spec.md` per plan P12: WriteRaw JSON, `prioby_async` / `prioby_memory` / `prioby_calls`, labels incl. `version`, `PRIOBY_SDK_ENABLED`, no overlap with the eBPF-only signals.
- Decide B12 first: look at what the Pyroscope SDKs already in the apps do and under which license; whether Parca can ingest their output directly is not known — check before deciding.
- **Done when:** spec reviewed; B12 recorded as a decision in plan §7.

### Steps 11–16 — P13–P18, one SDK per language

One step per language, in this order: Node (P13), Python (P14), Ruby (P15), Java (P16), .NET (P17), Bun (P18). Each:

- Code in `sdk/<language>/`; per-package license (B3).
- Activation line added to that language's lab app **behind `PRIOBY_SDK_ENABLED`**, default off, so the L1 baseline does not change.
- Run the plan P13–P18 prompt: async DB/HTTP functions named in Parca with the SDK on; `prioby_net` / `prioby_fsync` cells unchanged; request rate SDK off vs on.
- Bun (P18): check JavaScriptCore heap access first; if not possible, Bun memory stays a D22 open item.
- **Done when:** the plan P13–P18 gate for that language.
- **All six done** (NOTES P13–P18; results page section "SDKs"). Still open: more clients than the ones hooked, call counts (spec §6), and a re-check once the spec is reviewed.

### Step 17 — P19 judge for SDK types (2 d)

- Start after Step 11 (Node) so every later SDK is judged as it lands. `fw-judge.mjs` scores `prioby_async`, `prioby_memory`, `prioby_calls` as their own rows; `build-table.mjs` shows them.
- **Done:** `fw-judge.mjs` scores `prioby_async` and `prioby_memory` for the `*-sdk` targets (column "prioby SDK", only the kinds each SDK covers); `build-table.mjs` shows an SDK table with the cost per language. `prioby_calls`: no SDK emits it (call counts not built). SDK targets run only when named; at most two pairs per run (lab Parca store).
- **Done when:** plan P19 gate.

### Step 18 — P20 SDK packaging and docs (3–5 d)

- Publish to npm, PyPI, RubyGems, Maven, NuGet; Bun via its preload. One install page per language under `docs/sdk/`. Update plan §4.4 and README. Tag **v1.0.0**.
- **Done (2026-12-16):** install pages in `docs/sdk/`, package files (`sdk/node/package.json`, `sdk/python/pyproject.toml`, `sdk/ruby/prioby.gemspec`, `sdk/java/build.sh`, `sdk/dotnet/Prioby.csproj`), README and spec updated. **Waits for the owner:** package names and registries, publishing (accounts), the v1.0.0 tag.
- **Done when:** plan P20 gate.

### Step 19 — P2 compare script (v1.1; 2.5 d)

- Task 1 first: labels on an agent profile and a collector profile; how the app's build version gets in (plan §5.4; an SDK's `version` label is the clean source once L3 exists). If impossible without patching the agent, stop and record it.
- `tools/compare/compare.mjs`: reuse the query code in `lab/tool-matrix/fw-judge.mjs` (`parcaCall`, CPU and wallclock types, ported in Step 1b) and its `docker inspect` name→id mapping (`fw-judge.mjs:90`). Outputs CPU ns (A), share of app CPU (C), calls / wait ns / ns per call (B1); markdown + JSON in `results/`.
- **Done (2026-12-16):** no profile had a version label. Two relabel rules on the stock agent (no patch) add `container_id` and `version` (from the container's `org.opencontainers.image.version`); `tools/compare/compare.mjs` prints A, C and B1 per function for two windows (tm-rust `v1-a` vs `v1-b`, NOTES "P2"). Install page section "Compare two builds".
- **Done when:** plan P2 gate.

### Step 20 — P3 uprobe call counter (v1.1; 4 d)

- Design first (plan P3 questions); then `collector/bpf/calls.bpf.c` (GPL line), attach with cilium/ebpf's executable uprobe API in `probes.go`, a `prioby_calls` agg, a flag (default off).
- Check `scoreOrders` survives inlining in the Rust release build first; measure probe cost (off vs on).
- **Done (2026-12-16), gate partly met:** `collector/bpf/calls.bpf.c` + `collector/calls.go`, flag `-calls` (default off), type `prioby_calls`; compare script prints CPU per call (B2). Go: counts equal `/stats`, `main.scoreOrders` 6.5 → 13.7 ms CPU per call for 2× work; cost within noise. **Rust `score_orders` has no symbol in the release build (inlined), so the gate's Rust item is not met** (owner: `#[inline(never)]` in the lab app, or accept Go). Needs kernel ≥ 6.6 (`uprobe_multi`; single uprobes needed `CAP_SYS_ADMIN`). NOTES "P3".
- **Done when:** plan P3 gate.

### Step 21 — release readiness (`docs/project/release-readiness.md`) — **done here; hardware, publishing and owner items open**

- **Done (2026-12-17):** collector `-check` and start-up checks, `node`/`container`/`version` labels (Docker socket or Kubernetes API), resend of failed windows, `-metrics`, exit 1 on tracer stop, flag validation, `PRIOBY_TOKEN`, licenses/CA/OCI labels in the image, pinned bases; Kubernetes manifests (kind: manifests, RBAC and API labels work; the profiler does not load on nested-PID nodes, stock agent too); compare by version with no npm install, SDK data and a `--fail-over` gate; SDK safety, startup line, fork, token/service, 0.1.0, licenses, more libraries, launch recipes; CI and release workflows; community files; guides and a demo app. Status per item: `docs/project/release-readiness.md` §12.
- **Open:** Step 6 (real arm64/x86_64 nodes, LTS kernels, a real Kubernetes node), publishing (image, tag, SDK registries: accounts and the Step 6 gate), owner decisions (§8 of that page), GitHub settings.

### Step 22 — the Prioby page, `prioby_*` names, folder layout, end-to-end test (plan D28–D30)

- **Done (2026-12-17):** `ui/` (server, page, test, Dockerfile; Compose service `ui`, `deploy/kubernetes/ui.yaml`, release builds `prioby-ui`); collector `/status`; `compare.mjs` split into reusable parts and moved to `tools/compare/`; profile types `prioby_net`, `prioby_fsync`, `prioby_ping`; project records moved to `docs/project/`; `scripts/check-links.mjs`; `tests/e2e/` with 14 scenarios, 14 of 14 pass (docs/project/NOTES.md).
- **Open:** the page on a real Kubernetes cluster (kind cannot run the profiler); the `prioby-ui` image is not published (Step 6 gate).

### Step 23 — the Prioby page replaces Parca's page; how-to-use guide (plan D31)

- **Done (2026-12-17):** in `ui/`: Explore (any profile type, label filters with suggested values, split by a label, chart, flame graph with zoom, search and a table), a panel per function (calls and time per call over 20 slices of the range, callers, callees, file and lines), lazy flame graphs on the app page, a diff flame graph on Compare, drag-to-zoom on every chart; new API `types`, `labels`, `values`, `chart`, `flame`, `function`, and `from`/`to` ranges. `compare.mjs` gained `parseProfile`, `flameTree`, `neighbours`. Every link to Parca's page and `PARCA_LINK` removed; `docs/find-in-parca.md` folded into `docs/ui.md`; `docs/how-to-use.md` written. e2e: 15 scenarios (new S12 call paths and history; S13 clicks through the page).
- **Open:** the same as Step 22 (a real Kubernetes cluster; the image is not published).

### Step 24 — gRPC and HTTP/2 on Online Boutique (plan D33)

- **Done (2026-12-17):** `net.bpf.c` skips server sockets by a listener map (netns, port) instead of the ephemeral range, and skips cleartext HTTP/2 connections; `grpc.bpf.c` + `grpc.go` time Go gRPC unary calls at `ClientConn.Invoke` (`uprobe_multi`, kernel 6.6+); Python and Node SDKs hook gRPC unary clients (`kind="grpc"`); the vendored profiler names .NET single-file apps; a send by a StackExchange.Redis writer thread is charged to the thread that woke it (`futex_wake_mark`). Tested on Online Boutique ([NOTES](NOTES.md#online-boutique-2026-12-17)).
- **Open:** gRPC over TLS, pipelined Redis. (gRPC streams and Go PIE executables: done after, CHANGELOG v1.1.0.)

### Step 25 — new kinds and the overhead cut (2026-12-18 to 19) — **done, not re-judged**

`-lock`, `-fileio`, `-runq`, `-in`, `-chan`, `-gc`; Go waits per goroutine; stacks walked to a budget (the overhead cut); Bun JS CPU from the Node SDK (`prioby_cpu`); kind PID translation. CHANGELOG v1.1.0 lists them. Open: the judge and the e2e test on the shipped image (the README tables predate the sampling change).

### Step 26 — v1.1.0 release preparation (2026-12-19) — **done here; the tag is the owner's**

One version source and pin script, release checks, Helm chart, binaries and systemd unit, Parca TLS/token/persistence overlay, alert rules, CI on real Ubuntu kernels. [release-readiness.md](release-readiness.md#13-status-on-2026-12-19-v110-prepared-not-tagged) section 13, with the owner steps.

### If decided: P5 Bun names (not estimated), Go / Rust SDKs (B9)

P5 follows the plan.md prompt and builds on `third_party/` from Step 3; estimate after its design step. Go and Rust SDKs would follow the Steps 11–16 pattern.

---

## 5. Working rules for each step

- One step per session; paste plan §12 first.
- Every step ends with a commit in `prioby-profiler`, the commit hash in `docs/project/NOTES.md` next to any judge run or `third_party/` change, and the gate result written down.
- A failed gate stops the step (plan rule 5).
- Anything committed is published (D16): no secrets, no local paths, no customer data; grep before committing lab output.
