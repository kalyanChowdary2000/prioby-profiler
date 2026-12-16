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
| `-flush` | `10s` | how often profiles are written |
| `-ping` | off | write one `fireweave_ping` profile and exit |
| `-version` | off | print the version and exit |

Exit codes: 1 = missing `CAP_CHECKPOINT_RESTORE` (or `CAP_SYS_ADMIN` before kernel 5.9); 2 = neither `-fsync` nor `-net`.

## Remove

```sh
docker rm -f prioby
```

The stock agent and Parca keep running. The profiles already written stay in Parca.

## What you get

See the support matrix in the [README](../README.md#support). The profile-type names start with `fireweave_` for historical reasons; they will not be renamed.
