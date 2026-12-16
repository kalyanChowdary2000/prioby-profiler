# Implementation plan for `plan.md`

How to execute [plan.md](plan.md): the order, the concrete tasks with the files they touch, what blocks what, and when each step is done. `plan.md` stays the master: its phases, gates and rules apply here unchanged. Start every working session with the hard-rules block (plan.md §12).

**One repo (D17):** everything ends up in `prioby-profiler`. Step 1 does the consolidation; every later step works only inside this repo.

Written 2026-12-16 against `prioby-profiler` `3972f88` and `ebpf.git` `308dfa9`. Estimates are rough working days for one person, not measurements.

`OLD` = `~/Projects/fireweave/research/profiling-lab/basic_test` (today's lab, mostly not in git). Paths without a prefix are relative to the `prioby-profiler` root.

---

## 1. Where things stand

| Phase | State | Evidence |
|---|---|---|
| P0 | Done | D16; pins in NOTES Phase 0 |
| P1 | Items 1–5 verified in review; item 6 not done | `replace` matches parca-agent; both `.bpf.c` have `SEC("license") = "GPL"`; types `fireweave_net/fsync/ping` (`main.go:72,92`); `hasCap` (`main.go:87`); `int ret` in `recv_exit` (`net.bpf.c:153`); `tcp_close` deletes (`net.bpf.c:179`) |
| P4 | Half done | `SkipNativeResume` at `main.go:98` (`ebpf.git` `561bd4a`) |
| P9 | Docker Desktop only | NOTES Phase 9 |
| P2, P3, P7, P8, P10 | Not started | — |
| P5, P6 | Waiting for a decision | D9; P6 questions |

**Facts that shape the order (checked 2026-12-16):**
- Today the collector and docs are in `ebpf.git`; the lab (`OLD/research/tool-matrix-lab`, `OLD/parca-lab`, `OLD/pyroscope-lab`, `OLD/coroot-lab`) is **in no repo**.
- Both judges borrow `OLD/custom_ui`: its `node_modules` (`@grpc/grpc-js` 1.14.7, `@grpc/proto-loader` 0.7.15) and its `proto/` (Parca query/profilestore/metastore + `google/api`). Parca's own `proto/` has no `google/api`, so the copy is needed.
- 14 files in `tool-matrix-lab/results/` contain a local home path (`/Users/kalyanchowdary/Desktop/…`). They must be scrubbed or left out before they enter the public repo (D16).
- `pyroscope-lab/agent/pyroscope.jar` (5.4 MB third-party binary) should be fetched, not committed. Its version is not recorded: check before writing the fetch script.
- Upstream checkouts are large (parca 149 MB, profiler 38 MB) and not ours: they are fetched at the pins into `upstream/`, never committed.
- The eBPF build is **arm64 only**: `bpf2go -target arm64` (`probes.go:23-24`) and one arm64 `bpf/vmlinux.h`. The profiler side ships both arches (`tracer.ebpf.amd64`, `.arm64`).
- The Go module path is `fireweave.local/companion`; the Dockerfile and compose file assume the `Fireweave_ebpf` folder as build context.
- The Ruby offset is `ruby.go:1682` (`gc_objspace = 1320`); placeholder names at `ruby.go:113-114`. The frame counter is fed at `main.go:40`.

---

## 2. Blockers (owner, not code)

| # | Blocker | Blocks | State |
|---|---|---|---|
| B1 | Push access to `kalyanChowdary2000` repos | every push | **Resolved**: `gh` active account is `kalyanChowdary2000`. Plain `git push` may still use the keychain login of `kalyan-fireweave` |
| B3 | License for our Go code and the lab | Step 5 | Open (Apache-2.0 or MIT are the usual picks; eBPF C stays GPL-2.0) |
| B4 | Image registry and name; keep binary name `fwcollector`? | Step 5 | Open |
| B5 | "Prioby" name check | publishing | Open, owner searches |
| B6 | Off-CPU threshold default 0.1 | install doc, Step 7 | Open |
| B7 | P5 (Bun) and P6 (SDK) go / no-go | those phases | Open; not needed for v0.1.0 |
| B8 | How the benchmark page presents Parca, Pyroscope, Coroot (the lab and results become public with the repo) | Step 1 (results scrub), Step 8 | Open |

(The separate fork repo that P4 used to need is gone: D17 vendors the patch in `third_party/`.)

---

## 3. Order of work

```
Step 1  Consolidate into prioby-profiler (2 d)
Step 2  P1 finish (0.5 d)
Step 3  P4 Ruby, vendored patch (1.5 d) ─────────────┐
Step 4  Build: x86 + version (1.5 d) ──┐              │
B3, B4 ─► Step 5  P10 release files (2.5 d)           │
                         Step 6  P9 real nodes (2.5 d) │
                         Step 7  P7 judge rerun (1 d) ◄┘
                         Step 8  P8 docs + page (1.5 d) ──► v0.1.0
Afterwards (v0.2): Step 9 P2 compare script (2.5 d) → Step 10 P3 uprobe counter (4 d)
If decided:       P5 Bun (not estimated), P6 Node preload (3 d)
```

**Recommended release cut:** v0.1.0 = Steps 1–8 (about 13 working days once B3/B4 are decided): what is measured today, plus Ruby, x86_64, and the publish files. P2/P3 add the efficiency metrics and are features, not publish blockers, so they move to v0.2. plan.md lists them before P10; if you accept this, record it as **D18**.

---

## 4. Steps

### Step 1 — Consolidate into `prioby-profiler` (2 d)

Target layout: plan.md "Repo layout (D17)". Nothing in `OLD` is deleted until the check at the end passes.

1. **Collector with history:** in `OLD/Fireweave_ebpf`, `git subtree split -P companion -b collector-split`; in `prioby-profiler`, `git subtree add --prefix collector OLD/Fireweave_ebpf collector-split`.
2. **Docs:** copy `NOTES.md`, `architecture.html` → `docs/` (one commit; message cites `ebpf.git` `308dfa9`, where their history stays).
3. **Lab:**
   - `OLD/research/tool-matrix-lab` → `lab/tool-matrix/`; `OLD/research/tools-by-language.html` → `lab/` (`build-table.mjs` writes `../tools-by-language.html`, which still resolves).
   - `OLD/parca-lab` → `lab/parca/`: only what the lab uses (`docker-compose.yml`, `parca.yaml`, `parca-agent*.yaml`, scripts the NOTES cite). `medusa*`, `seed.sh` and `bench.sh` belong to another experiment; leave them out unless the compose file needs them.
   - `OLD/pyroscope-lab` → `lab/pyroscope/` without `agent/pyroscope.jar`; `OLD/coroot-lab` → `lab/coroot/`.
4. **Judge dependencies:** `lab/package.json` with `@grpc/grpc-js` 1.14.7 and `@grpc/proto-loader` 0.7.15 (+ lockfile); `OLD/custom_ui/proto` → `lab/proto/` (Apache-2.0, Parca's and Google's; keep their LICENSE). In `judge.mjs:74-77` and `fw-judge.mjs:44-47`, replace the `custom_ui` paths with `lab/` (`createRequire` on `lab/package.json`, `includeDirs: [lab/proto]`).
5. **Collector paths:**
   - `collector/go.mod:1` → `github.com/kalyanChowdary2000/prioby-profiler/collector`.
   - `collector/Dockerfile`: build context = repo root (`COPY collector/...`), so P4's `third_party/` is in reach.
   - `collector/compose.yml` → `deploy/compose.lab.yml`, `build: { context: .., dockerfile: collector/Dockerfile }`, still on the external `parca-lab_default` network (check the network name after moving `lab/parca`).
6. **Fetch script and ignores:** `scripts/fetch-upstream.sh` clones parca, parca-agent and Parca's profiler fork at the pins into `upstream/`, and downloads `pyroscope.jar` at its recorded version. `.gitignore`: `upstream/`, `lab/node_modules/`, `lab/pyroscope/agent/pyroscope.jar`, the bpf2go outputs (from `ebpf.git`'s `.gitignore`).
7. **Scrub before commit (D16):** remove the local home paths from the 14 result files, or leave the run logs out and keep only the `*.json` verdict files; re-grep for `/Users/`, tokens, hostnames. Keep every `fw-*.json` and `raw-*.json` that NOTES or the page cites.
8. **Paths in docs:** NOTES (deploy/rollback commands, file references), `architecture.html`; plan.md already uses the target paths.
9. **Check:** `npm ci` in `lab/`; `docker build -f collector/Dockerfile -t fwcollector .`; bring up `lab/parca`, the apps, `deploy/compose.lab.yml`; `node lab/tool-matrix/fw-judge.mjs --targets go-plain,python-plain` gives the same verdicts as `fw-2026-12-16T08-53-55-742Z.json`.
10. **After the check:** commit `ebpf.git` a README that points to `prioby-profiler`, push, then archive `ebpf.git` on GitHub (owner action). Remove the `OLD` copies only when you are satisfied.
- **Done when:** the step 9 check passes using only `prioby-profiler` + `upstream/`; nothing reads from `OLD`.

### Step 2 — Finish P1 (0.5 d)

- Write the P1 verification into `docs/NOTES.md`, quoting the lines in §1.
- Item 6, registration points for a new profile type: `newAgg(...)` calls (`collector/main.go:72,92`), `traceReporter` fields, `agg.flush` labels (`collector/profile.go:161-166`), `writeRaw` (`collector/writer.go`); judges query types by name. The server accepts any type name (plan §6).
- **Done when:** NOTES has all six items with file:line; no mismatch (or a ticket for each).

### Step 3 — P4 Ruby, vendored patch (1.5 d)

1. **GC counter first** (`collector/main.go:40`): frames named `(garbage collection)` or `(running)` are counted under their own type (e.g. `ruby-gc`), not as named Ruby frames. Extend `stats_test.go`. Deploy; the log line shows `ruby-gc` high on the current build.
2. **Vendor the profiler:** `git subtree add --prefix third_party/opentelemetry-ebpf-profiler https://github.com/parca-dev/opentelemetry-ebpf-profiler e145e0e53748 --squash` (unmodified, one commit). Record the base commit in NOTES.
3. **Patch:** `third_party/opentelemetry-ebpf-profiler/interpreter/ruby/ruby.go:1682` `1320` → `1328` (Ruby 3.3, arm64 branch), its own commit.
4. **Point the collector at it:** `go mod edit -replace go.opentelemetry.io/ebpf-profiler=../third_party/opentelemetry-ebpf-profiler`, then `GOOS=linux GOARCH=arm64 go mod tidy` (plan rule 10 exception).
5. Rebuild, deploy, `node lab/tool-matrix/fw-judge.mjs --targets ruby-plain`; check the frame log.
6. Optional after the gate: upstream PR with the NOTES "Ruby track" evidence. If it merges, drop `third_party/` and go back to the module pin.
- **Done when:** plan P4 gate: `ruby-gc` near 0; Ruby disk/DB/network named within a few points of 70/83/99%.

### Step 4 — Build: x86_64 and version (1.5 d)

1. **x86_64 eBPF:** add an x86 `vmlinux.h` (on an x86 BTF kernel: `bpftool btf dump file /sys/kernel/btf/vmlinux format c`), one per arch (`collector/bpf/arm64/`, `collector/bpf/x86/`); change `probes.go:23-24` so `bpf2go` builds both targets with the matching include path. Check `BPF_KPROBE` / `BPF_KRETPROBE` compile for both.
2. **`-version`:** `var version = "dev"` + a `-version` flag in `main.go`; `-ldflags "-X main.version=$VERSION"` in the Dockerfile.
3. **Multi-arch image:** `docker buildx build --platform linux/arm64,linux/amd64 -f collector/Dockerfile .`
- **Done when:** both images build; `-version` prints the tag; arm64 image passes the Step 1 judge check.

### Step 5 — P10 release files (2.5 d; needs B3, B4)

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
- **Done when:** someone with no context follows `docs/install.md` against their own Parca server and sees `fireweave_net` / `fireweave_fsync` (plan P10 gate).

### Step 6 — P9 real nodes (2.5 d; needs Step 4)

1. Deploy form for customers: DaemonSet (`deploy/daemonset.yaml`) if the first customers run Kubernetes; the `docker run` from Step 5 covers plain hosts.
2. Nodes: one arm64, one **x86_64**, kernels other than 7.0 (one near 5.10, e.g. a 5.15 or 6.1 LTS kernel).
3. On each: probes attach, one function named, fsync counts exact; `fw-judge.mjs` subset (the lab from `lab/` brought up there).
4. Overhead with the NOTES Phase 9 method.
- **Done when:** plan P9 gate; numbers in NOTES; plan §4.4 moves x86_64 and the kernels to "tested".

### Step 7 — P7 judge rerun (1 d)

- `node lab/tool-matrix/fw-judge.mjs` on all 8 targets; `node lab/tool-matrix/judge.mjs --targets ruby-plain` for the Ruby CPU cell (`bun` only if P5 ran).
- Expected change vs `fw-2026-12-16T08-53-55-742Z.json`: Ruby disk/DB/network named; everything else within a few points.
- **Done when:** plan P7 gate; delta table in NOTES.

### Step 8 — P8 docs and results page (1.5 d)

- NOTES and `docs/architecture.html`: Prioby name, prefix rule, Ruby cells, smaller gap list, P9 numbers.
- Results page: fix `build-table.mjs:89` (Java network: off-CPU, not Pyroscope's lock hook) and the `judge.mjs:307` comment; footnote every Parca disk/DB/network cell with the off-CPU setting; state the tested arches and kernels.
- **Done when:** plan P8 gate. Tag **v0.1.0**.

### Step 9 — P2 compare script (v0.2; 2.5 d)

- Task 1 first: labels on an agent profile and a collector profile; how the app's build version gets in (plan §5.4). If impossible without patching the agent, stop and record it.
- `collector/scripts/compare.mjs`: reuse the query code in `lab/tool-matrix/judge.mjs` (`parcaCall`, CPU and wallclock types) and the `docker inspect` name→id mapping (`fw-judge.mjs:90`). Outputs CPU ns (A), share of app CPU (C), calls / wait ns / ns per call (B1); markdown + JSON in `results/`.
- **Done when:** plan P2 gate.

### Step 10 — P3 uprobe call counter (v0.2; 4 d)

- Design first (plan P3 questions); then `collector/bpf/calls.bpf.c` (GPL line), attach with cilium/ebpf's executable uprobe API in `probes.go`, a `prioby_calls` agg, a flag (default off).
- Check `scoreOrders` survives inlining in the Rust release build first; measure probe cost (off vs on).
- **Done when:** plan P3 gate.

### If decided: P6 Node preload (3 d), P5 Bun (not estimated)

Follow the plan.md prompts. P6 goes in `collector/sdk/node`. P5 builds on `third_party/` from Step 3; estimate after its design step.

---

## 5. Working rules for each step

- One step per session; paste plan §12 first.
- Every step ends with a commit in `prioby-profiler`, the commit hash in `docs/NOTES.md` next to any judge run or `third_party/` change, and the gate result written down.
- A failed gate stops the step (plan rule 5).
- Anything committed is published (D16): no secrets, no local paths, no customer data; grep before committing lab output.
