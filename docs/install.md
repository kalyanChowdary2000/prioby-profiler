# Install

One collector per host does the whole job: it samples the CPU of every process, times database, network and disk waits, and names the function behind each. It writes to a Parca server, and the Prioby page reads from there.

This page is for Docker. Other ways in: [Kubernetes](kubernetes.md), [no Docker (systemd)](systemd.md), [a Parca you already run](existing-parca.md). Prioby runs here already: [upgrade](upgrade.md).

## Before you start

- **Linux with kernel 5.10 or newer and BTF:** `ls /sys/kernel/btf/vmlinux` must list a file. x86_64 or arm64 ([where it is tested](support.md#where-it-is-tested)). A Mac with Docker Desktop works for trying it out: the collector sees the containers in its Linux VM.
- **On Debian, and on Ubuntu with a kernel from before February 2026: one setting,** once per host. If you are not sure how old the kernel is, leave the setting out: where it is needed, Prioby does not start, and its log gives you this command.

  ```sh
  echo kernel.perf_event_paranoid=2 | sudo tee /etc/sysctl.d/99-prioby.conf
  sudo sysctl -p /etc/sysctl.d/99-prioby.conf
  ```

  Without it these kernels let only a program with every right (`CAP_SYS_ADMIN`) sample the CPU and attach probes, and Prioby does not ask for that. 2 is the value that Linux has when nobody changes it: users without rights can then measure their own programs, and nothing else. When you remove Prioby, delete the file; the old value is back after the next start of the host.
- **Docker Engine 25 or newer, with Compose.**

## Install: one file

```sh
mkdir prioby && cd prioby
curl -fsSLO https://github.com/kalyanChowdary2000/prioby-profiler/releases/download/v1.4.1/compose.yml
echo COMPOSE_PROFILES=parca > .env
docker compose up -d
```

This starts a Parca server on this machine too. Open **http://localhost:7171** ([what the page shows](ui.md)). The page and the Parca server listen on this machine only; from your own computer, open a tunnel: `ssh -L 7171:localhost:7171 <server>`.

**Send to a Parca server on another machine** (tested: v0.30.1): the same file, another line in `.env`.

```sh
mkdir prioby && cd prioby
curl -fsSLO https://github.com/kalyanChowdary2000/prioby-profiler/releases/download/v1.4.1/compose.yml
echo PARCA=10.0.0.5:7070 > .env
docker compose up -d
```

If that Parca was started by the first block, open it to the other hosts first: `PARCA_BIND=<its private address>` in the `.env` there, then `docker compose up -d`. Compose starts Parca anew for that, and the profiles it held in memory are gone: with several servers in mind, set it before the first start. Parca has no login, so read [Protect Parca](#protect-parca) before you do.

What runs then:

- **prioby**: the collector. Not privileged: [what it may do, and why](../SECURITY.md).
- **ui**: the Prioby page. It only reads: from Parca, and the status of the collector.
- **parca**: the Parca server, only with `COMPOSE_PROFILES=parca`. It keeps profiles in memory: [how long](#parcas-memory-and-retention).

The images are pulled from ghcr.io; nothing is built. They are [signed](#check-a-signature).

### Check it

`docker compose ps` shows `prioby` as `healthy` within a minute: it has written a test profile to Parca. If not, ask what is missing (with your Parca server's address, when it is not on this machine):

```sh
docker compose run --rm prioby -check -server http://parca:7070
```

It prints one line for each thing Prioby needs or measures: `ok`; `warn`, what you will miss here, why, and the setting that fixes it; `FAIL`, the collector cannot run; `info`, a fact, or what a flag you do not use would need. It works while `prioby` restarts too, and says when the running collector last wrote to Parca. Add your flags (`-lock -runq` …) to check for them as well. It works before `docker compose up -d` too; the line about a Parca server that is not started yet is then a `FAIL`.

The collector writes every 10 seconds: an app's CPU shows on the page at once, its waits as soon as it does network or disk work.

### Settings

Settings are `NAME=value` lines in the file `.env` beside `compose.yml`. Compose reads it at every command, so an upgrade or a restart keeps them; a variable given in front of one command is gone at the next. `docker compose up -d` applies a change. A value with a `$`, a `#` or a space goes in single quotes (`UI_PASSWORD='a$b#c'`): Compose replaces or cuts it otherwise. If the file holds a token or a password: `chmod 600 .env`.

| Setting | Default | What it does |
|---|---|---|
| `COMPOSE_PROFILES` | none | `parca` starts a Parca server here too |
| `PARCA` | `parca:7070`, the one started here | your Parca server, `host:port` |
| `PARCA_SCHEME` | `http` | `https` for a Parca server (or proxy) with TLS |
| `PARCA_CA` | none | file with the CA certificate of that server, when it is not a public one. A relative path starts with `./` |
| `PRIOBY_TOKEN` | none | sent as `Authorization: Bearer <token>` with every write and read, for a proxy in front of Parca |
| `NODE_NAME` | the host's name | the `node` label of this host |
| `CPU_HZ` | `auto` | CPU samples per second on each CPU; `0`: none. `auto` is 19, or none while a stock Parca agent runs on the host |
| `PRIOBY_LOCK`, `PRIOBY_FILEIO`, `PRIOBY_RUNQ`, `PRIOBY_CHAN`, `PRIOBY_GC`, `PRIOBY_IN`, `PRIOBY_UNIX`, `PRIOBY_OFF_CPU` | `false` | `true` turns on `-lock`, `-fileio`, `-runq`, `-chan`, `-gc`, `-in`, `-unix`, `-off-cpu` ([flags](#flags)); they cost more |
| `PRIOBY_CALLS` | none | native functions to count, comma-separated ([`-calls`](#count-calls-of-a-function)) |
| `PRIOBY_SLOW` | `1` | slowest network calls kept per program in a container and window (`-slow`) |
| `UI_BIND`, `UI_PORT` | `127.0.0.1`, `7171` | host address and port of the page |
| `UI_USER`, `UI_PASSWORD` | none | a login for the page; without it and `UI_TOKEN` the page is open ([login](ui.md#login)) |
| `UI_USERS` | none | more logins, one per person: `user:password` pairs, comma-separated |
| `UI_TOKEN` | none | a bearer token for the page's API and `/metrics`, for scripts and Prometheus |
| `SOURCE_URL`, `SOURCE_STRIP`, `TRACE_URL` | none | links from the page to your source code and to your tracing tool ([what to write](ui.md#settings)) |
| `PARCA_BIND`, `PARCA_PORT` | `127.0.0.1`, `7070` | host address and port of the Parca server started here |
| `PARCA_MEMORY` | `536870912` (512 MiB) | bytes that server keeps profiles in ([below](#parcas-memory-and-retention)) |

### How apps are named

The label `container` is the app's name on the page and in every filter, such as `{container="shop"}`:

- **In a container:** the container's name, read from the Docker socket. Without access to the socket, and for a container that Docker does not list (containerd or k3s beside Docker), it is the first 12 digits of the container's ID. To do without the socket, remove its line from `compose.yml` ([why you might](../SECURITY.md)).
- **Outside containers:** the systemd service, such as `shop.service`, or `user-1000.slice` for what user 1000 started by hand.

To compare builds, give a container its version: the label `org.opencontainers.image.version`, in the image or with `docker run --label org.opencontainers.image.version=1.4.2`. It arrives as the label `version`.

### Remove it

`docker compose down` in the same folder. Profiles already written stay in your own Parca server; the one started here loses them.

### From a copy of the repository

Add `-f deploy/compose.yml` to every `docker compose` command; the settings file is then `deploy/.env`. To build from source, add `-f deploy/compose.build.yml` too, with `up -d --build` ([CONTRIBUTING](../CONTRIBUTING.md)). Between releases, `main` names images that are not published yet: if the pull says `manifest unknown`, check out the last release tag, or build.

## Install without Compose

The same two containers with `docker run`, sending to a Parca server you run:

```sh
docker network create prioby
docker run -d --name prioby --restart unless-stopped --stop-timeout 15 --network prioby \
  --pid host --cgroupns host --uts host --read-only \
  --security-opt apparmor=unconfined --security-opt no-new-privileges --cap-drop ALL \
  --cap-add BPF --cap-add PERFMON --cap-add SYS_PTRACE --cap-add SYS_RESOURCE \
  --cap-add SYSLOG --cap-add CHECKPOINT_RESTORE --cap-add DAC_READ_SEARCH \
  -v /sys/kernel/debug:/sys/kernel/debug \
  -v /sys/fs/cgroup:/sys/fs/cgroup:ro \
  -v /var/run/docker.sock:/var/run/docker.sock:ro \
  ghcr.io/kalyanchowdary2000/prioby:v1.4.1 -server http://<parca-host>:7070 -fsync -net -metrics :9464
docker run -d --name prioby-ui --restart unless-stopped --network prioby -p 127.0.0.1:7171:7171 \
  --read-only --security-opt no-new-privileges --cap-drop ALL \
  -e PARCA=http://<parca-host>:7070 -e PRIOBY_STATUS=prioby:9464 \
  ghcr.io/kalyanchowdary2000/prioby-ui:v1.4.1
```

If the Parca server runs in Docker on the same host, `docker network connect prioby <its container>` and use its container name for `<parca-host>`.

Check: `docker logs prioby` shows each start-up check that is not `ok`, then `probe fsync_wait attached`, `probe net_wait attached` and `CPU samples: 19 a second on each CPU`, and every 10 s `flushed N series`. `docker exec prioby /prioby -server http://<parca-host>:7070 -ping` writes one tiny test profile.

Remove: `docker rm -f prioby prioby-ui && docker network rm prioby`; if you connected a Parca container, first `docker network disconnect prioby <its container>`.

## Check a signature

This repository's release workflow signs both images, without a key that could be stolen: the signature names the workflow file and the tag it ran for. With [cosign](https://docs.sigstore.dev/cosign/system_config/installation/) 3:

```sh
cosign verify ghcr.io/kalyanchowdary2000/prioby:v1.4.1 \
  --certificate-identity https://github.com/kalyanChowdary2000/prioby-profiler/.github/workflows/release.yml@refs/tags/v1.4.1 \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
```

It says that the certificate was verified, and exits with 0. An image that anything else signed, such as another workflow or a branch of this repository, fails with `no matching CertificateIdentity`. The same for `prioby-ui`.

In releases after v1.3.0 the checksums of the other files (binaries, `compose.yml`, manifests, chart) are signed too. Check their list (`Verified OK`), then the files you downloaded against it:

```sh
for f in SHA256SUMS SHA256SUMS.sigstore.json; do curl -fsSLO https://github.com/kalyanChowdary2000/prioby-profiler/releases/download/v1.4.1/$f; done
cosign verify-blob SHA256SUMS --bundle SHA256SUMS.sigstore.json \
  --certificate-identity https://github.com/kalyanChowdary2000/prioby-profiler/.github/workflows/release.yml@refs/tags/v1.4.1 \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
sha256sum --ignore-missing -c SHA256SUMS
```

## Flags

Every install passes `-fsync -net` and `-metrics`. You turn the others on in `.env` (Compose), `args` ([Kubernetes](kubernetes.md#helm)) or `PRIOBY_FLAGS` ([systemd](systemd.md#settings)).

| Flag | Default | Meaning |
|---|---|---|
| `-server` | `http://parca:7070` | Parca server base URL |
| `-cpu` | `auto` | CPU samples per second on each CPU, of every process, 0 to 1000 → `parca_agent` (the type a Parca agent writes). `0` is off. `auto` is 19, or none while a stock `parca-agent` runs on the host, so that nothing is counted twice |
| `-fsync` | off | disk flushes (`fsync`, `fdatasync`) → `prioby_fsync` |
| `-net` | off | outgoing network calls, TCP connects and DNS → `prioby_net`; the slowest → `prioby_slow` ([what a call is](numbers.md#what-a-call-is)) |
| `-lock` | off | lock waits per stack → `prioby_lock`: futex waits (`lock="futex"`; Go's idle runtime threads left out) and, on kernel 6.6+, Go `sync.Mutex`/`RWMutex` waits (`lock="go-mutex"`) |
| `-chan` | off | Go channel waits (send, receive, `select`) per goroutine stack, kernel 6.6+ → `prioby_chan`; includes idle workers' waits |
| `-gc` | off | Go GC stop-the-world pauses per process, kernel 6.6+, Go 1.21+ → `prioby_gc` |
| `-fileio` | off | reads and writes of regular files per stack → `prioby_fileio` (label `op`) |
| `-runq` | off | CPU run-queue delay, from a wakeup or a preemption to running, per stack (the kernel's `schedstat` `run_delay`) → `prioby_runq` |
| `-off-cpu` | off | every wait that takes a thread off its CPU, whatever for, per stack → `prioby_offcpu`; idle threads show their whole idle time |
| `-in` | off | incoming HTTP/1.x requests per route, status class and listening port → `prioby_in` ([numbers](numbers.md#what-a-call-is)) |
| `-unix` | off | with `-net`: also times calls to servers on a Unix socket path (Postgres, MySQL, Redis sockets) → `prioby_net` with `proto="unix"` ([support](support.md#what-you-get-per-language)) |
| `-ruby-cpu` | off | only beside a stock `parca-agent`, which names no function of Ruby or Bun: also samples the CPU of Ruby and Bun apps → `prioby_cpu`. Without that agent, `-cpu` has them |
| `-calls` | off | count calls of these native functions → `prioby_calls` ([below](#count-calls-of-a-function)) |
| `-flush` | `10s` | how often profiles are written (1s to 10m) |
| `-slow` | `1` | slowest network calls kept per program in a container and window, each its own `prioby_slow` series ([limits](#limits)); `0` turns them off |
| `-tls-cert`, `-tls-key` | none | a client certificate and its key (PEM) for a Parca server or proxy that wants mutual TLS |
| `-node` | env `NODE_NAME`, else the host name | `node` label on every profile |
| `-meta` | `auto` | where container names come from: `docker` (the Docker socket), `kubernetes` (the API, this node's pods), `off`; `auto` picks Kubernetes inside a pod, else Docker if its socket is mounted |
| `-metrics` | off | serve operator metrics on this address, e.g. `:9464`: `/metrics` (Prometheus format) and `/status` (JSON for the Prioby page). The port is not published outside the container network |
| `-check` | off | print what this host supports with the flags given with it and `-fsync -net`, what is missing and how to get it, and exit: 0 ready, 1 something required is missing |
| `-ping` | off | write one `prioby_ping` profile and exit |
| `-version` | off | print the version and exit |

Environment: `PRIOBY_TOKEN` is sent as a bearer token with every write. `SSL_CERT_FILE` points at your own CA for an `https://` server (the image carries the public CAs; in Compose, `PARCA_CA` sets it).

`-lock`, `-fileio` and `-runq` are off by default: each adds a fraction of a microsecond to every futex wait, every `read`/`write` (of any file descriptor) or every context switch ([overhead](numbers.md#overhead)). `-lock` and `-fileio` use return probes with room for 4,096 threads inside a call at once, which need write access to tracefs. An AppArmor profile such as Docker's default forbids it; that is one reason why the installs run the collector without one, and `-check` says when it is missing.

### Start, stop and exit codes

At start the collector runs the same checks as `-check` for its flags and logs each line that is not `ok`. What this host cannot measure (an older kernel for `-lock` or `-runq`, tracefs not writable, a missing kernel function) is one `warn` line, or `skipped` when it fails later, with the reason and what to do; everything else keeps running. `/status` and the page's **Health** view show the same, and what stops working later: writes that fail, containers whose name cannot be read, more than 1% of the waits lost in the last minute, a `-calls` name that no running program has. `/status` also lists, under `untimed`, the connections that Prioby cannot time from outside (HTTP/2, message queues), with the program, the port and the reason.

Exit codes: 1 = this host cannot run it (a `FAIL` line says why), or the tracer stopped (the restart policy starts it again; the current window is written first); 2 = a bad flag, or nothing to do. On SIGTERM (`docker stop`, a rolling update) it writes the current window and any unsent ones, then exits 0. That takes about a second, and about 10 when Parca is slow or does not answer. The Compose file and the command above give it 15 seconds: without that, Docker Desktop can kill a container after 3.

### When Parca does not answer

A window counts as written only when Parca itself answers with success. Until then the collector keeps it, up to 30 windows (5 minutes at `-flush 10s`), and sends them, oldest first, once it can; older windows are dropped and counted. So nothing is lost while Parca restarts or is overloaded, while a proxy answers for it (a login page, a redirect, 401, 404, 5xx), or while a token or a certificate is wrong. Only a window that Parca refuses for its content (400, 413 and 422) is dropped at once and counted, so it does not hold back the newer ones.

The kept windows are in memory: a restart of the collector loses them, and changing `PRIOBY_TOKEN` needs one; `-tls-cert` and `-tls-key` are read again at each new connection. The log has one line when the trouble begins, one every 5 minutes, and one when it is over.

A window of a busy host goes in several writes of less than 1 MiB each (compressed), so a proxy with a common limit on the size of a request does not refuse it. If Parca has stored a write but its answer does not arrive, because the connection broke or the answer took longer than a minute, that write is sent, and stored, twice.

### Count calls of a function

`-calls main.scoreOrders,score_orders` (in `.env`: `PRIOBY_CALLS=main.scoreOrders,score_orders`) counts every call of the named functions, in every process on the host that runs a binary holding them. Name each function the way the Prioby page shows it: the exact symbol for C and Go (`main.scoreOrders`), the function's own name for Rust (`score_orders`; plain functions, not generic ones). It works only for compiled code (C, C++, Go, Rust) and needs:

- kernel 6.6 or newer (one `uprobe_multi` link per binary; no extra capability). On an older kernel prioby says so and runs without call counting;
- a symbol table in the binary: Go built with `-ldflags=-s` and stripped binaries have none;
- a function that is not inlined everywhere: a Rust release build often inlines small functions. `#[inline(never)]` on the function should keep its symbol (not tested here).

Each call costs one trap into the kernel, so do not count a function that runs millions of times a second. The compare script shows CPU per call for counted functions. A name that no running program has yet is logged once at start and shown as a warning on the Health page until one has it; counting starts then. A program file that Prioby has not seen in the last 10 minutes counts from about 3 seconds after its start. So does, at every start, one that does not belong to root and is not part of a container's image (a worker that such a program forks: within 10 seconds). Any other one counts from its first call.

### Metrics of the collector

What `/metrics` (`-metrics`) has, and when to worry:

- `prioby_pending_windows`, `prioby_windows_dropped_total`, `prioby_write_errors_total`, `prioby_last_write_timestamp_seconds`: writes to Parca; the [alerts](#alerts) watch them. A dropped window is lost data (no write for 30 windows, or Parca refused its content).
- `prioby_ring_lost_total`, `prioby_waits_lost_total`, `prioby_probe_skipped_total`: events that are not in the numbers: a full ring buffer, more threads in one `fsync`, lock or file call at once than the probe has room for, runs of a probe that the kernel skipped ([numbers](numbers.md#what-can-be-missing)). The first two should stay near 0. `/status` says it in a sentence when over 1% of a minute's waits are missing.
- `prioby_traces_lost_total`: walked waits whose stack never arrived. Their time is kept, under `[not unwound]`. With the defaults it stays near 0; with `-lock` it grows in the first 30 s after a start, while the profiler reads every program on the host; worry only if `[not unwound]` is a big share of an app you care about.
- `prioby_net_unjoined_total`, `prioby_in_unjoined_total`, `prioby_handoff_missed_total`: calls whose stack never met their duration; their time is kept, under `[not unwound]` or the hand-off thread. They grow on every busy host (the lab: about 45,000 unjoined rounds in 20 hours); worry only when `[not unwound]` is a big share of an app's waits.
- `prioby_go_calls_dropped_total`: Go calls of processes that exited before they could be read. Short-lived processes make it grow (the lab: about 12,000 in 20 hours).
- `prioby_traces_total`, `prioby_series_written_total`, `prioby_sampling_shift`, `prioby_lock_idle_dropped_total`, `prioby_lock_idle_dropped_seconds_total` (`-lock`: futex waits of Go's idle runtime threads left out), `prioby_build_info`: for information.

## Limits

Sizes in this version; the in-flight tables hold at least 256 entries per CPU, and the per-CPU sums of `-calls` shrink above 32 CPUs to stay near 4 MiB ([memory](numbers.md#memory-of-the-collector)). Past them data is lost, not memory: none of them grows without bound except the per-window sums.

| What | Size | When full |
|---|---|---|
| Open network rounds (one per client TCP connection that has sent, until it closes: idle pooled connections hold one too) | 65,536; below 8 CPUs 8,192 per CPU | the least recently used round is forgotten and not reported |
| Threads inside an `fsync` at one time | 4,096 (the return probe's room; where tracefs cannot be written, the kernel's default of 2 per CPU, at least 10); start times: 8,192 | the others are not timed, but counted in `prioby_waits_lost_total`; past 8,192 start times the oldest is forgotten and counted there too |
| Threads inside a futex wait, or a file read or write, at one time (`-lock`, `-fileio`) | 4,096 per kernel function | the others are not timed, but counted in `prioby_waits_lost_total` |
| Server connections with a request open (`-in`) | 16,384 | the least recently used request is forgotten and not reported |
| Routes per process (`-in`) | 100 | later routes are counted as `route="other"` |
| Sums of the waits counted without a stack (`-fsync`, `-lock`, `-fileio`, `-runq`): one per process and length of wait, 5 to 10 for a busy process | 16,384 per flag, enough for about 2,000 processes; 32,768 at 128 CPUs (64 MiB per flag); 16,384 from 256 | the least recently used sum restarts from zero |
| Ring buffer for round durations | 4 MiB; 2 MiB up to 6 CPUs | durations are dropped, counted in `prioby_ring_lost_total` |
| Counted (process, function) pairs for `-calls` | 16,384 up to 32 CPUs; 8,192 at 64; 4,096 from 128 | the least recently used pair restarts from zero |
| How long a network call that has ended waits for its stack | 5 s | it is counted under `[not unwound]`, and in `prioby_net_unjoined_total` |
| Unsent windows while Parca is down | 30 (5 minutes at `-flush 10s`); a longer `-flush` keeps more time | the oldest window is dropped, counted in `prioby_windows_dropped_total` |
| Series per window | not capped | one series per program in a container and port with activity, in writes of under 1 MiB each |
| Slow-call series (`prioby_slow`) | `-slow` (default 1) per program with network calls in a container, per window | each kept call is a new Parca series (labels `start`, `duration`): at the default, 360 series per hour per busy program, which Parca indexes for as long as it keeps data. `-slow 0` turns them off |

## Protect Parca

Parca v0.30.1 has no login: anyone who reaches its port can read every profile and write new ones. Pick one:

- **This machine only.** The default: the Parca server started here listens on `127.0.0.1`; the collector and the page reach it over the Compose network. From another computer: `ssh -L 7070:localhost:7070 <server>`.
- **A private network.** `PARCA_BIND=<this host's private address>` in `.env`, and only the hosts that run a collector or the page may reach port 7070 (HTTP and gRPC on one port). Use your network's firewall or security groups: ports that Docker publishes pass by `ufw`, so a rule there does not close them. On Kubernetes, a NetworkPolicy ([kubernetes.md](kubernetes.md#protect-parca)).
- **TLS and a token.** `compose.parca-secure.yml` puts a proxy (Caddy) in front of the Parca server started here, and keeps Parca's data on a volume ([what that costs](#parcas-memory-and-retention)).

### TLS and a token

On the server that holds Parca, in the folder with `compose.yml` and `COMPOSE_PROFILES=parca` in its `.env`:

```sh
for f in compose.parca-secure.yml parca-proxy.Caddyfile; do curl -fsSLO https://github.com/kalyanChowdary2000/prioby-profiler/releases/download/v1.4.1/$f; done
cat >> .env <<END
COMPOSE_FILE=compose.yml:compose.parca-secure.yml
PARCA_TOKEN=$(openssl rand -hex 32)
PROXY_NAME=<DNS name or IP address of this host>
END
chmod 600 .env
docker compose up -d
```

Parca starts anew for this, without the profiles that it kept in memory. Its own port is then no longer published; the collector and the page of this host reach it on the Compose network, without the token. Everything else goes through `https://<PROXY_NAME>:7443` with the token. By default the proxy makes its own certificate, signed by its own CA. Copy that CA's certificate, and give it to the other hosts:

```sh
docker compose cp proxy:/data/caddy/pki/authorities/local/root.crt . && chmod 644 root.crt
```

On every other host, put `root.crt` beside `compose.yml` and this into `.env`, then `docker compose up -d`:

```sh
PARCA_SCHEME=https
PARCA=<PROXY_NAME>:7443
PARCA_CA=./root.crt
PRIOBY_TOKEN=<the PARCA_TOKEN of the first host>
```

The collector and the page both use them. `compare.mjs` takes the same from its environment: `NODE_EXTRA_CA_CERTS=./root.crt PRIOBY_TOKEN=<the token> node compare.mjs --parca https://<PROXY_NAME>:7443 …`; so do the [SDKs](sdk/README.md) (`PRIOBY_SERVER`, `PRIOBY_TOKEN`; the CA as the language's page says).

With a certificate of your own, `PARCA_CA` is not needed if a public CA signed it; with your company's CA, set it to the certificate of that CA. Mount the files at `/certs` in the service `proxy` (in a `compose.override.yml` that you add to `COMPOSE_FILE`) and set `PROXY_TLS=/certs/cert.pem /certs/key.pem`. Other settings: `PROXY_PORT` (7443) and `PROXY_BIND` (0.0.0.0).

Tested with Parca v0.30.1 and Caddy 2.10.2: without the token, 401; with it, writes and reads work, also with an IP address as `PROXY_NAME`; profiles are still there after Parca restarts. Not tested: a certificate from a public CA.

The Prioby page has its own login ([ui.md](ui.md#login)); with it, the page can be opened to your team while Parca stays private.

## Parca's memory and retention

Parca v0.30.1 has no retention by age. Without storage on disk it keeps profiles in one block in memory, `PARCA_MEMORY` bytes (512 MiB). When the block is full, Parca drops all of it at once; a restart loses it too. 512 MiB hold one to two days of a busy host: about 35 hours of one with 16 containers in our test. How far back you can look is therefore anything between nothing (right after a drop) and that. A comparison with a build from before a drop finds `no data for app …`. If you need last week's build, choose one:

- **More memory.** Twice the `PARCA_MEMORY` holds about twice the hours. Leave Parca up to four times that in RAM, and set no tight memory limit: a Parca that is killed loses every profile it kept in memory. A restart still loses everything.
- **Storage on a volume,** as [TLS and a token](#tls-and-a-token) sets it up, with `PARCA_MEMORY=134217728`. Full blocks and restarts then lose nothing; a Parca that is killed loses at most the last write. One host with 16 busy containers stores about 350 MB a day. Every query opens every stored block, so history costs time and RAM: with 5 GB stored, a view of the last hour took 2 to 6 seconds, and a comparison 46 seconds and 1.6 GB of RAM in Parca; with 1 GB stored, about 1 second, 8 seconds and 0.9 GB. The `compare.mjs` of v1.3.0 and older asks 16 questions at a time, and with 1 GB stored that made a Parca with 2 GB of RAM run out of memory: use the newer one. Parca never deletes what it stored: [make room](#make-room-in-parcas-storage) from time to time. Keep 2 GB of the disk free: Parca crashes when it cannot write a block, and goes on once there is room.
- **A Parca server of your own** ([existing-parca.md](existing-parca.md)).

### Make room in Parca's storage

Each folder in the storage holds the profiles of some hours, and its name begins with the time it was written: the first one is the oldest. In the folder of your install, stop Parca, list the folders, delete the first ones, and start Parca again:

```sh
docker compose stop parca
docker compose run --rm parca-data ls /data/blocks/parca/stacktraces
docker compose run --rm parca-data rm -r /data/blocks/parca/stacktraces/<the first name>
docker compose up -d
```

The profiles of those hours are gone; all others give the same numbers as before. The collectors keep what they measure meanwhile, for up to 5 minutes, and send it then.

## Alerts

`deploy/prometheus/prioby-alerts.yaml` has four Prometheus rules on the collector's `/metrics` (port 9464 with `-metrics`): a collector that does not answer (`up == 0`), windows waiting because Parca cannot be reached (`prioby_pending_windows`), windows dropped after 30 (`prioby_windows_dropped_total`), and an hour without a write (`prioby_last_write_timestamp_seconds`; normal only on an idle host whose CPU a Parca agent samples: severity `info`). Scrape each collector as job `prioby`, and load the file under `rule_files`. `deploy/prometheus/prioby-alerts.test.yaml` tests each rule (`promtool test rules`). Compose does not publish port 9464: run Prometheus on the Compose network, or publish it on a private address. On Kubernetes, scrape the pods of `prioby-status` (port `metrics`).

The SDKs have no metrics endpoint: a failed upload is dropped (Node.js and Bun send the first one again with the next) and logged on the app's stderr once a minute ([spec](sdk/spec.md#3-wire-format)). Watch an SDK's data on the page (its sender's last data) or alert on the app's own log.

## Upload volume per host

A collector writes one series per kind, program in a container, and port with activity, every 10 s (`-flush`). All processes of a program (the workers of a server, a tool started once per request) are one series, and a window sums every call of one stack into one sample. So the volume grows with the number of busy programs and ports, not with the number of calls. `prioby_series_written_total` (in `/metrics`, and `seriesWritten` in `/status`) counts them.

The optional kinds add series of their own, and so do host daemons (dockerd, containerd-shim).

## Go's own profiles (pprof)

Go apps can serve their own memory, block, mutex and goroutine profiles with `net/http/pprof`, and Parca scrapes them: no SDK. With the label `container`, the Prioby page shows the app's live heap as **Go heap** ([ui.md](ui.md#apps)). This is the only case that needs a configuration file for Parca.

**1. In the app,** serve pprof on a port of its own, and turn on block and mutex profiles (they are off by default):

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

A lower block rate or mutex fraction records more and costs more; 1 ms and 10 are a cautious start.

**2. Beside `compose.yml`,** two files. `parca.yaml`, Parca's configuration with your apps in it:

```yaml
object_storage:
  bucket:
    type: "FILESYSTEM"
    config:
      directory: "./data"

scrape_configs:
  - job_name: go-apps
    scrape_interval: 15s
    static_configs:
      - targets: ["shop:6060"] # the app's pprof port, at an address that the Parca container reaches
        labels: { container: shop } # the app's name on the Prioby page
    profiling_config:
      pprof_config:
        memory: { enabled: true, path: /debug/pprof/allocs }
        block: { enabled: true, path: /debug/pprof/block }
        mutex: { enabled: true, path: /debug/pprof/mutex }
        goroutine: { enabled: true, path: /debug/pprof/goroutine }
        process_cpu: { enabled: false } # the collector samples the CPU already
```

`compose.override.yml`, which Compose reads by itself, puts that file into the Parca container:

```yaml
services:
  parca:
    volumes:
      - ./parca.yaml:/parca.yaml:ro
```

**3. Let Parca reach the app and start it with the file.** For an app in a container, join it to Parca's network; its container name is then its address:

```sh
docker network connect prioby_default shop
docker compose up -d
```

The profiles arrive as `memory` (`inuse_space`, `alloc_space`, …), `block`, `mutex` and `goroutine`. After a later change to `parca.yaml`: `docker compose restart parca`. Without storage on a volume, both commands lose the profiles that Parca kept in memory. If your `.env` sets `COMPOSE_FILE`, add `:compose.override.yml` to it: Compose then reads only the files listed there. A Parca server of your own takes the same `scrape_configs`.

## Compare two builds

`tools/compare/compare.mjs` compares two builds of an app per function, and can fail a CI/CD step when one got slower: [compare.md](compare.md).
