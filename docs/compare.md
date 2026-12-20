# Compare two deploys

`tools/compare/compare.mjs` puts one app's two builds side by side, per function: CPU, share of the app's CPU, waits on the database, other services and the disk, time per call, and with the SDKs async waits and memory. It reads your Parca server; it needs Node 20.3 or newer and no packages, so you can copy the one file anywhere (`curl -O https://raw.githubusercontent.com/kalyanChowdary2000/prioby-profiler/main/tools/compare/compare.mjs`).

## 1. Label your builds

Give each build a version label, then deploy as usual:

- **Docker:** the image label `org.opencontainers.image.version` (in your Dockerfile: `LABEL org.opencontainers.image.version="1.4.2"`, or `docker run --label org.opencontainers.image.version=1.4.2`). An image without it inherits its base image's value (for example `24.04`), so set it.
- **Kubernetes:** the pod label `app.kubernetes.io/version: "1.4.2"`.
- **SDK data** uses the same container, so it needs nothing more. `PRIOBY_VERSION` also sets the SDK's own `version` label.

The agent's relabel rules turn these into the `version` label ([deploy/parca-agent.yaml](../deploy/parca-agent.yaml), [Kubernetes](kubernetes.md)); prioby adds the same label itself.

## 2. Run it

```sh
node compare.mjs --parca http://<parca>:7070 --container shop --a version=1.4.1 --b version=1.4.2 --since 6h --match 'shop'
```

| Option | Meaning |
|---|---|
| `--container` | the container name, as the Prioby page's Apps list shows it (the `container` label); a regular expression matches replicas (`'shop-.*'`) |
| `--a`, `--b` | `version=<v>`: that build, searched in the last `--since`; or a time window `<from>/<to>` (ISO times or epoch ms) |
| `--since` | how far back `version=` looks (default `1h`; `30m`, `6h`, `2d`) |
| `--match` | show only functions whose name matches (your package, module or class name) |
| `--fn` | exact function names instead, as the Prioby page shows them (also finds functions the compiler inlined) |
| `--top` | rows per table (default 15) |
| `--fail-over N` | exit 1 if a function got more than N% worse (below) |
| `--out` | folder for the Markdown and JSON reports (default `results`) |

`PRIOBY_TOKEN`, if set, is sent as a bearer token.

## 3. Read it

Measured in the lab: build B of a Go app does twice the CPU work per call.

```
| function | CPU ms (A → B) | share of app CPU (A → B) | change, points | calls (A → B) | CPU µs per call (A → B) |
| main.scoreOrders | 20421.1 → 36789.5 | 77.9% → 86.7% | +8.8 | 6246 → 5575 | 3269.5 → 6599.0 |

## Waits on the database and other services (network)
| function | calls (A → B) | wait ms (A → B) | ms per call (A → B) |
| main.listProducts | 10421 → 9442 | 319682.2 → 289757.8 | 30.68 → 30.69 |
```

- **CPU ms** and **wait ms** are totals over each side; they grow with traffic. Compare the **per call** columns and the **share** across builds.
- **CPU per call** needs call counts: prioby's `-calls` for compiled languages (Go, Rust, C). Without them the CPU table shows totals and shares only.
- A function that waits on several things appears in several tables. A table with no data in either side is listed at the end.

## 4. Use it as a gate in CI/CD

After a canary or staging run has had real traffic for a while:

```sh
node compare.mjs --parca "$PARCA" --container shop --a version="$OLD" --b version="$NEW" --since 2h --match 'shop' --fail-over 25
```

It exits 1, and lists the functions, when a function's time per call (CPU or wait) or its share of the app's CPU rose by more than 25%. Rows with fewer than 10 calls on a side are not judged, and neither are gRPC stream waits and Go channel waits: their time includes idle time, so it moves with traffic, not with code. The collector's `[not unwound]` placeholder (a busy host's calls with no stack, [numbers.md](numbers.md)) is never a row. Pick the threshold above your normal noise: in the lab, disk flush times moved by about 20% between two runs of the same code, so a 20% gate flagged an unchanged `fsync` function. Exit code 2 means the command could not run (no data for a side, bad options).

## 5. A pull request comment (GitHub Actions)

`.github/actions/prioby-compare` runs the same gate and posts its tables as one comment on the pull request, updated on every run (one comment per app). It fails the job when a function got slower (exit 1) or the comparison could not run (exit 2), after commenting. The runner must reach your Parca server (a self-hosted runner, or Parca behind a proxy with `PRIOBY_TOKEN`).

```yaml
on: pull_request
permissions:
  contents: read
  pull-requests: write # the comment
jobs:
  prioby:
    runs-on: ubuntu-24.04 # needs Node 20.3 or newer, bash and gh: GitHub's runners have them
    steps:
      # ... deploy the pull request's build to staging with version=${{ github.event.pull_request.head.sha }} and let it take traffic ...
      - uses: kalyanChowdary2000/prioby-profiler/.github/actions/prioby-compare@main # pin a release tag or commit
        with:
          parca: ${{ vars.PARCA_URL }}
          container: shop
          a: version=${{ github.event.pull_request.base.sha }}
          b: version=${{ github.event.pull_request.head.sha }}
          since: 2h
          match: shop
          fail-over: 25
          parca-token: ${{ secrets.PARCA_TOKEN }} # optional
```

| Input | Default | Meaning |
|---|---|---|
| `parca` | required | Parca server URL |
| `container`, `a`, `b` | required | as `--container`, `--a`, `--b` above |
| `since`, `match` | `2h`, none | as `--since`, `--match` |
| `fail-over` | `25` | as `--fail-over` |
| `parca-token` | none | sent as `PRIOBY_TOKEN` |
| `comment` | `true` | `false`: no comment, only the job summary and the exit code |
| `github-token` | `github.token` | the token that writes the comment |

Outputs: `result` (`pass`, `slower`, `error`) and `report` (the Markdown file). The report is also added to the job summary. To keep the job green and only comment, set `continue-on-error: true` on the step. A pull request from a fork gets a read-only token, so the comment fails there; run it on `pull_request_target` only if you know what that exposes.

## Rules of thumb

- Give both sides similar traffic; per-call numbers are fair across different amounts of traffic, totals are not.
- With time windows, leave at least 10 seconds between them: prioby writes every 10 seconds, and a block that spans both windows counts in both.
- Live memory (`inuse_space`) is shown as shares, because summing snapshots has no meaning.
- The Prioby page's **Compare builds** shows the same rows and the same gate at 25%, with the command to run it in CI ([ui.md](ui.md#compare-builds)). Its **Two time ranges** mode compares two windows of one app, as `--a <from>/<to> --b <from>/<to>`, for an app whose builds carry no version label of their own.
