# Contributing to Prioby

Thank you for helping. This page says how to build, how to check a change, and the rules every change follows.

Security problems: do not open an issue. See [SECURITY.md](SECURITY.md).

## What you need

- Docker with Compose. The collector builds inside Docker, so you do not need Go, clang or libbpf on your machine.
- Node 20 or newer and Python 3.11 or newer, for the SDK self-checks and the lab judge.
- Ruby 3.1 or newer is optional: without it the Ruby check runs in Docker.
- To run the collector itself: Linux 5.10 or newer with BTF (`/sys/kernel/btf/vmlinux`). Docker Desktop on a Mac works.

## Build

```sh
docker build -f collector/Dockerfile -t prioby .   # from the repo root
```

The build runs `go generate` (bpf2go compiles the eBPF C), `go test`, then `go build`. A failing test fails the build.

## Check a change: one command

```sh
sh scripts/check.sh               # everything (the collector build takes a few minutes the first time)
sh scripts/check.sh sdks config   # only some parts: collector, sdks, config
```

It builds the collector image (with its tests), runs the five SDK self-checks, validates `deploy/compose.yml` and checks the syntax of the Node scripts. CI (`.github/workflows/ci.yml`) runs the same script on every push and pull request, on amd64 and arm64.

## Run the lab judge

`scripts/check.sh` proves the code builds. It does not prove the collector names the right functions. That is the job of the judge: it puts load on 8 test apps (one per language) and scores what Parca shows against each app's own `/stats`. Run it when you change a probe, the collector or an SDK.

```sh
(cd lab && npm ci)                                             # judge dependencies
docker compose -f lab/parca/docker-compose.yml up -d           # lab Parca server + stock agent
docker compose -f deploy/compose.lab.yml up -d --build         # the collector, built from your checkout
docker compose -f lab/tool-matrix/apps/go/compose.yml up -d go-plain   # each app you want to score
cd lab/tool-matrix && node fw-judge.mjs --targets go-plain     # usage line at the top of fw-judge.mjs
```

Compare the new `results/fw-*.json` with the last one. Put the run file and what changed in your pull request.

## Rules

- **Measured numbers only.** Every number in code comments, docs or the pull request comes from a run you made, with the run file or command. Do not quote overhead or accuracy figures from other projects.
- **Check before you claim.** Every path, flag and API you write about must exist in the code. If something does not exist yet, say so.
- **eBPF C stays GPL-2.0.** Every file in `collector/bpf/` starts with `// SPDX-License-Identifier: GPL-2.0` and declares a GPL-compatible license string (the kernel requires it). Do not copy eBPF C from Parca or the OpenTelemetry profiler: write our own, or use the profiler as a Go dependency.
- **Patches to the vendored profiler** (`third_party/opentelemetry-ebpf-profiler`) go in as separate commits and keep its licenses. Say in the pull request that you touched it.
- **Licenses.** Everything else is Apache-2.0 ([LICENSE](LICENSE)). If you add a Go dependency, run `scripts/third-party.sh` to regenerate `licenses/`. Keep the SDKs free of new dependencies (today only the .NET SDK has two, MIT libraries from Microsoft); open an issue first if you need one.
- **One change per pull request**, with the reason in the description.
- **Changelog.** A change users will notice gets a line in [CHANGELOG.md](CHANGELOG.md) under the next version.

## Releases (maintainers)

Add a `## vX.Y.Z` section to CHANGELOG.md, then push the tag: `git tag vX.Y.Z && git push origin vX.Y.Z`. `.github/workflows/release.yml` builds and pushes the image for amd64 and arm64 to `ghcr.io/kalyanchowdary2000/prioby`, signs it and creates the GitHub release from that CHANGELOG section. The SDKs are not published yet.

By contributing you agree that your contribution is licensed under the license of the files you change, and you follow the [Code of Conduct](CODE_OF_CONDUCT.md).
