# Is my system supported?

Run the check on the server first, in the folder with the Compose file (it works before you start anything). It prints one line per requirement, `ok`, `warn` or `FAIL`, and exits 1 if something required is missing:

```sh
docker compose -f deploy/compose.yml run --rm prioby -check -server http://parca:7070
```

Without Compose: `docker run --rm --pid host --cgroupns host --cap-add BPF --cap-add PERFMON --cap-add SYS_PTRACE --cap-add SYS_RESOURCE --cap-add SYSLOG --cap-add CHECKPOINT_RESTORE -v /sys/kernel/debug:/sys/kernel/debug -v /sys/fs/cgroup:/sys/fs/cgroup:ro ghcr.io/kalyanchowdary2000/prioby:v1.2.1 -check -server http://<parca>:7070`. prioby runs the same checks when it starts and stops with a clear line if one fails.

## Host

| | Needed | Tested |
|---|---|---|
| OS | Linux | Linux 7.0 (Docker Desktop's VM on a Mac) by hand; Ubuntu 22.04 and 24.04 in CI ([where](#where-it-is-tested)) |
| Kernel | 5.10 or newer, with BTF (`ls /sys/kernel/btf/vmlinux` lists a file) | 7.0 |
| Call counting (`-calls`) | 6.6 or newer (`uprobe_multi`); on older kernels prioby runs without it | 7.0 |
| Go waits per goroutine: `sync.Mutex`/`RWMutex` (`-lock`), channels (`-chan`), GC pauses (`-gc`) | 6.6 or newer (`uprobe_multi`), as Go client calls; on older kernels prioby logs a line and runs without them. GC pauses need Go 1.21+ | 7.0, Go 1.26, arm64 |
| Connect and DNS timing (`-net`) | kprobes on `tcp_v4_connect`, `tcp_v6_connect`, `tcp_set_state`, `udp_sendmsg`, `udpv6_sendmsg`, `udp_recvmsg`, `udpv6_recvmsg`, `sk_common_release` (all in 5.10). If one cannot attach, prioby logs it and runs without that kind | 7.0 |
| Lock waits, file reads and writes, run-queue delay (`-lock`, `-fileio`, `-runq`) | `-fileio` 5.10 or newer, `-lock` 5.15 (it reads the user registers to leave Go's idle waits out), `-runq` 6.4 (per-thread storage from a kprobe; and `CONFIG_SCHED_INFO`). `futex_waitv` and leaving out waits that StackExchange.Redis's writer thread ends need 5.16 (without them prioby logs a line and runs on); `readv`/`writev` are timed where the kernel kept `vfs_readv`/`vfs_writev` as functions | 7.0 only |
| Unix-socket rounds (`-unix`, with `-net`) | kprobes on `unix_stream_sendmsg`, `unix_stream_recvmsg` (and its return), `unix_release` (all in 5.10); if one cannot attach, prioby logs it and times TCP only | 7.0 only |
| Incoming HTTP requests (`-in`) | 5.10 or newer; kprobes on `tcp_recvmsg` (and its return), `tcp_sendmsg`, `tcp_close` | 7.0 only |
| CPU | arm64 or x86_64 | arm64 by hand. x86_64: the probes load and write to Parca in CI (GitHub's Ubuntu runners); no x86_64 accuracy or overhead run yet |
| Install | Docker with Compose, Kubernetes (manifests or Helm chart), or systemd with the static binary | Docker. Kubernetes manifests: tested end to end in kind, not yet on a real node; the Helm chart renders the same objects, not run in a cluster ([kubernetes.md](kubernetes.md)). systemd: started in CI on Ubuntu ([systemd.md](systemd.md)) |
| Parca | server v0.30.1 and parca-agent v0.52.1 ([existing-parca.md](existing-parca.md#versions)) | those versions only |

Not supported:

- nodes whose PIDs are not the kernel's own (kind, k3d, minikube with the Docker driver, Docker in Docker) with collector v1.0.0: its eBPF profiler fails to load there. v1.1.0 and later translate the PIDs (tested in kind; [kubernetes.md](kubernetes.md#kind));
- platforms that forbid host PIDs or added capabilities: GKE Autopilot, AWS Fargate, Cloud Run;
- macOS and Windows hosts directly. Docker Desktop works, because containers run in its Linux VM; WSL2 is untested.

Untested, may work: managed node systems (Container-Optimized OS, Bottlerocket, Talos, Flatcar), SELinux-enforcing hosts, rootless Docker, Podman. AppArmor: the CI hosts run it; the `bpf` job's "compose.yml's capabilities, every probe" step shows whether Docker's default profile lets `-lock`, `-fileio` and `-in` attach (they write `kprobe_events`).

## Where it is tested

| Where | What runs | What it shows | What it does not |
|---|---|---|---|
| By hand: Docker Desktop's Linux 7.0 VM, arm64 (Mac) | the lab: 8 test apps scored by the judge, Online Boutique, the demo store, the end-to-end test (`tests/e2e`) | accuracy per language ([README](overview.md#compared-with-other-tools)), overhead ([numbers](numbers.md#overhead)), the 15 end-to-end scenarios | other kernels and x86_64 |
| CI `bpf` job: GitHub's hosted runners, Ubuntu 22.04 and 24.04 x86_64 and 24.04 arm64 (Azure kernels, AppArmor on) | `prioby -check`, then the collector with compose.yml's capabilities and the default probes, then privileged with every probe (`-fsync -net -lock -fileio -runq -in -chan -gc`), each writing to a Parca server (`scripts/bpf-smoke.sh`); the systemd unit | the kernel's verifier accepts every program, every probe attaches, a profile reaches Parca. The run log prints the kernel version | accuracy, overhead, or any app named: no lab apps run there. Older LTS kernels (5.15, 6.1) are not among GitHub's runners |
| CI `collector` job | `go test` in the image build, and the image run with compose.yml's exact flags | the flags in the install files exist | no eBPF |
| kind, one node (2026-12-18) | Parca, agent, collector, page, a demo app | the Kubernetes path and labels | a real node or a managed cluster |

## Runtimes and images

The lab runs one Debian (glibc) image per language, on floating tags: `golang:1`, `rust:1-bookworm`, `eclipse-temurin:21-jre`, .NET `aspnet:10.0`, `python:3.12-slim`, `ruby:3.3-slim`, `node:24-slim`, `oven/bun:1` (the Bun numbers: 1.3.14). Other versions are expected to work wherever Parca's profiler supports them, but are not measured:

- **Alpine (musl) images:** Python keeps native frames only for `-lock`, `-fileio` and `-runq` (musl has no unwind tables). Node, Java and Ruby on Alpine were not tested.
- **Ruby:** names verified on 3.3, arm64. Other versions and x86_64 not measured.
- **Runtimes the profiler can walk but nobody tested here:** PHP, Perl, the BEAM (Erlang, Elixir), Deno, PyPy, JRuby, GraalVM native images.
- **`?` frames** (for example under Redis's `aeMain`): native code with neither symbols nor unwind tables the server could use. Install the binary's debug symbols where Parca can reach them, or build with frame pointers; see [troubleshooting](troubleshooting.md).

## Not covered

What other profilers have and Prioby does not (yet), and what to use instead:

| Missing | Use instead |
|---|---|
| Ruby CPU by method: the stock agent ships an unpatched Ruby unwinder (0% in the lab); only Prioby's own waits are named. The collector's experimental `-ruby-cpu` ([flags](install.md#flags)) sends it as `prioby_cpu` from its patched unwinder, at about the agent's CPU-profiling cost; not yet measured | rbspy or Pyroscope's Ruby SDK for CPU |
| Network waits per function for Node.js, Bun (without the SDK), Java (beyond the agent's off-CPU data), async Rust, and clients with a writer thread other than StackExchange.Redis (Lettuce, Netty) | the Node SDK and the Java SDK's HttpClient/JDBC hooks; async-profiler's wall-clock mode for the JVM |
| Incoming requests on HTTPS, HTTP/2 and gRPC servers (`-in` sees HTTP/1.x cleartext only) | the server's own metrics or OpenTelemetry traces |
| Lock, file and run-queue accuracy for Java, .NET, Rust, C and Node.js; their idle thread pools count as lock waits | async-profiler's lock mode (JVM), `dotnet-trace` contention events |
| Go heap, allocations, goroutine counts, block and mutex profiles on the app page: they reach Parca only through the app's own pprof endpoint ([install.md](install.md#gos-own-profiles-pprof)) and show only in Explore | Parca's scrape of `net/http/pprof`, read in Explore |
| Exceptions and errors per function, thread counts | your APM or error tracker |
| `sync.WaitGroup`, `sync.Cond` and `time.Sleep` waits in Go | Go's block profile (pprof) |


## What you get per language

Measured in this repository's lab: one test app per language with known slow functions, scored against each app's own timings ([compared with other tools](overview.md#compared-with-other-tools)). "Named" means the wait shows under your function in Parca. "App only" means the wait is timed and counted per app and destination port, but not tied to a function.

| Language | Database wait | Network wait | Disk (fsync) | Async waits | Memory |
|---|---|---|---|---|---|
| Go | named | named for gRPC (unary and stream receives) and `net/http` client requests (kernel 6.6+); other TCP: app only | named | — | Go's own pprof endpoint (stock Parca scrape) |
| Rust | named (blocking and async) | named (blocking); app only (async) | named | — | the app's pprof endpoint, if it has one |
| Java | named | app only by Prioby; named by the stock agent's off-CPU data (sampled: the app page's Off-CPU section) | named | Java SDK: HttpClient (`send`, `sendAsync`), JDBC | Java SDK |
| .NET | named (blocking and async) | named | named | not needed | .NET SDK |
| .NET, self-contained or single-file | named by Prioby (its profiler finds the runtime inside the app); the stock agent's CPU shows addresses | the same | the same | not needed | .NET SDK |
| Python | named (blocking and asyncio) | named; gRPC (`grpcio`) only with the SDK | named | named without the SDK in the lab (asyncio); the SDK adds asyncpg, psycopg, aiomysql, motor, redis.asyncio, aiohttp, httpx, grpcio, grpc.aio | Python SDK |
| Ruby | named | named | named | Ruby SDK | Ruby SDK |
| Node.js | app only | app only | named | Node SDK (pg, mysql2, ioredis, mongodb, node-redis, Prisma, drizzle-orm, fetch, undici, http/https, grpc-js) | Node SDK |
| Bun | app only | app only | counts only; named with the Node SDK (`fs` `fsync`/`fdatasync`, kind `fs`) | Node SDK under Bun (fetch, http/https, pg, ioredis, Prisma, drizzle-orm, Bun.sql, postgres.js, Bun.redis, node-redis 4 to 6) ([Bun](sdk/node.md#bun)) | heap total only, no stacks |

Client libraries that send from their own thread hide the caller: the wait shows under the library's writer thread. Prioby follows the hand-off for **StackExchange.Redis** (.NET; its socket threads are named `DefaultSocketMa`, kernel 5.16+): the Redis wait shows under the method that made the call, above a `[handed off to another thread]` frame. Other libraries with a writer thread (Lettuce, Netty) are not followed. Go's `net/http` client sends from its own `persistConn.writeLoop` goroutine too; on kernel 6.6+ Prioby times each request on the goroutine that made it instead (below), and drops the writer goroutines' rounds for that process (HTTP/1.1 `writeLoop`, HTTP/2 `doRequest`), so a request is not counted twice.

**Go client calls, per calling function** (kernel 6.6+, `uprobe_multi`; Go 1.17+ on amd64 and 1.18+ on arm64, the register ABI; regular and PIE executables, stripped or not, cgo or not). Prioby finds these functions in every Go executable and times each call under the stack of the goroutine that made it, in `prioby_net` with a `proto` label:

| `proto` | Function timed | One call is | `dport` |
|---|---|---|---|
| `grpc` | `google.golang.org/grpc.(*ClientConn).Invoke` | one unary call | none |
| `grpc-stream` | `google.golang.org/grpc.(*clientStream).RecvMsg` | one wait for the next message of a client, server or bidi stream (`stream.Recv`, `CloseAndRecv`): the time the caller is blocked. Opening the stream and sending are not timed; a stream that sits idle between messages shows that idle time | none |
| `http` | `net/http.(*Transport).roundTrip` | one `http.Client` request, from the call to the response headers (connecting, retries and redirect hops included; reading the body is not) | the URL's port (80 or 443 by default) |

TCP rounds carry no `proto` label. Functions the compiler inlined, gRPC over a custom transport, and Go older than 1.17 on amd64 are not timed (Prioby checks the function's first instruction before attaching, and skips it otherwise). Stacks are cut at 127 frames.

Network waits also cover TCP connects, DNS lookups and calls that get no reply, each marked by a label ([numbers](numbers.md#kinds-and-failed-calls)). Go's DNS shows under its resolver goroutine (`net.dnsPacketRoundTrip`), not the function that dialled. A process's first network calls after it starts, or after it loads a library (glibc loads its DNS code on the first lookup), can be missed while the profiler reads its code: 197 of 200 lookups were timed in a long-running process, about 1 in 10 in a process that lived a few milliseconds.

**Incoming HTTP requests, per route** (`-in`, off by default): every HTTP/1.x server in any language, without a code change, in `prioby_in` with labels `route` (`GET /orders/:id`), `status` (`2xx` … `5xx`) and `port`, under the stack that wrote the response. Measured: Go `net/http` 2,399 and 2,400 of 2,400 requests, Python `http.server` 2,399 of 2,400; Go means within 0.4 ms of the client's ([numbers](numbers.md#what-a-call-is)). Not seen: HTTPS, HTTP/2 and gRPC servers. Outgoing calls over TLS: HTTP/1.1 is timed per request after a handshake round; a connection that offers HTTP/2 is not timed by rounds.

**Databases over a Unix socket** (`-unix`, off by default, with `-net`): Postgres, MySQL, Redis or any other server reached over a socket path (`/var/run/postgresql/.s.PGSQL.5432`, `mysqld.sock`) or an abstract name. These are timed as rounds, like TCP, under the stack that sent, in `prioby_net` with `proto="unix"` and no `dport` (so the page cannot name the database from a port). Only the client end is timed: a client that bound its own address is not, and neither are socketpairs or HTTP/2 over a socket (gRPC to containerd). Measured: 2,399 of 2,400 rounds and 99.7% of the client's own time (Python); psql 300 of 300. With `-unix`, host daemons talking over sockets (containerd, Docker clients) show as well, under their own processes. A Redis pipeline is one send and one wait, so it counts as one round: the time is right, the count is of waits, not commands.

Lock waits, file reads and writes and run-queue delay (`-lock`, `-fileio`, `-runq`, off by default: [overhead](numbers.md#overhead)) are timed in the kernel for every language, and named like `fsync`. Measured: Go file reads named (98% of the time, every call), Ruby `Mutex` waits named (97%), Python `threading.Lock` named on glibc images, run-queue time 99.4% of the kernel's own count. Python on Alpine (musl) keeps native frames only: musl has no unwind tables. The futex waits of Go's idle runtime threads are dropped (they were 87% of all lock time on the demo host). Java, .NET, Rust, C and Node.js were not tested for these three, and their idle thread pools still count as lock waits ([numbers](numbers.md#what-a-call-is)).

**Go waits, per goroutine** (kernel 6.6+, the same probes and Go versions as the client calls above). Go parks a goroutine, not its thread, so its waits make no futex wait; Prioby times them in the Go runtime instead, under the waiting goroutine's stack:

| Flag | Profile type | Label | One wait is | Measured (Go 1.26 test program) |
|---|---|---|---|---|
| `-lock` | `prioby_lock` | `lock="go-mutex"` (futex waits: `lock="futex"`) | a goroutine asleep in `sync.Mutex.Lock`, `RWMutex.Lock` or `RWMutex.RLock` | 99.8% of the program's own time, every wait |
| `-chan` (off by default) | `prioby_chan` | | a goroutine blocked in a channel send, receive or `select` | 99.96 to 100% per function |
| `-gc` (off by default) | `prioby_gc` | | one GC stop-the-world pause of the process (two per GC cycle), frame `[GC stop-the-world]` | every pause; +13 to 16% over `GODEBUG=gctrace=1` at 40 to 70 GCs a second (about 5 to 10 µs per pause) |

`prioby_chan` holds idle time too: workers waiting for jobs, tickers and `select` loops wait whenever there is nothing to do, and that usually dominates ([numbers](numbers.md#what-a-call-is)). `sync.WaitGroup`, `sync.Cond` and `time.Sleep` are not timed.

CPU by function comes from the stock Parca agent in every language except Bun, whose JIT code the agent cannot name: there the Node SDK names it ([Bun](sdk/node.md#bun)). Call counts (`-calls`) work for compiled code only: Go, Rust, C, C++, and only for functions the compiler did not inline. The SDKs: [docs/sdk/](sdk/README.md).

## Names of compiled code

Go is named from its own tables, even when stripped. Rust, C and C++ are named by the Parca server from the binary's symbols or debug info, which the stock agent uploads: a binary built without symbols, or a host with no route to the Parca server, shows addresses instead of names.
