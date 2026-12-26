# Contributing to Prioby

Thank you for helping. This page says how to build, how to check a change, and the rules every change follows.

Security problems: do not open an issue. See [SECURITY.md](SECURITY.md).

## What you need

- Docker with Compose. The collector builds inside Docker, so you do not need Go, clang or libbpf on your machine.
- Node 20 or newer and Python 3.11 or newer, for the SDK self-checks and the lab judge.
- Ruby 3.1 or newer is optional: without it the Ruby check runs in Docker.
- To run the collector itself: Linux 5.10 or newer with BTF (`/sys/kernel/btf/vmlinux`). Docker Desktop on a Mac works.

## Build

From the repo root:

```sh
docker build -f collector/Dockerfile -t prioby .
```

Run what you built with the try-it stack: `docker compose -f deploy/compose.yml -f deploy/compose.build.yml --profile parca up -d --build`.

The build runs `go generate` (bpf2go compiles the eBPF C), `go test`, then `go build`. A failing test fails the build.

## Check a change: one command

```sh
sh scripts/check.sh
```

The collector's build takes a few minutes the first time. `sh scripts/check.sh sdks config` runs only some of the parts `collector`, `sdks` and `config`.

It builds the collector image (with its tests) and the UI image, runs the five SDK self-checks, the UI server test (against a fake Parca) and the compare test, validates the Compose files, checks the syntax of the Node scripts and the relative links in the docs. CI (`.github/workflows/ci.yml`) runs the same script on every push and pull request, on amd64 and arm64.

## Run the end-to-end test

One command installs the try-it stack, runs the demo shop in two builds and a Node.js app with the SDK, and checks 17 scenarios, from install to a Parca outage, against the apps' own timings (about 7 minutes, on a host that can run the collector). Run it when you change the collector, the UI, `compare.mjs` or the Compose files, and put its result file in your pull request.

```sh
node tests/e2e/run.mjs
```

The scenarios: [tests/e2e/README.md](tests/e2e/README.md).

## Repository layout

| Path | What lives there |
|---|---|
| `collector/` | the collector (Go) and its eBPF C (`bpf/`, GPL-2.0) |
| `ui/` | the Prioby page: `server.mjs`, `index.html`, its test and Dockerfile |
| `tools/compare/` | `compare.mjs` (also the UI's query code) and its test |
| `sdk/<language>/` | the SDKs; their spec is `docs/sdk/spec.md` |
| `deploy/` | what users install: Compose, Kubernetes, the demo |
| `docs/` | user guides; `docs/project/` holds the plan, the implementation log, the evidence (NOTES) and release readiness |
| `tests/e2e/` | the end-to-end test and its result files |
| `lab/` | the accuracy lab: Parca, the collector next to it, 8 test apps, the judge and its results |
| `scripts/` | `check.sh` and its helpers |
| `third_party/`, `licenses/` | the vendored profiler library with our patches; licenses of the Go modules |

## Run the lab judge

`scripts/check.sh` proves the code builds. It does not prove the collector names the right functions. That is the job of the judge: it puts load on 8 test apps (one per language) and scores what Parca shows against each app's own `/stats`. Run it when you change a probe, the collector or an SDK.

```sh
(cd lab && npm ci)
docker compose -f lab/parca/docker-compose.yml up -d
docker compose -f lab/compose.yml up -d --build
docker compose -f lab/tool-matrix/docker-compose.yml up -d
docker compose -f lab/tool-matrix/apps/go/compose.yml up -d go-plain
cd lab/tool-matrix && node fw-judge.mjs --targets go-plain
```

They install what the judge needs, start the lab's Parca server and the stock agent (which takes the CPU samples: the judge scores its names of the CPU, and the collector's of the waits), build and start the collector from your checkout, start the database and the service that the apps call, start the app to score (one such line for each), and run the judge (its usage is at the top of `fw-judge.mjs`).

Compare the new `results/fw-*.json` with the last one. Put the run file and what changed in your pull request.

## Rules

- **Measured numbers only.** Every number in code comments, docs or the pull request comes from a run you made, with the run file or command. Do not quote overhead or accuracy figures from other projects.
- **Check before you claim.** Every path, flag and API you write about must exist in the code. If something does not exist yet, say so.
- **eBPF C stays GPL-2.0.** Every file in `collector/bpf/` starts with `// SPDX-License-Identifier: GPL-2.0` and declares a GPL-compatible license string (the kernel requires it). Do not copy eBPF C from Parca or the OpenTelemetry profiler: write our own, or use the profiler as a Go dependency.
- **Patches to the vendored profiler** (`third_party/opentelemetry-ebpf-profiler`) go in as separate commits and keep its licenses. Say in the pull request that you touched it. A change to its kernel code needs both objects rebuilt and in the same commit ([how](GPL-SOURCE.md)).
- **Licenses.** Everything else is Apache-2.0 ([LICENSE](LICENSE)). If you add a Go dependency, run `scripts/third-party.sh` to regenerate `licenses/`. Keep the SDKs free of new dependencies (today only the .NET SDK has three, all MIT: two from Microsoft and Lib.Harmony); open an issue first if you need one.
- **One change per pull request**, with the reason in the description. `main` takes changes only through a pull request that the maintainer has approved; a new commit after the approval needs a new approval.
- **Changelog.** A change users will notice gets a line in [CHANGELOG.md](CHANGELOG.md) under the next version.

## Releases (maintainers)

1. `sh scripts/bump-version.sh X.Y.Z`: writes `VERSION` and every pin: the image tags in `deploy/` and the docs, the release download links, the Helm chart, the page's install commands, and every SDK's package version (the SDKs move with the release).
2. Rename the CHANGELOG.md section to `## vX.Y.Z — YYYY-MM-DD` (today's date).
3. Commit, then push the tag: `git tag vX.Y.Z && git push origin vX.Y.Z`.

`.github/workflows/release.yml` first checks that every pin is the tag and the section is dated (it fails otherwise, and publishes nothing), then builds and pushes the collector and UI images for amd64 and arm64 to ghcr.io, signs them, and creates the GitHub release from that CHANGELOG section, with the install files, the Helm chart, the collector binaries, the license texts and the signed SHA256SUMS attached. Then it publishes the SDKs: the Node/Bun one to npm, the others to the registries that the repository variable `SDK_REGISTRIES` names (any of `pypi rubygems nuget maven`; the rest is skipped). `:latest` is the highest version: a tag with a `-` (`v1.2.0-rc1`), which makes a pre-release, and a fix for an older version do not move it; on npm the first gets the tag `next`, the second one like `latest-1.2`. A tag that is released already is refused. An SDK version already on a registry fails its job (re-runs skip it). Every push to `main` also publishes the Node/Bun SDK to npm as `X.Y.(Z+1)-main.<run>` under the `next` tag. Owner steps for registries and GitHub settings: [release-readiness.md](docs/project/release-readiness.md#owner-steps).

By contributing you agree that your contribution is licensed under the license of the files you change, and you follow the [Code of Conduct](CODE_OF_CONDUCT.md).
