## What and why

<!-- One change. What it does and the reason. Link the issue if there is one. -->

## How you checked it

- [ ] `sh scripts/check.sh` passes
- [ ] Changed a probe, the collector or an SDK: ran the lab judge (`lab/tool-matrix/fw-judge.mjs`); run file and what changed:
- [ ] Every number in this change comes from a run I made (no figures from other projects)

## Licenses

- [ ] eBPF C in `collector/bpf/` keeps `// SPDX-License-Identifier: GPL-2.0` and is not copied from Parca or the OpenTelemetry profiler
- [ ] New Go dependency: ran `scripts/third-party.sh`
- [ ] Touches `third_party/` (the vendored profiler): say so here

## Changelog

- [ ] Users will notice this: added a line to `CHANGELOG.md`
