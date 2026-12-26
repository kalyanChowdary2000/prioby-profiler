# Raw results

What the test scripts wrote, kept so that a number in the docs can be checked.

| Files | What they hold | Used in |
|---|---|---|
| [`overhead-2026-12-26/`](overhead-2026-12-26) | What this version costs four apps under load, next to v1.3.0, to v1.2.1 and to no profiler; its CPU time with idle apps, and its memory ([below](#overhead-2026-12-26)) | [What Prioby costs](../../../docs/numbers.md#overhead), the README |
| [`overhead-2026-12-26-v1.4.0/`](overhead-2026-12-26-v1.4.0) | Three rounds of the same test: v1.4.0 (`new`), v1.3.1 (`v131`) and no profiler (`off`), on the same virtual machine; `rounds-nested.jsonl`: the same with nested virtualization on; `bun.jsonl`: five rounds with a Bun app alone | the same section |
| [`overhead-2026-12-25/`](overhead-2026-12-25) | The same for v1.3.0, on a day when other work ran on the computer ([below](#overhead-2026-12-25)) | the same section |
| `judge-2026-12-14*.json` | Pyroscope, Parca and Coroot's node agent against each app's own timings. For each app the newest file counts. The script, `judge.mjs`, was removed later: `git show fa6b1b61^:lab/tool-matrix/judge.mjs` prints it | [Compared with other tools](../../../docs/overview.md#compared-with-other-tools) |
| `obi-2026-12-14*.json` | The same for OBI (`obi-judge.mjs`) | the same section |
| `fw-*.json`, `raw-*.json`, `overhead-*.json`, `inventory-*.json`, `run-*.log`, the other folders | Runs of versions up to v1.2.0, which took the CPU samples from the Parca agent (`fw-judge.mjs`, `overhead.mjs`, `inventory.mjs`) | the records in [docs/project/](../../../docs/project/NOTES.md) |

The result files of the end-to-end test are in [tests/e2e/results/](../../../tests/e2e/results).

**Published without a raw file,** among others: the table per language in [Is my system supported?](../../../docs/support.md#what-you-get-per-language) (2026-12-24), and the simulation behind the tables of [Compare two deploys](../../../docs/compare.md).

## overhead-2026-12-26

Four test apps, each held to 0.75 CPU and all under load at the same time, on a virtual machine with 6 CPUs and 8 GB (Linux 7.0, arm64): [how it is measured](../../../docs/numbers.md#how-it-is-measured). Beside it the computer had only background services to run, about half a core of its 15.

| File | What it holds |
|---|---|
| `rounds.jsonl` | Three rounds, one line per run. `mode`: `off` is no profiler, `new` is v1.3.1 (the code of 2026-12-26), `v130` is v1.3.0, `old` is v1.2.1 with its Parca agent. Per app: requests a second, median and 99th percentile in ms, errors. Per container: CPU in % of one core, anonymous memory in MiB. `ebpf`: the time inside the eBPF programs |
| `rounds-every-probe.jsonl` | Two rounds: `off`, and `all`, which is `new` with `-lock -fileio -runq -in -chan -gc` on |
| `per-event.txt` | `new` in round 3: the ten eBPF programs that took the most time: how often each ran, and its mean time |
| `idle.txt` | The collector's CPU time per half second while the apps get no request, three times for v1.3.0 and for this version (`new57`) |
| `memory.txt` | What `docker stats` shows for each version under the same load, and what it is made of. The image that it names is only the container's: the collector to be measured is mounted into it, except for `old` |
| `endurance.txt` | 26 minutes on a host that builds C++ all the time, starts new programs and starts containers in six languages one after the other: the collector's memory, once a minute |
| `report.py` | `python3 report.py rounds.jsonl` prints the medians that the docs give |
| `rounds.sh`, `load.sh`, `cost.sh`, `idle.sh`, `memory.sh`, `endurance.sh` | The scripts, as they ran on that machine. They expect the Compose files of the versions and the test apps there, so they show how it was done; `overhead.mjs` is the one to run on yours |

## overhead-2026-12-25

Measured while other work ran on the same computer. Both versions took 2.6 times as much CPU time as a day later.

Four test apps, each held to 0.75 CPU and all under load at the same time, on a virtual machine with 6 CPUs and 8 GB (Linux 7.0, arm64): [how it is measured](../../../docs/numbers.md#how-it-is-measured), except that this run had no first run that does not count, and the programs that measure had not run before.

| File | What it holds |
|---|---|
| `rounds.jsonl` | Three rounds, one line per run. `mode`: `off` is no profiler, `old` is v1.2.1 with its Parca agent, `new` is v1.3.0's collector (built just before the release; only one warning changed after it). Per app: requests a second, median and 99th percentile in ms, errors. Per container: CPU in % of one core, anonymous memory in MiB. `ebpf`: the time inside the eBPF programs |
| `rounds-every-probe.jsonl` | Two rounds: `off`, and `all`, which is `new` with `-lock -fileio -runq -in -chan -gc` on. The load generator gave no result for the Java app in round 1 of `off`, so Java is compared with one round |
| `per-event.txt` | `new` in round 3: the ten eBPF programs that took the most time: how often each ran, and its mean time |
| `report.py` | `python3 report.py rounds.jsonl` prints the medians that the docs give |
| `rounds.sh`, `load.sh`, `cost.sh` | The scripts, as they ran on that machine. They expect the Compose files of both versions and the test apps there, so they show how it was done; `overhead.mjs` is the one to run on yours |
