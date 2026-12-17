# Install

`prioby` runs next to an unmodified Parca server and the stock `parca-agent`. The agent profiles CPU and uploads debuginfo; `prioby` adds the function behind database, network and disk waits. You need both.

## Before you start

- A Linux server with Docker, kernel 5.10 or newer. Check: `ls /sys/kernel/btf/vmlinux` must list a file. Tested: kernel 7.0 on arm64; x86_64 builds but has not been run yet. Kubernetes: [kubernetes.md](kubernetes.md).
- Not supported: nodes whose PIDs are not the kernel's own (kind, k3d, minikube with the Docker driver, Docker in Docker). The eBPF profiler under both Prioby and the stock Parca agent fails to load there (tested with kind).
- A copy of this repository on that server (`git clone https://github.com/kalyanChowdary2000/prioby-profiler`): the image is built from it until it is published.

## Install: one command

Run from the repository folder. Pick one:

**Try it on one machine.** This also starts a Parca server; open http://localhost:7070 afterwards. The page listens on this machine only (`PARCA_BIND` below); from another computer use `ssh -L 7070:localhost:7070 <server>`.

```sh
docker compose -f deploy/compose.yml --profile parca up -d
```

**Send to your own Parca server** (tested: v0.30.1). Put it on a private network: its write endpoint has no login ([SECURITY.md](../SECURITY.md)).

```sh
PARCA=10.0.0.5:7070 docker compose -f deploy/compose.yml up -d
```

The first run builds the image (a few minutes). This starts two containers on the server:

- **parca-agent**: the stock Parca agent (v0.52.1). It records what uses the CPU and uploads what Parca needs to name compiled code. Already set up with off-CPU recording at 0.1 and the labels the compare script needs (`container`, `container_id`, `version`; `deploy/parca-agent.yaml`). If this server already runs a `parca-agent`, stop it first: one is enough.
- **prioby**: the collector. It records database, network and disk waits with the function that caused them.

Optional settings go in front of the command, like `PARCA` above:

| Setting | Default | What it does |
|---|---|---|
| `PARCA` | the Parca server of `--profile parca` | your Parca server, `host:port` |
| `NODE_NAME` | `docker-host` | this server's name in Parca (`node` label) |
| `OFF_CPU` | `0.1` | share of off-CPU events the agent records (below) |
| `CPU_HZ` | `19` | agent CPU samples per second (below) |
| `PRIOBY_CALLS` | none | native functions to count (`-calls`, below) |
| `PARCA_PORT` | `7070` | web page port of the `--profile parca` server |
| `PARCA_BIND` | `127.0.0.1` | address that port listens on; `0.0.0.0` opens it to the network (it has no login) |
| `PRIOBY_TOKEN` | none | sent as `Authorization: Bearer <token>` with every write, for a proxy in front of Parca |

**Check it:** `docker compose -f deploy/compose.yml ps` shows `prioby` as `healthy` within a minute: it has written a test profile to Parca. `docker compose -f deploy/compose.yml exec prioby /prioby -check -server http://${PARCA:-parca:7070}` prints what this host supports (kernel, BTF, capabilities, the Parca server, container labels) with `ok`, `warn` or `FAIL` per line. In Parca, the profile types `fireweave_net` and `fireweave_fsync` appear 10 s after your apps do network or disk work, next to the agent's CPU profiles.

**Remove:** `docker compose -f deploy/compose.yml --profile parca down`. Profiles already written stay in your own Parca server; the `--profile parca` server loses them.

Both the agent and prioby label profiles with `node`, `container` (the container name) and `version`, so one filter such as `{container="shop"}` selects an app's CPU and its waits. prioby reads names and labels from the Docker socket (mounted read-only; remove that line in `deploy/compose.yml` to leave them out, see [SECURITY.md](../SECURITY.md)). To label profiles with your app's build, set the `org.opencontainers.image.version` label on your app's container (in its image, or `docker run --label org.opencontainers.image.version=1.4.2`).

### Agent settings, measured

Off-CPU at 0.1 named the same functions as at 1 for about a quarter of the agent CPU (agent CPU median 2.2% of one core vs 8.2% at 1; Java and Rust, 6 of 6 functions named at both; [NOTES](NOTES.md), section "Sampling test"). Parca's own wait values are then about 10% of the real time. The lab's scoring runs use 1.

CPU sampling: 19 Hz, the agent's default, is what we tested most. 100 Hz gives about 5× the samples for about 28% more agent memory and the same median CPU ([NOTES](NOTES.md), section "P11"). 1000 Hz used 3.4× the memory; use it only for short investigations.

## Install without Compose

Run the stock `parca-agent` as Parca documents it, with `--off-cpu-threshold=0.1` and the relabel rules of `deploy/parca-agent.yaml` (`--config-path`). Then:

```sh
docker build -f collector/Dockerfile -t prioby .
docker run -d --name prioby --restart unless-stopped \
  --pid host --cgroupns host \
  --cap-add BPF --cap-add PERFMON --cap-add SYS_PTRACE \
  --cap-add SYS_RESOURCE --cap-add SYSLOG --cap-add CHECKPOINT_RESTORE \
  -v /sys/kernel/debug:/sys/kernel/debug \
  -v /sys/fs/cgroup:/sys/fs/cgroup:ro \
  -v /var/run/docker.sock:/var/run/docker.sock:ro \
  -e NODE_NAME=$(hostname) \
  prioby -server http://<parca-host>:7070 -fsync -net
```

If the Parca server runs in Docker on the same host, add `--network <its network>` and use its container name in `-server`. Once published, the image will be `ghcr.io/kalyanchowdary2000/prioby:v0.1.0`.

Check: `docker exec prioby /prioby -check -server http://<parca-host>:7070`, then `docker logs prioby` shows `probe fsync_wait attached` and `probe net_wait attached`, then every 60 s a `frames (...)` line. A frame type whose frames are all unnamed (`total/unnamed` equal), other than `native`, means its runtime is not being walked. Health check (writes one tiny `fireweave_ping` profile): `docker exec prioby /prioby -server http://<parca-host>:7070 -ping`.

## Flags

| Flag | Default | Meaning |
|---|---|---|
| `-server` | `http://parca:7070` | Parca server base URL |
| `-fsync` | off | fsync probe → `fireweave_fsync` |
| `-net` | off | outgoing-TCP round probe → `fireweave_net` |
| `-calls` | off | count calls of these native functions → `prioby_calls` (see below) |
| `-flush` | `10s` | how often profiles are written (1s to 10m) |
| `-node` | env `NODE_NAME`, else the host name | `node` label on every profile |
| `-meta` | `auto` | where container names come from: `docker` (the Docker socket), `kubernetes` (the API, this node's pods), `off`; `auto` picks Kubernetes inside a pod, else Docker if its socket is mounted |
| `-metrics` | off | serve operator metrics on this address, e.g. `:9464` (`/metrics`, Prometheus format) |
| `-check` | off | print what this host supports and exit: 0 ready, 1 something required is missing |
| `-ping` | off | write one `fireweave_ping` profile and exit |
| `-version` | off | print the version and exit |

Environment: `PRIOBY_TOKEN` is sent as a bearer token with every write. `SSL_CERT_FILE` points at your own CA for an `https://` server (the image carries the public CAs).

At start prioby runs the same checks as `-check` and logs each line that is not `ok`. Exit codes: 1 = this host cannot run it (a `FAIL` line says why), or the tracer stopped (so `restart: on-failure` and Kubernetes restart it); 2 = a bad flag, or none of `-fsync`, `-net`, `-calls`.

When Parca cannot be reached, prioby keeps up to 30 unsent windows (5 minutes at `-flush 10s`) and sends them, oldest first, once it can; older windows are dropped and counted. In the lab, a 46 s outage lost nothing: 199 of 200 fsync calls made during it arrived (the first call of a new process can be missed).

Operator metrics (`-metrics`): `prioby_traces_total`, `prioby_net_unjoined_total`, `prioby_series_written_total`, `prioby_write_errors_total`, `prioby_windows_dropped_total`, `prioby_pending_windows`, `prioby_last_write_timestamp_seconds`, `prioby_build_info`.

`-calls main.scoreOrders,score_orders` counts every call of the named functions, in every process on the host that runs a binary holding them. Name each function the way Parca shows it: the exact symbol for C and Go (`main.scoreOrders`), the function's own name for Rust (`score_orders`; plain functions, not generic ones). It works only for compiled code (C, C++, Go, Rust) and needs:

- kernel 6.6 or newer (one `uprobe_multi` link per binary; no extra capability). On an older kernel prioby logs a warning and runs without call counting;
- a symbol table in the binary: Go built with `-ldflags=-s` and stripped binaries have none;
- a function that is not inlined everywhere: a Rust release build often inlines small functions (in the lab, `score_orders` has no symbol). `#[inline(never)]` on the function should keep its symbol (not tested here).

Each call costs one trap into the kernel. In the lab, counting a 9 ms Go function at about 800 calls per second cost nothing measurable ([NOTES](NOTES.md), section "P3"); the cost for functions called far more often was not measured. The compare script shows CPU per call for counted functions. A name no running program has yet is logged once at start; counting starts when a program with it starts.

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

## Remove (without Compose)

```sh
docker rm -f prioby
```

The stock agent and Parca keep running. The profiles already written stay in Parca.

## What you get

See the support matrix in the [README](../README.md#support). The profile-type names start with `fireweave_` for historical reasons; they will not be renamed.
