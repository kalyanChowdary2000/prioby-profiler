# Install

`prioby` runs next to an unmodified Parca server and the stock `parca-agent`. The agent profiles CPU and uploads debuginfo; `prioby` adds the function behind database, network and disk waits. You need both.

## Before you start

- A Linux server with Docker, kernel 5.10 or newer. Check: `ls /sys/kernel/btf/vmlinux` must list a file. Tested by hand: kernel 7.0 on arm64; in CI the probes load on Ubuntu 22.04 and 24.04, x86_64 and arm64 ([where](support.md#where-it-is-tested)). Kubernetes: [kubernetes.md](kubernetes.md). No Docker: [systemd.md](systemd.md).
- Nodes whose PIDs are not the kernel's own (kind, k3d, minikube with the Docker driver, Docker in Docker): collector v1.0.0 fails to load its eBPF profiler there; v1.1.0 and later translate the PIDs (tested in kind, [kubernetes.md](kubernetes.md#kind)).
- The Compose file and its two config files in one folder on that server (the files of a release; or use a copy of this repository):

  ```sh
  mkdir prioby && cd prioby
  for f in compose.yml parca-agent.yaml parca.yaml; do curl -fsSLO https://github.com/kalyanChowdary2000/prioby-profiler/releases/download/v1.1.0/$f; done
  ```

  The images `ghcr.io/kalyanchowdary2000/prioby` and `ghcr.io/kalyanchowdary2000/prioby-ui` are pulled; nothing is built. To build from source instead, add `-f deploy/compose.build.yml` (and `PRIOBY_VERSION=$(git describe --tags --always --dirty)` in front, so the build reports its version; [CONTRIBUTING](../CONTRIBUTING.md)). A copy of the repository between releases names the next release's images: if the pull says `manifest unknown`, that release is not published yet; check out the last release tag, or build from source.

## Install: one command

The commands are written for a copy of this repository; in the folder with the three downloaded files, leave out `-f deploy/compose.yml`. Pick one:

**Try it on one machine.** This also starts a Parca server to store the data; open the Prioby page at http://localhost:7171 afterwards ([ui.md](ui.md)). Both listen on this machine only (`PARCA_BIND` below); from another computer use `ssh -L 7171:localhost:7171 <server>`.

```sh
docker compose -f deploy/compose.yml --profile parca up -d
```

**Send to your own Parca server** (tested: v0.30.1). Put it on a private network: its write endpoint has no login ([SECURITY.md](../SECURITY.md)).

```sh
PARCA=10.0.0.5:7070 NODE_NAME=$(hostname) docker compose -f deploy/compose.yml up -d
```

The first run pulls the images. This starts three containers on the server:

- **parca-agent**: the stock Parca agent (v0.52.1). It records what uses the CPU and uploads what Parca needs to name compiled code. Already set up with off-CPU recording at 0.1 and the labels the compare script needs (`container`, `container_id`, `version`; `deploy/parca-agent.yaml`). If this server already runs a `parca-agent`, start only the other two (`... up -d prioby ui`) and give your agent the labels of [existing-parca.md](existing-parca.md#1-agent-labels): one agent per host is enough.
- **prioby**: the collector. It records database, network and disk waits with the function that caused them.
- **ui**: the Prioby page, http://localhost:7171 (`UI_PORT`): each app's slow functions with time per call, compare two builds, SDK data, each host's status ([ui.md](ui.md)). It only reads from Parca.

Optional settings go in front of the command, like `PARCA` above:

| Setting | Default | What it does |
|---|---|---|
| `PARCA` | the Parca server of `--profile parca` | your Parca server, `host:port` |
| `PARCA_SCHEME`, `PARCA_INSECURE` | `http`, `true` | `https` and `false` for a Parca server (or proxy) with TLS: the collector and the page use `https://`, the agent TLS |
| `NODE_NAME` | `docker-host` | this server's name in Parca (`node` label); give each host its own (`$(hostname)`) |
| `OFF_CPU` | `0.1` | share of off-CPU events the agent records (below) |
| `CPU_HZ` | `19` | agent CPU samples per second (below) |
| `PRIOBY_CALLS` | none | native functions to count (`-calls`, below) |
| `PRIOBY_LOCK`, `PRIOBY_FILEIO`, `PRIOBY_RUNQ`, `PRIOBY_IN`, `PRIOBY_CHAN`, `PRIOBY_GC`, `PRIOBY_RUBY_CPU`, `PRIOBY_UNIX` | `false` | `true` turns on `-lock`, `-fileio`, `-runq`, `-in`, `-chan`, `-gc`, `-ruby-cpu`, `-unix` (below) |
| `PRIOBY_SLOW` | `1` | slowest calls kept per process and window (`-slow`, below) |
| `PARCA_PORT` | `7070` | web page port of the `--profile parca` server |
| `PARCA_MEMORY` | `536870912` (512 MiB) | memory the `--profile parca` server keeps profiles in; when full, it drops them all at once ([below](#parcas-memory-and-retention)) |
| `PARCA_BIND` | `127.0.0.1` | address that port listens on; `0.0.0.0` opens it to the network (it has no login) |
| `PRIOBY_TOKEN` | none | sent as `Authorization: Bearer <token>` with every write, for a proxy in front of Parca |
| `UI_PORT` | `7171` | port of the Prioby page (on `PARCA_BIND`) |
| `UI_USER`, `UI_PASSWORD` | none | a login for the Prioby page (basic auth); without it and `UI_TOKEN` the page is open ([ui.md](ui.md#login)) |
| `UI_USERS` | none | more logins for the Prioby page, one per person: `user:password` pairs, comma-separated |
| `UI_TOKEN` | none | a bearer token for the Prioby page, for scripts and Prometheus |

**Check it:** `docker compose -f deploy/compose.yml ps` shows `prioby` as `healthy` within a minute: it has written a test profile to Parca. `docker compose -f deploy/compose.yml run --rm prioby -check -server http://${PARCA:-parca:7070}` prints what this host supports (kernel, BTF, capabilities, the Parca server, container labels) with `ok`, `warn` or `FAIL` per line; it works before `up` too, and while `prioby` restarts. On the Prioby page, your apps' waits appear 10 s after they do network or disk work, next to the agent's CPU profiles.

**Remove:** `docker compose -f deploy/compose.yml --profile parca down`. Profiles already written stay in your own Parca server; the `--profile parca` server loses them.

Both the agent and prioby label profiles with `node`, `container` (the container name) and `version`, so one filter such as `{container="shop"}` selects an app's CPU and its waits. prioby reads names and labels from the Docker socket (mounted read-only; remove that line in `deploy/compose.yml` to leave them out, see [SECURITY.md](../SECURITY.md)). To label profiles with your app's build, set the `org.opencontainers.image.version` label on your app's container (in its image, or `docker run --label org.opencontainers.image.version=1.4.2`).

### Agent settings, measured

Off-CPU at 0.1 named the same functions as at 1 for about a quarter of the agent CPU (agent CPU median 2.2% of one core vs 8.2% at 1; Java and Rust, 6 of 6 functions named at both; [NOTES](project/NOTES.md), section "Sampling test"). Parca's own wait values are then about 10% of the real time. The lab's scoring runs use 1.

CPU sampling: 19 Hz, the agent's default, is what we tested most. 100 Hz gives about 5× the samples for about 28% more agent memory and the same median CPU ([NOTES](project/NOTES.md), section "P11"). 1000 Hz used 3.4× the memory; use it only for short investigations.

## Install without Compose

Without Docker at all: the static binary and a systemd unit ([systemd.md](systemd.md)).

Run the stock `parca-agent` as Parca documents it, with `--off-cpu-threshold=0.1` and the relabel rules of `deploy/parca-agent.yaml` (`--config-path`). Then:

```sh
docker network create prioby
docker run -d --name prioby --restart unless-stopped --network prioby \
  --pid host --cgroupns host \
  --cap-add BPF --cap-add PERFMON --cap-add SYS_PTRACE \
  --cap-add SYS_RESOURCE --cap-add SYSLOG --cap-add CHECKPOINT_RESTORE \
  -v /sys/kernel/debug:/sys/kernel/debug \
  -v /sys/fs/cgroup:/sys/fs/cgroup:ro \
  -v /var/run/docker.sock:/var/run/docker.sock:ro \
  -e NODE_NAME=$(hostname) \
  ghcr.io/kalyanchowdary2000/prioby:v1.1.0 -server http://<parca-host>:7070 -fsync -net -metrics :9464
```

The Prioby page, on the same network so it can read the collector's status:

```sh
docker run -d --name prioby-ui --restart unless-stopped --network prioby -p 127.0.0.1:7171:7171 \
  -e PARCA=http://<parca-host>:7070 -e PRIOBY_STATUS=prioby:9464 \
  ghcr.io/kalyanchowdary2000/prioby-ui:v1.1.0
```

If the Parca server runs in Docker on the same host, `docker network connect prioby <its container>` and use its container name in `-server` and `PARCA`. The image is signed; to verify it: `cosign verify ghcr.io/kalyanchowdary2000/prioby:v1.1.0 --certificate-identity-regexp '^https://github.com/kalyanChowdary2000/prioby-profiler/' --certificate-oidc-issuer https://token.actions.githubusercontent.com`.

Check: `docker logs prioby` shows any start-up check that is not `ok` (a `FAIL` line says what the host is missing), then `probe fsync_wait attached` and `probe net_wait attached`, then every 60 s a `frames (...)` line. A frame type whose frames are all unnamed (`total/unnamed` equal), other than `native`, means its runtime is not being walked. Health check (writes one tiny `prioby_ping` profile): `docker exec prioby /prioby -server http://<parca-host>:7070 -ping`.

## Flags

| Flag | Default | Meaning |
|---|---|---|
| `-server` | `http://parca:7070` | Parca server base URL |
| `-fsync` | off | fsync probe → `prioby_fsync` |
| `-net` | off | outgoing-TCP round probe → `prioby_net` |
| `-lock` | off | lock waits per stack → `prioby_lock`: futex waits (`lock="futex"`; Go's idle runtime threads left out) and, on kernel 6.6+, Go `sync.Mutex`/`RWMutex` waits (`lock="go-mutex"`) |
| `-chan` | off | Go channel waits (send, receive, `select`) per goroutine stack, kernel 6.6+ → `prioby_chan`; includes idle workers' waits |
| `-gc` | off | Go GC stop-the-world pauses per process, kernel 6.6+, Go 1.21+ → `prioby_gc` |
| `-fileio` | off | reads and writes of regular files per stack → `prioby_fileio` (label `op`) |
| `-runq` | off | CPU run-queue delay, from a wakeup or a preemption to running, per stack (the kernel's `schedstat` `run_delay`) → `prioby_runq` |
| `-in` | off | incoming HTTP/1.x requests per route, status class and listening port → `prioby_in` ([numbers](numbers.md#what-a-call-is)) |
| `-unix` | off | with `-net`: also times rounds to servers on a Unix socket path (Postgres, MySQL, Redis sockets) → `prioby_net` with `proto="unix"` ([support](support.md#what-you-get-per-language)) |
| `-ruby-cpu` | off | experimental: CPU of Ruby threads at 19 Hz, unwound with prioby's patched Ruby unwinder → `prioby_cpu` (the Bun SDK's types: the app page uses it instead of the agent's CPU). The stock agent names no Ruby frame ([support](support.md#not-covered)). It samples every process on the host like the agent's CPU profiling and keeps only stacks with a Ruby frame, so it costs about what the agent's CPU profiling costs; not yet measured in the lab |
| `-calls` | off | count calls of these native functions → `prioby_calls` (see below) |
| `-flush` | `10s` | how often profiles are written (1s to 10m) |
| `-slow` | `1` | slowest network calls kept per process and window, each its own `prioby_slow` series ([limits](#limits)); `0` turns them off |
| `-tls-cert`, `-tls-key` | none | a client certificate and its key (PEM) for a Parca server or proxy that wants mutual TLS |
| `-node` | env `NODE_NAME`, else the host name | `node` label on every profile |
| `-meta` | `auto` | where container names come from: `docker` (the Docker socket), `kubernetes` (the API, this node's pods), `off`; `auto` picks Kubernetes inside a pod, else Docker if its socket is mounted |
| `-metrics` | off | serve operator metrics on this address, e.g. `:9464`: `/metrics` (Prometheus format) and `/status` (JSON for the Prioby page: version, node, the start-up checks, write counters). The Compose file and the Kubernetes manifest turn it on; the port is not published outside the container network |
| `-check` | off | print what this host supports and exit: 0 ready, 1 something required is missing |
| `-ping` | off | write one `prioby_ping` profile and exit |
| `-version` | off | print the version and exit |

Environment: `PRIOBY_TOKEN` is sent as a bearer token with every write. `SSL_CERT_FILE` points at your own CA for an `https://` server (the image carries the public CAs).

At start prioby runs the same checks as `-check` and logs each line that is not `ok`. A probe that cannot load (an older kernel for `-lock` or `-runq`, tracefs not writable, a missing kernel function) is logged as `skipped`, shown as a warning on the **Hosts** page (`/status`), and the others keep running. Exit codes: 1 = this host cannot run it (a `FAIL` line says why), or the tracer stopped (so `restart: on-failure` and Kubernetes restart it); 2 = a bad flag, or none of `-fsync`, `-net`, `-lock`, `-chan`, `-gc`, `-fileio`, `-runq`, `-in`, `-ruby-cpu`, `-calls`. On SIGTERM (`docker stop`, a rolling update) it writes the current window and any unsent ones, for up to 5 s, then exits 0.

`-check` also asks Parca which `node` label the stock agent writes, and warns when it differs from the collector's: give both the same `NODE_NAME`, or one host shows as two half-empty nodes.

When Parca cannot be reached, prioby keeps up to 30 unsent windows (5 minutes at `-flush 10s`) and sends them, oldest first, once it can; older windows are dropped and counted. A window Parca or a proxy rejects with a 4xx other than 401, 403, 408 and 429 (bad request, too large) is dropped at once and counted, so it does not hold back the newer ones; a 401 or 403 (a token being fixed or rotated) is kept and sent again like an outage. In the lab, a 46 s outage lost nothing: 199 of 200 fsync calls made during it arrived (the first call of a new process can be missed).

Operator metrics (`-metrics`), and when to worry:

- `prioby_pending_windows`, `prioby_windows_dropped_total`, `prioby_write_errors_total`, `prioby_last_write_timestamp_seconds`: writes to Parca; the [alerts](#alerts) watch them. A dropped window is lost data (Parca unreachable for 30 windows, or a 4xx).
- `prioby_ring_lost_total`: events lost to a full ring buffer. It should stay 0; if it grows, open an issue.
- `prioby_traces_lost_total`, `prioby_waits_lost_total`: walked waits whose stack never arrived, and `fsync`/lock waits lost from a full table. Their time is kept (under `[not unwound]`). With the defaults they stay near 0; with `-lock` they grow fast (the profiler sends no stack for some processes' lock waits, see [numbers](numbers.md#exact-totals-sampled-stacks)); worry only if `[not unwound]` is a big share of an app you care about.
- `prioby_net_unjoined_total`, `prioby_in_unjoined_total`, `prioby_handoff_missed_total`: calls whose stack never met their duration; their time is kept, under `[not unwound]` or the hand-off thread. They grow on every busy host (the lab: about 45,000 unjoined rounds in 20 hours); worry only when `[not unwound]` is a big share of an app's waits.
- `prioby_go_calls_dropped_total`: Go calls of processes that exited before they could be read. Short-lived processes make it grow (the lab: about 12,000 in 20 hours).
- `prioby_traces_total`, `prioby_series_written_total`, `prioby_sampling_shift`, `prioby_lock_idle_dropped_total`, `prioby_lock_idle_dropped_seconds_total` (`-lock`: futex waits of Go's idle runtime threads left out), `prioby_build_info`: for information.

`-calls main.scoreOrders,score_orders` counts every call of the named functions, in every process on the host that runs a binary holding them. Name each function the way the Prioby page shows it: the exact symbol for C and Go (`main.scoreOrders`), the function's own name for Rust (`score_orders`; plain functions, not generic ones). It works only for compiled code (C, C++, Go, Rust) and needs:

- kernel 6.6 or newer (one `uprobe_multi` link per binary; no extra capability). On an older kernel prioby logs a warning and runs without call counting;
- a symbol table in the binary: Go built with `-ldflags=-s` and stripped binaries have none;
- a function that is not inlined everywhere: a Rust release build often inlines small functions (in the lab, `score_orders` has no symbol). `#[inline(never)]` on the function should keep its symbol (not tested here).

`-lock`, `-fileio` and `-runq` are off by default: each adds a fraction of a microsecond to every futex wait, every `read`/`write` (of any file descriptor) or every context switch; stacks are walked to a budget of about 2 per second per CPU each ([numbers](numbers.md#exact-totals-sampled-stacks), [overhead](numbers.md#overhead)). They use return probes with room for 4,096 threads inside a call at once, which need tracefs (the `-check` line); prioby removes the probes a killed earlier run left behind.

Each call costs one trap into the kernel. In the lab, counting a 9 ms Go function at about 800 calls per second cost nothing measurable ([NOTES](project/NOTES.md), section "P3"); the cost for functions called far more often was not measured. The compare script shows CPU per call for counted functions. A name no running program has yet is logged once at start; counting starts when a program with it starts.

## Limits

Sizes in this version; the in-flight tables grow to 256 entries per CPU on hosts with more than 64 CPUs, and the per-CPU sums shrink above 16 CPUs to stay near 4 MiB ([memory](numbers.md#memory-of-the-collector)). Past them data is lost, not memory: none of them grows without bound except the per-window sums.

| What | Size | When full |
|---|---|---|
| Open network rounds (one per client TCP connection that has sent, until it closes: idle pooled connections hold one too) | 65,536 | the least recently used round is forgotten and not reported |
| Threads inside an `fsync` at one time | 4,096 (the return probe's room; where tracefs cannot be written, the kernel's default of 2 per CPU, at least 10); start times: 16,384 | the kernel skips the return of the others; past 16,384 start times the oldest is forgotten, counted in `prioby_waits_lost_total` |
| Threads inside a futex wait, or a file read or write, at one time (`-lock`, `-fileio`) | 4,096 per kernel function | the kernel skips the return of the others: those calls are not reported |
| Server connections with a request open (`-in`) | 16,384 | the least recently used request is forgotten and not reported |
| Routes per process (`-in`) | 100 | later routes are counted as `route="other"` |
| Processes with waits counted without a stack (`-fsync`, `-lock`, `-fileio`, `-runq`) | 16,384 per flag up to 16 CPUs; 8,192 at 32; 4,096 from 64 | the least recently used process restarts from zero |
| Ring buffer for round durations | 4 MiB | durations are dropped, counted in `prioby_ring_lost_total` |
| Counted (process, function) pairs for `-calls` | 16,384 up to 32 CPUs; 8,192 at 64; 4,096 from 128 | the least recently used pair restarts from zero |
| A network round's two halves must meet within | 2 min | counted as unjoined: a duration alone is still counted, under `[not unwound]`; a stack alone is dropped (an idle pooled connection can lose its last round's stack) |
| Unsent windows while Parca is down | 30 (5 minutes at `-flush 10s`) | the oldest window is dropped, counted in `prioby_windows_dropped_total` |
| Series per window | not capped | one series per (process, port) with activity; a host with very many short-lived processes makes large uploads. Not measured at scale |
| Slow-call series (`prioby_slow`) | `-slow` (default 1) per process with network calls, per window | each kept call is a new Parca series (labels `start`, `duration`): at the default, 360 series per hour per busy process, which Parca indexes for as long as it keeps data. `-slow 0` turns them off; v1.0.0 kept 5 |

## Protect Parca

Parca v0.30.1 has no login: anyone who reaches its port can read every profile and write new ones. Pick one:

- **This machine only.** The `--profile parca` server listens on `127.0.0.1` (`PARCA_BIND`); the agent, the collector and the page reach it over the Compose network. From another computer: `ssh -L 7070:localhost:7070 <server>`.
- **A private network.** Allow its port (7070, HTTP and gRPC on one port) only from the hosts that run the agent and the collector, and from the Prioby page, with your firewall or security groups. On Kubernetes, a NetworkPolicy ([kubernetes.md](kubernetes.md#protect-parca)).
- **A reverse proxy that checks a token, with TLS**, in front of Parca. `deploy/compose.parca-secure.yml` does this with Caddy on the host that runs the `--profile parca` server, and keeps Parca's data on a volume. In the folder with the downloaded files, fetch its two files and leave out `deploy/`:

  ```sh
  for f in compose.parca-secure.yml parca-proxy.Caddyfile; do curl -fsSLO https://github.com/kalyanChowdary2000/prioby-profiler/releases/download/v1.1.0/$f; done

  PARCA_TOKEN=<a long random token> PROXY_NAME=<this host's DNS name or IP> \
    docker compose -f deploy/compose.yml -f deploy/compose.parca-secure.yml --profile parca up -d
  ```

  Parca's own port is then not published; this host's agent, collector and page reach it on the Compose network. Other hosts send to `https://PROXY_NAME:7443` with the token:

  ```sh
  PARCA_SCHEME=https PARCA=<PROXY_NAME>:7443 PARCA_INSECURE=false PRIOBY_TOKEN=<the token> docker compose -f deploy/compose.yml up -d
  ```

  `PRIOBY_TOKEN` goes to the collector, the page and the agent (as `PARCA_BEARER_TOKEN`); `compare.mjs` reads it too. The agent's gRPC passes through the same port. TLS: by default Caddy's own CA (`PROXY_TLS=internal`), which senders do not trust yet: copy its root (`docker compose ... cp proxy:/data/caddy/pki/authorities/local/root.crt .`) and give it to the collector and page with `SSL_CERT_FILE`, and set `PARCA_SKIP_VERIFY=true` for the agent. For several hosts, use a certificate they trust: mount it and set `PROXY_TLS="/certs/cert.pem /certs/key.pem"`.

  Tested 2026-12-19 (Parca v0.30.1, Caddy 2.10.2, the collector over HTTPS with Caddy's root): without the token or with a wrong one, 401 for HTTP and gRPC; with it, the collector's write (`-ping`) and a read of the profile types succeeded and gRPC reached Parca's services; the profile types were still there after Parca restarted. Not tested: an agent sending through the proxy, and a certificate from a public CA.

The Prioby page has its own login (`UI_USER`, `UI_TOKEN`); with it, the page can be reached while Parca stays private.

## Parca's memory and retention

Parca v0.30.1 has no retention by age. Without persistence it keeps profiles in one block in memory, `--storage-active-memory` bytes (default 512 MiB; `PARCA_MEMORY` in the Compose file). When the block is full, Parca drops all of it at once; a restart loses it too. So how far back you can look swings between a few minutes (right after a drop) and the block size divided by the rate profiles arrive (just before one).

- Measured in the lab (one host, about 37 busy containers, 512 MiB): the block filled every 1 to 2.7 hours, and right after each drop only the last few minutes could be read. A compare against a build from before a drop finds no data (`no CPU profiles`). A bigger `PARCA_MEMORY` only spaces the drops further apart.
- To keep history, turn on persistence: `deploy/compose.parca-secure.yml` does (`--enable-persistence` and the WAL, on a Docker volume), so full blocks stay readable, also across restarts. It has no clean-up by age: the volume grows until you remove old data. Use it for anything longer than a trial.
- RAM: Parca used about 1.4 to 1.7 GiB at rest, but its heap reached about 8 GB while the page queried it (4.6 GiB in `docker stats` during 8 minutes of page loads). Give it several GiB; a memory limit near 2 GiB gets it killed, and without persistence that loses every profile.
- Disk: the `--profile parca` server also keeps the debug info the agent uploads, in its container (`/data`): about 1.1 GB a day on the lab host, where builds change often. `docker compose --profile parca up -d --force-recreate parca` clears it (and the profiles); the agent uploads what it needs again.

## Alerts

`deploy/prometheus/prioby-alerts.yaml` has four Prometheus rules on the collector's `/metrics` (port 9464 with `-metrics`): a collector that does not answer (`up == 0`), windows waiting because Parca cannot be reached (`prioby_pending_windows`), windows dropped after 30 (`prioby_windows_dropped_total`), and an hour without a write (`prioby_last_write_timestamp_seconds`, normal on an idle host: severity `info`). Scrape each collector as job `prioby`, and load the file under `rule_files`. `deploy/prometheus/prioby-alerts.test.yaml` tests each rule (`promtool test rules`). Compose does not publish port 9464: run Prometheus on the Compose network, or publish it on a private address. On Kubernetes, scrape the pods of `prioby-status` (port `metrics`).

The SDKs have no metrics endpoint: a failed upload is dropped and logged on the app's stderr once a minute ([spec](sdk/spec.md#3-wire-format)). Watch an SDK's data on the page (its sender's last data) or alert on the app's own log.

## Upload volume per host

Each host sends two streams to Parca:

- **The collector:** one series per process, port and kind with activity, every `-flush` (10 s). Its counter `prioby_series_written_total` (in `-metrics` and `/status`) gives the rate. Measured in the lab over 20 hours (one host, about 37 containers, `-fsync -net -in -gc`): about 125 series per window, about 1.2 KB each, so about 15 KB/s or 1.25 GB a day; about 45 KB/s while many containers started. Host daemons (dockerd, containerd-shim, Docker Desktop's init) and short-lived processes (each has its own `pid` label) add series; `-in` and `-gc` made about a quarter of them.
- **The stock agent** (CPU and off-CPU at 0.1, 19 Hz, and the debug info of new binaries): on the same host, about 45 KB/s, 3.9 GB a day. The agent, not Prioby, is most of a host's upload.

Budget per host: `rate(prioby_series_written_total[5m])` × 1.2 KB for the collector, plus the agent's own. The collector's part grows with the number of busy processes and ports, not with the number of calls: a window sums every call of one stack into one sample.

## Go's own profiles (pprof)

Go apps can serve their own memory, block, mutex and goroutine profiles with `net/http/pprof`, and Parca scrapes them: no SDK. `deploy/parca.yaml` has a commented `scrape_configs` example; uncomment it, list your apps, and restart Parca. Profiles arrive as `memory` (heap and allocs: `inuse_space`, `alloc_space`, ...), `block`, `mutex` and `goroutine`, labeled `job`, `instance` and any labels you add (add `container` to filter them with the app's CPU and waits). With the `container` label, the Prioby page also shows the app's live heap (the latest `inuse_space`) as **Go heap** in the Apps list's Memory column and on the app page ([ui.md](ui.md#apps)).

In the app, serve pprof on a port of its own, and turn on block and mutex profiles (they are off by default):

```go
import (
	"net/http"
	_ "net/http/pprof" // adds /debug/pprof/ to http.DefaultServeMux
	"runtime"
	"time"
)

func init() {
	runtime.SetBlockProfileRate(int(time.Millisecond)) // about one sample per ms spent blocked
	runtime.SetMutexProfileFraction(10)                // one in 10 contended mutex events
	go http.ListenAndServe(":6060", nil)               // keep the app's own routes on another mux and port
}
```

A lower block rate or mutex fraction records more and costs more; 1 ms and 10 are a cautious start. `deploy/demo-lab/store/main.go` does this (`servePprof`). The demo lab has no Parca of its own: with Prioby's Compose file running, `docker network connect prioby_default demo-store`, then the example job (target `demo-store:6060`) scrapes it. Checked: Parca v0.30.1 scraped all four profile types from the store, labeled `container="demo-store"`.

## Compare two builds (optional)

`tools/compare/compare.mjs` compares one app's two builds per function (CPU, waits, time per call), and can fail a CI/CD step when a function got slower. It needs Node 20.3 or newer and nothing else. Label your builds with `org.opencontainers.image.version`, then:

```sh
node tools/compare/compare.mjs --container shop --a version=1.4.1 --b version=1.4.2 --since 6h --match 'shop'
```

Guide: [compare.md](compare.md).

## Remove (without Compose)

```sh
docker rm -f prioby prioby-ui && docker network rm prioby
```

The stock agent and Parca keep running. The profiles already written stay in Parca.

## What you get

See the support matrix in the [README](../README.md#support). Every profile type starts with `prioby_` (collectors before 0.1.0 wrote `fireweave_net`, `fireweave_fsync` and `fireweave_ping`; see [upgrade.md](upgrade.md)).
