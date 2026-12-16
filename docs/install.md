# Install

`prioby` runs next to an unmodified Parca server and the stock `parca-agent`. The agent profiles CPU and uploads debuginfo; `prioby` adds the function behind database, network and disk waits. You need both.

## Requirements

- Linux 5.10 or newer with BTF (`ls /sys/kernel/btf/vmlinux`). Tested: 7.0, arm64. x86_64: the image builds; not yet run on an x86 kernel.
- A Parca server (tested: v0.30.1) on a **private network**: its write endpoint has no authentication ([SECURITY.md](../SECURITY.md)).
- `parca-agent` (tested: v0.52.1) on the same host.
- Docker.

## 1. Run the stock agent

Run `parca-agent` as Parca documents it, with off-CPU recording on. It is off by default, and stock Parca's own wait results need it:

```
--off-cpu-threshold=0.1
```

The value is the share of off-CPU events recorded. 0.1 named the same functions as 1 at about a quarter of the agent CPU (agent CPU median 2.2% of one core vs 8.2% at 1; Java and Rust, 6 of 6 functions named at both; [NOTES](NOTES.md) "Sampling test"). Parca's wait values are then about 10% of the real time. The lab judge uses 1.

CPU sampling rate: the agent's default, 19 Hz, is what we tested most. `--profiling-cpu-sampling-frequency=100` gives about 5× the samples for about 28% more agent memory and the same median CPU (NOTES "P11"). 1000 Hz used 3.4× the memory; use it only for short investigations.

## 2. Run prioby

```sh
docker run -d --name prioby --restart unless-stopped \
  --pid host --cgroupns host \
  --cap-add BPF --cap-add PERFMON --cap-add SYS_PTRACE \
  --cap-add SYS_RESOURCE --cap-add SYSLOG --cap-add CHECKPOINT_RESTORE \
  -v /sys/kernel/debug:/sys/kernel/debug \
  -v /sys/fs/cgroup:/sys/fs/cgroup:ro \
  ghcr.io/kalyanchowdary2000/prioby:v0.1.0 \
  -server http://<parca-host>:7070 -fsync -net
```

Until the image is published, build it from this repository: `docker build -f collector/Dockerfile -t prioby .` and use `prioby` as the image name.

If the Parca server runs in Docker on the same host, add `--network <its network>` and use its container name in `-server`.

## 3. Check it

```sh
docker logs prioby
```

Expect `probe fsync_wait attached` and `probe net_wait attached`, then every 60 s a `frames (...)` line. A frame type whose frames are all unnamed (`total/unnamed` equal), other than `native`, means its runtime is not being walked.

In Parca, the profile types `fireweave_net` and `fireweave_fsync` appear after the first flush (10 s) with traffic. Health check, writes one tiny `fireweave_ping` profile:

```sh
docker exec prioby /prioby -server http://<parca-host>:7070 -ping
```

## Flags

| Flag | Default | Meaning |
|---|---|---|
| `-server` | `http://parca:7070` | Parca server base URL |
| `-fsync` | off | fsync probe → `fireweave_fsync` |
| `-net` | off | outgoing-TCP round probe → `fireweave_net` |
| `-calls` | off | count calls of these native functions → `prioby_calls` (see below) |
| `-flush` | `10s` | how often profiles are written |
| `-ping` | off | write one `fireweave_ping` profile and exit |
| `-version` | off | print the version and exit |

Exit codes: 1 = missing `CAP_CHECKPOINT_RESTORE` (or `CAP_SYS_ADMIN` before kernel 5.9); 2 = none of `-fsync`, `-net`, `-calls`.

`-calls main.scoreOrders,score_orders` counts every call of the named functions, in every process on the host that runs a binary holding them. Name each function the way Parca shows it: the exact symbol for C and Go (`main.scoreOrders`), the function's own name for Rust (`score_orders`; plain functions, not generic ones). It works only for compiled code (C, C++, Go, Rust) and needs:

- kernel 6.6 or newer (one `uprobe_multi` link per binary; no extra capability);
- a symbol table in the binary: Go built with `-ldflags=-s` and stripped binaries have none;
- a function that is not inlined everywhere: a Rust release build often inlines small functions (in the lab, `score_orders` has no symbol). `#[inline(never)]` on the function should keep its symbol (not tested here).

Each call costs one trap into the kernel. In the lab, counting a 9 ms Go function at about 800 calls per second cost nothing measurable ([NOTES](NOTES.md) "P3"); the cost for functions called far more often was not measured. The compare script shows CPU per call for counted functions.

## Compare two builds (optional)

`collector/scripts/compare.mjs` compares one app across two time windows, for example before and after a deploy. For each function it prints CPU time, share of the app's CPU, and for database, network and disk waits: calls, wait time and time per call. It reads the Parca query API only. Run it by hand from a checkout, after `npm ci` in `lab/`.

It needs two labels the stock agent adds when its config has these relabel rules (`--config-path`; see `lab/parca/parca-agent.yaml`):

```yaml
relabel_configs:
  - source_labels: [__meta_docker_container_name]
    target_label: container
  - source_labels: [__meta_docker_container_id]   # joins agent profiles to prioby's (container_id)
    target_label: container_id
  - source_labels: [__meta_docker_container_label_org_opencontainers_image_version]
    target_label: version                          # the app's build
```

`version` comes from the app container's `org.opencontainers.image.version` label. Set it in your image or with `docker run --label`. An image that does not set it inherits its base image's value (e.g. `24.04`). Restart the agent after changing its config.

```sh
node collector/scripts/compare.mjs --container <name> \
  --a 2026-12-16T14:46:30Z/2026-12-16T14:47:55Z --b 2026-12-16T14:50:00Z/2026-12-16T14:51:25Z \
  --fn score_orders,list_products
```

`--fn` takes exact function names as Parca shows them; without it the script lists the top 15 functions. Name functions that the compiler inlined with `--fn`: Parca's top table does not list them. The markdown and JSON go to `results/` (`--out` to change). prioby writes a profile every 10 s, stamped with the start of those 10 s: leave at least 10 s without the load you compare between the two windows, or one window counts the other's calls.

## Remove

```sh
docker rm -f prioby
```

The stock agent and Parca keep running. The profiles already written stay in Parca.

## What you get

See the support matrix in the [README](../README.md#support). The profile-type names start with `fireweave_` for historical reasons; they will not be renamed.
