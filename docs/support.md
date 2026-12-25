# Is my system supported?

Ask the host itself, before you start anything: in the folder with `compose.yml`,

```sh
docker compose run --rm prioby -check -server http://parca:7070     # or your Parca server's address
```

prints one line for each thing Prioby needs or measures: `ok`, `warn` (what you will miss here, why, and what fixes it) or `FAIL` (it cannot run). The line about the Parca server is a `FAIL` until that server runs. The collector makes the same checks when it starts.

## Host

| | Needed | Tested |
|---|---|---|
| Kernel | Linux 5.10 or newer with BTF (`ls /sys/kernel/btf/vmlinux` lists a file) | 7.0 by hand; Ubuntu 22.04 and 24.04 in CI; 5.10 (Debian 11) with network calls and disk flushes ([where](#where-it-is-tested)) |
| CPU | arm64 or x86_64 | arm64 by hand. x86_64: every probe loads and writes to Parca in CI; how exact the numbers are and what they cost was measured on arm64 only |
| Install | Docker with Compose, Kubernetes (manifests or Helm chart), or systemd with the static binary | Docker by hand. Kubernetes in kind, not yet on a real node ([status](kubernetes.md#status)). systemd: started in CI on Ubuntu |
| Parca | a server, v0.30.1. No Parca agent is needed; one of your own can stay ([how](existing-parca.md)) | that version only |

What an older kernel leaves out:

| Kernel | From this version on you also get |
|---|---|
| 5.10 | CPU samples, network calls, connects and DNS, disk flushes, and with their flags file reads and writes, incoming HTTP requests, calls over Unix sockets, all waits off the CPU |
| 5.15 | lock waits (`-lock`) |
| 5.16 | the Redis calls of StackExchange.Redis (.NET) under the method that made them |
| 6.4 | waits for a CPU (`-runq`) |
| 6.6 | Go's `net/http` and gRPC client calls under the function that made them, waits for Go's mutexes (`-lock`), channel waits (`-chan`), GC pauses (`-gc`), and call counts (`-calls`) |

Not supported:

- platforms that forbid host PIDs or added capabilities: GKE Autopilot, AWS Fargate, Cloud Run;
- macOS and Windows hosts directly. Docker Desktop works, because containers run in its Linux VM; WSL2 is untested.

Nodes whose PIDs are not the kernel's own (kind, k3d, minikube with the Docker driver, Docker in Docker) work, except that Prioby cannot look inside Go programs there: their HTTP calls show per app, their gRPC calls and Go's own waits not at all.

Untested, may work: managed node systems (Container-Optimized OS, Bottlerocket, Talos, Flatcar), hosts with SELinux enforcing, rootless Docker, Podman.

## Where it is tested

| Where | What runs | What it shows | What it does not |
|---|---|---|---|
| By hand: Linux 7.0, arm64 (Ubuntu 24.04, and Docker Desktop's VM on a Mac) | the lab (test apps in 8 languages against their own timings), the end-to-end test ([scenarios](../tests/e2e/README.md)) | what is named per language, how exact the times are, what Prioby costs | other kernels and x86_64 |
| CI, GitHub's hosted runners: Ubuntu 22.04 and 24.04 x86_64, 24.04 arm64 (AppArmor on) | `prioby -check`; the collector with the capabilities of `compose.yml`, with the default probes and with every probe; the systemd unit | the kernel accepts every program, every probe attaches, a profile reaches Parca | accuracy, cost, or any app named: no lab apps run there. Kernels 5.15 and 6.1 of other distributions |
| kind, one node (an earlier version) | Parca, the collector, the page, a demo app | the Kubernetes path and labels | a real node or a managed cluster |

## Runtimes and images

The lab runs one Debian (glibc) image per language, on floating tags: `golang:1`, `rust:1-bookworm`, `eclipse-temurin:21-jre`, .NET `aspnet:10.0`, `python:3.12-slim`, `ruby:3.3-slim`, `node:24-slim`, `oven/bun:1`. Other versions are expected to work, but are not measured:

- **Alpine (musl) images:** Python's waits keep native frames only (musl has no unwind tables); its CPU is named. Node.js, Java and Ruby on Alpine were not tested.
- **C and C++** are named like Rust, from the program's symbols, but the lab has no test app for them.
- **Runtimes the profiler can walk but nobody tested here:** PHP, Perl, the BEAM (Erlang, Elixir), Deno, PyPy, JRuby, GraalVM native images.

## What you get per language

Measured on 2026-12-24 with one small app per language, 45 s of load, against the calls and times that each app counted itself: where the table says "named", 98 to 100% of the calls were under the right function. "Per app" means that the calls are counted and timed for the app and the destination port, but not tied to a function. How exact the times are: [numbers](numbers.md).

| Language | Database | Network | Disk (`fsync`) | CPU | What an SDK adds |
|---|---|---|---|---|---|
| Go | named | named: `net/http` and gRPC clients too (kernel 6.6+; before, per app) | named | named | there is none. Memory comes from the app's own pprof endpoint ([how](install.md#gos-own-profiles-pprof)) |
| Rust | named, async too | named when blocking; async HTTP (tokio) per app | named | named | there is none. Memory: the app's pprof endpoint, if it has one |
| .NET | named, async too | named, async too | named | named | [.NET](sdk/dotnet.md): memory, exact call counts |
| Java | named (JDBC) | named when blocking; of the async `HttpClient`'s calls 9% | named | named | [Java](sdk/java.md): every `HttpClient` call, the wait for a pool's connection, memory |
| Python, threads | named | named; gRPC only with the SDK | named | named | [Python](sdk/python.md): gRPC, memory |
| Python, asyncio | about 80% of the calls named | about 80% of the calls named | named | named | [Python](sdk/python.md): every call of the async libraries, gRPC, memory |
| Ruby | named | named | named | named | [Ruby](sdk/ruby.md): the query or command, fibers (Falcon, `async`), memory |
| Node.js | per app | per app | named | named | [Node.js](sdk/node.md): the function behind each database, HTTP and gRPC call, memory |
| Bun | per app | per app | per app | per app | [Bun](sdk/node.md#bun): all of it by function; memory: the heap total only |

**Not timed from outside, in any language:** HTTP/2, WebSocket and message queues ([what to do](numbers.md#what-is-not-timed)).

**A client library that sends from a thread of its own** hides the caller: the wait shows under the library's writer thread. Prioby follows the hand-off for StackExchange.Redis (.NET). Others (Lettuce, Netty) are not followed.

**Go client calls, per calling function** (kernel 6.6+; Go 1.17+ on amd64 and 1.18+ on arm64; stripped or not, cgo or not). Each call is timed under the goroutine that made it, in `prioby_net` with a `proto` label:

| `proto` | Function timed | One call is | `dport` |
|---|---|---|---|
| `grpc` | `google.golang.org/grpc.(*ClientConn).Invoke` | one unary call | none |
| `grpc-stream` | `google.golang.org/grpc.(*clientStream).RecvMsg` | one wait for the next message of a client, server or bidi stream (`stream.Recv`, `CloseAndRecv`): the time the caller is blocked. Opening the stream and sending are not timed; a stream that sits idle between messages shows that idle time | none |
| `http` | `net/http.(*Transport).roundTrip` | one `http.Client` request, from the call to the response headers (connecting, retries and redirect hops included; reading the body is not) | the URL's port (80 or 443 by default) |

Not timed: functions the compiler inlined, gRPC over a custom transport. Go's DNS lookups show under its resolver goroutine (`net.dnsPacketRoundTrip`), not under the function that dialled.

**Incoming HTTP requests, per route** (`-in`, off by default): every HTTP/1.x server in any language, in `prioby_in` with labels `route` (`GET /orders/:id`), `status` (`2xx` … `5xx`) and `port`, under the stack that wrote the response ([numbers](numbers.md#what-a-call-is)). Not seen: HTTPS, HTTP/2 and gRPC servers.

**Databases over a Unix socket** (`-unix`, off by default): Postgres, MySQL, Redis or any other server reached over a socket path (`/var/run/postgresql/.s.PGSQL.5432`, `mysqld.sock`), timed like TCP, in `prioby_net` with `proto="unix"` and no `dport`. Host daemons that talk over sockets show as well, under their own names.

**Lock waits, file reads and writes, waits for a CPU** (`-lock`, `-fileio`, `-runq`, off by default: [why](numbers.md#overhead)) are timed for every language and named like `fsync`. They were measured for Go, Python and Ruby; the idle thread pools of Java, .NET and Node.js count as lock waits ([numbers](numbers.md#what-a-call-is)).

**Go waits, per goroutine** (kernel 6.6+). Go parks a goroutine, not its thread, so its waits are timed in the Go runtime, under the waiting goroutine's stack:

| Flag | Profile type | Label | One wait is | Measured (Go 1.26 test program) |
|---|---|---|---|---|
| `-lock` | `prioby_lock` | `lock="go-mutex"` (futex waits: `lock="futex"`) | a goroutine asleep in `sync.Mutex.Lock`, `RWMutex.Lock` or `RWMutex.RLock` | 99.8% of the program's own time, every wait |
| `-chan` (off by default) | `prioby_chan` | | a goroutine blocked in a channel send, receive or `select` | 99.96 to 100% per function |
| `-gc` (off by default) | `prioby_gc` | | one GC stop-the-world pause of the process (two per GC cycle), frame `[GC stop-the-world]` | every pause; +13 to 16% over `GODEBUG=gctrace=1` at 40 to 70 GCs a second (about 5 to 10 µs per pause) |

`prioby_chan` holds idle time too: workers waiting for jobs, tickers and `select` loops wait whenever there is nothing to do. `sync.WaitGroup`, `sync.Cond` and `time.Sleep` are not timed.

## Names of compiled code

The collector names it itself, a few seconds after a program starts, and needs no upload and no server for it. Go is named from its own tables, even when stripped. Rust, C and C++ are named from the program's symbol table and, where it has debug info, with lines and inlined functions. A program that was stripped shows as its file name in brackets, such as `[shop]`.

## Not covered

| Missing | Use instead |
|---|---|
| Calls over HTTP/2, WebSocket and message queues, outside Go and the libraries that the SDKs hook | the client's own metrics or OpenTelemetry traces |
| The function behind a network call in async Rust, and in clients with a writer thread such as Lettuce and Netty | OpenTelemetry traces; for the JVM async-profiler's wall-clock mode |
| Incoming requests on HTTPS, HTTP/2 and gRPC servers (`-in` sees HTTP/1.x in clear text only) | the server's own metrics or OpenTelemetry traces |
| A request's way through several services | OpenTelemetry traces |
| Go heap, allocations, goroutine counts, block and mutex profiles by function on the app page: they reach Parca only through the app's own pprof endpoint ([how](install.md#gos-own-profiles-pprof)) | Explore (`#/explore`) on the Prioby page |
| Exceptions and errors per function, thread counts | your APM or error tracker |
| `sync.WaitGroup`, `sync.Cond` and `time.Sleep` waits in Go | Go's block profile (pprof) |
