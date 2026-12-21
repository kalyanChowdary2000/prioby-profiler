# Understanding the numbers

## Profile types

| Profile type | Written by | One sample is | Value types |
|---|---|---|---|
| `prioby_net` | collector (`-net`) | one outgoing TCP round: the app sends, then the time until the last reply arrives. Also one TCP connect, and one DNS lookup ([labels](#kinds-and-failed-calls)) | `net_wait` (nanoseconds), `calls` (count) |
| `prioby_slow` | collector (`-net`) | the slowest network call of a process in a 10-second window (`-slow N`: the N slowest), with its start time ([below](#slowest-calls)) | `net_wait` (nanoseconds), `calls` (count) |
| `prioby_fsync` | collector (`-fsync`) | one `fsync`, `fdatasync` or `msync` | `fsync_wait` (nanoseconds), `calls` (count) |
| `prioby_lock` | collector (`-lock`) | one futex wait: a thread blocked on a lock, condition variable or semaphore until it is woken (label `lock="futex"`); or one Go `sync.Mutex`/`RWMutex` wait of a goroutine (`lock="go-mutex"`, kernel 6.6+) | `lock_wait` (nanoseconds), `calls` (count) |
| `prioby_chan` | collector (`-chan`, kernel 6.6+) | one Go channel wait: a goroutine blocked in a send, a receive or a `select` until it can go on | `chan_wait` (nanoseconds), `calls` (count) |
| `prioby_gc` | collector (`-gc`, kernel 6.6+, Go 1.21+) | one Go GC stop-the-world pause of a process, under the single frame `[GC stop-the-world]`. Container runtimes and node agents (containerd and its shims, `dockerd`, `docker-proxy`, `kubelet`, `k3s`, `runc`) are not probed for this or any other Go call or wait | `gc_pause` (nanoseconds), `pauses` (count) |
| `prioby_fileio` | collector (`-fileio`) | one read or write call on a regular file; label `op` = `read` or `write` | `fileio_wait` (nanoseconds), `calls` (count) |
| `prioby_in` | collector (`-in`) | one incoming HTTP/1.x request on a server socket, from the read that brought its first bytes to the last write of its response; labels `route`, `status`, `port`, `le` ([below](#what-a-call-is)) | `request_time` (nanoseconds), `requests` (count) |
| `prioby_runq` | collector (`-runq`) | one wait for a CPU: from when a thread could run until it runs | `runq_wait` (nanoseconds), `calls` (count) |
| `prioby_calls` | collector (`-calls`) | calls of a function you named | `calls` (count) |
| `prioby_async` | SDKs | one async database or HTTP call, from its start to its end, under the function that started it | `async_wait` (nanoseconds), `calls` (count) |
| `prioby_memory` | SDKs | the runtime's own memory sample | `inuse_space` (live bytes, Node), `alloc_space` (allocated bytes, Java, .NET) or `window_inuse_space` (Python, Ruby: bytes allocated during 0.2 s of every upload interval and still alive at its end) |
| `prioby_cpu` | Node SDK under Bun | one 52.6 ms sample (19 Hz) of a JavaScript stack, from JavaScriptCore's own sampler ([below](#what-a-call-is)) | `samples` (count), `cpu` (nanoseconds) |
| `prioby_ping` | collector (`-ping`) | the health check's tiny test profile; ignore it | |
| `parca_agent` … | stock Parca agent | CPU samples, and off-CPU (wall-clock) samples | |

Every type starts with `prioby_`. Collectors built before 0.1.0 wrote the first two as `fireweave_net` and `fireweave_fsync`; data stored under those names stays under them.

## Exact totals, sampled stacks

Since 2026-12-19. The accuracy tables in the [README](../README.md#compared-with-other-tools) were measured before this change (2026-12-14 to 2026-12-17), with every stack walked; they have not been re-measured yet.

Prioby times every network round, every `fsync`, every incoming request, every Go call and wait and, with their flags, every lock wait, file read and write and run-queue wait. Every count and every summed time per process, port, kind, route and latency bucket is exact. Its numbers are totals: 1,000 database queries of 30 ms each show as about 30 s, and the `calls` value shows 1,000. Divide the two for the time per call (the compare script does this).

The stacks are sampled, like the Parca agent's CPU samples, so the cost stays bounded however busy the apps are. Each kind of event (network rounds, connects, DNS, incoming requests, `fsync` calls, lock waits, file I/O, run-queue waits, and each kind of Go call and wait) may walk about 2 stacks per second per CPU; the collector adjusts each kind's rate every second to stay near that. On a quiet host every event still gets its stack.
- **Waits and Go calls** are picked in proportion to their length: a wait of at least the current threshold (it moves between about 130 µs and a few seconds; the log line `sampling (shift per stream)` gives it as a power of two in ns) is always walked and is exact under its stack, and a shorter one is walked with a chance of its length over the threshold.
- **Network rounds and incoming requests** are picked at their start, before their length is known: each process first gets one walk of its own per kind per second (host-wide at most half the kind's budget), so a quiet app keeps its stacks however busy its neighbours are; the others by a coin (one in 2^s; s is in the same log line and in `prioby_sampling_shift`).
- The time and count of the events not walked are shared out at each flush over the walked events of the same series (process, labels, latency bucket), each in proportion to what it stands for. So a function's share is an estimate on a busy host, with the same totals. A series that had no walked event in that 10-second window keeps its time under one frame, `[not unwound]`.
- A walked `fsync`, lock, file or run-queue wait whose stack never arrives is counted like one not walked, a window later: the totals stay exact, and `prioby_traces_lost_total` counts them. Measured in the lab (2026-12-21, 90 s each): about 1 a minute with the defaults; with `-runq` or `-fileio` a few hundred; with `-lock` most of the walked lock waits of some processes (Parca, containerd-shim: the profiler sends no stack for them) and of processes that had already exited. Their time is under `[not unwound]`. A network round or request whose stack never arrives is kept the same way (`prioby_net_unjoined_total`, `prioby_in_unjoined_total`).

The stock agent's CPU profile is sampled (19 times a second by default), so small numbers are rough. Its off-CPU profile, if you look at it, records a share of the waits only: at the install's `--off-cpu-threshold=0.1`, Parca's own wait values are about 10% of the real time. Prioby's are the real time.

## What a "call" is

- **`prioby_net`**: one round on one TCP connection, from the first byte the app sends to the last reply before it sends again. One SQL query on a pooled connection is usually one round; a query that streams a large result is still one round. Only the client side is timed: a connection on a port that something listens on, in that container's network namespace, is a server's and is skipped.
  - **HTTP/2 and gRPC:** one connection carries many calls at once, so a round is not a call. The collector recognises cleartext HTTP/2 from its frames and does not time those connections. Instead, **Go gRPC clients** are timed per unary call at `google.golang.org/grpc.(*ClientConn).Invoke` (`proto="grpc"`) and per stream receive at `(*clientStream).RecvMsg` (`proto="grpc-stream"`: one call is one wait for the next message) (kernel 6.6 or newer, no code change), under the function that made the call, with no `dport` label; Python (`grpcio`) and Node.js (`@grpc/grpc-js`) clients are timed per call by the SDK (`prioby_async`, `kind="grpc"`). Over TLS the frames are hidden, so a connection whose TLS ClientHello offers `h2` (ALPN) is not timed either, whichever protocol the server then picks: curl, Java's `HttpClient` and gRPC over TLS by default, and Go's `http.Client` (timed per request instead, below). Measured on Google's Online Boutique: [NOTES](project/NOTES.md#online-boutique-2026-12-17).
  - **Go `net/http` clients** (kernel 6.6+): one call is one `http.Client` request, timed at `net/http.(*Transport).roundTrip` from the call to the response headers, under the function that made it (`proto="http"`, `dport` from the URL). The writer goroutine's TCP rounds of that process are dropped, so the request is not counted twice. See [support.md](support.md#what-you-get-per-language).
  - **HTTPS (HTTP/1.1 over TLS) and other TLS clients:** the first round of a connection is the TLS handshake (ClientHello to the server's reply), under the stack that connected; each request after it is one round, as without TLS. The client's later handshake records and its alerts (`close_notify` when it closes the connection) end the open round and start none, so a closed TLS connection does not add a call without a reply. Measured with Python's `http.client`: 100 requests on one connection and 100 on a new connection each gave 301 rounds (200 requests, 101 handshakes). TLS 1.3 clients that write their Finished message on its own, without the ChangeCipherSpec before it, start the request's round at that write: same time, under the stack that did the handshake.
  - Pipelined Redis is not handled: overlapping requests may be counted as one round charged to the first sender. The .NET cart service of Online Boutique (StackExchange.Redis) had 3,947 rounds for 4,090 Redis commands.
  - **Hand-off threads:** StackExchange.Redis sends from its own thread. A round sent by that thread within 2 ms of a wake-up by another thread of the app is shown under the waking thread's stack, then a `[handed off to another thread]` frame, then the sending thread's stack. The round's time starts at the send, not when the caller queued it (16–1,000 µs earlier on Online Boutique).
- **`prioby_in`** (`-in`, off by default): one HTTP/1.x request to a server in any language, without a code change: from the read that brought the request line to the last response write before the connection's next request, its close, or one second without a write. Keep-alive connections give one sample per request; a pipelined request (read before the previous response started) is not counted. Labels: `route` is the method and path with the query dropped and ids normalised (a segment of digits, a UUID, or 16 or more hex digits becomes `:id`: `GET /orders/:id`); at most 100 routes per process, the rest are `other`. `status` is `2xx` … `5xx` (a `1xx` is not the answer: a WebSocket upgrade is not counted). `port` is the listening port; `le` is the bucket, like `prioby_net`. The stack is the one that wrote the response's first line, so the handler is in it. Only requests are counted that got an `HTTP/1.x NNN` response line, so other protocols on a listening port never are.
  - **The server's time:** the time is what the server spent, not what the client waited: connection setup, the request's time on the network and the client reading the response are not in it (Python's `http.server` writes headers and body apart; the client then waited 47 ms for a 6 ms request, Nagle and delayed ACK).
  - **Not seen:** HTTPS (the bytes are encrypted: Prioby does not hook TLS libraries), HTTP/2 and gRPC (the cleartext preface is read but never gets an HTTP/1.x response line; one connection carries many requests at once and the path is HPACK-compressed, which a probe cannot follow), and a request whose response line could not be read (rare: it is dropped, not merged into the next).
  - **Measured** (Docker Desktop, the live demo running beside it; a test server with `/fast` sleeping 5 ms, `/slow/{id}` 200 ms and `/err` 1 ms returning 500; a Go load generator with 8 workers; 8,400 requests in all, 8,398 counted):

    | Server | Requests sent | Counted | Mean per route (Prioby) | Client's p50 |
    |---|---|---|---|---|
    | Go `net/http`, keep-alive, two runs | 2 × 2,400 | 2,399 and 2,400 | fast 5.61–5.67 ms, slow 200.75–200.83 ms, err 1.32–1.40 ms | 5.76–5.93, 200.79–200.97, 1.44–1.55 ms |
    | Go `net/http`, a new connection per request | 1,200 | 1,200 | 5.60, 200.68, 1.42 ms | 5.97, 201.01, 1.73 ms |
    | Python `http.server`, keep-alive | 2,400 | 2,399 | 5.90, 202.60, 1.33 ms | 46.81, 241.84, 42.11 ms (Nagle, above) |

    Buckets: all slow requests but one in `le="268435456"` (2^28 ns: 134–268 ms), 99.3% or more of fast ones in `8388608` (4–8 ms), err in `2097152` (1–2 ms): p50 and p99 are read to within a factor of 2, and each bucket's mean is exact. Go's server reads one byte ahead while a handler runs; a request whose first letter it took is still counted, from that byte.
- **`prioby_fsync`**: one flush system call. The counts were exact in every lab language (Go: 2,184 of 2,185).
- **`prioby_lock`**: one futex wait (`FUTEX_WAIT`, `WAIT_BITSET`, `LOCK_PI`, `LOCK_PI2`, `WAIT_REQUEUE_PI`, `futex_waitv`), from the call until the thread is woken: the blocking locks, condition variables and semaphores of C, C++, Rust, Java, .NET, Python and Ruby. Not counted: waits that ran out (a timed sleep, not a wait for a lock), and waits ended by a client library's writer thread (StackExchange.Redis): `prioby_net` already has that time, under the caller.
  - **Go's idle threads are left out.** A Go runtime thread with no goroutine to run parks on a futex (`runtime.notesleep` under `runtime.stopm`; sysmon and stop-the-world waits on `runtime.notetsleep`). These waits are not contention, and they were nearly all of a Go app's futex time: 210 s of 211 s for the test program below, and on the demo host 65,500 s of 75,100 s in 140 s (87%), which overloaded a shared Parca. The first wait of a Go process is walked to learn that it is Go; after that, the kernel tells them apart without a stack (the thread is inside the Go binary's own code, the runtime, not a library), whatever their length; the log says how many every minute (`lock: dropped … futex waits (… s) of idle Go runtime threads`). Waits on the runtime's own locks (`runtime.lock2`) are dropped with them (0.12 s per 100 s in the test below).
  - **Other runtimes' idle threads are still waits.** A thread pool's worker waiting for work and the main thread in `join` show up under the runtime's frames. On the Online Boutique host, after the Go filter, they were 390 to 1,830 s per service in 140 s: Java (`adservice`), .NET (`cartservice`), Node.js (`currencyservice`, `paymentservice`) and Python's gRPC thread pools (`emailservice`, `recommendationservice`). The Prioby page scopes an app to its own code, so they stay out of its functions; in Parca, filter on your function.
  - **Go `sync.Mutex` and `RWMutex`** (`lock="go-mutex"`, kernel 6.6+, Go 1.17+ amd64 / 1.18+ arm64): Go parks the goroutine, not the thread, so these make no futex wait. Prioby times the runtime functions the `sync` package calls only to sleep (`runtime_SemacquireMutex`, `runtime_SemacquireRWMutexR`, `runtime_SemacquireRWMutex`) per goroutine, under the waiting goroutine's stack. The spinning before the sleep (a few µs) is not counted; `sync.WaitGroup` and `sync.Cond` waits are not.
  - **Python:** named when the libc is glibc. A Python app started after the collector used to keep native frames only (its container's first process, `runc init`, left its libc layout behind: fixed in the bundled profiler). On musl (Alpine) images the stack stops in musl, which has no unwind tables, so lock and network waits of Alpine Python apps keep one or two native frames, while CPU samples (inside `libpython`) are named. Use a glibc image (`python:3.x-slim`) for names.
- **`prioby_chan`** (`-chan`, kernel 6.6+): one wait of a goroutine inside `runtime.chansend`, `runtime.chanrecv` or `runtime.selectgo`, from its call to `runtime.gopark` until it runs again, under the goroutine's stack. Waits of the runtime's own goroutines are left out. **Idle goroutines dominate:** a worker blocked on its job channel waits the whole time it has no work, so worker pools, tickers and `select` loops show their idle time (in the test below, 722 s of 902 s were 8 idle workers and 4 ticker loops). A goroutine that never wakes is never counted: the time is written when the wait ends. Read it per function, not as a total.
- **`prioby_gc`** (`-gc`, kernel 6.6+, Go 1.21+): one stop-the-world pause, from `runtime.stopTheWorldWithSema` (reason GC sweep termination or mark termination: two pauses per GC cycle) to the return of `runtime.startTheWorldWithSema`, per process; stops for other reasons (`ReadMemStats`, goroutine profiles) are left out. The value includes stopping the threads and restarting them, so it is a few µs above `GODEBUG=gctrace=1`'s pause clocks (see below).
- **`prioby_fileio`**: one `read`, `pread64`, `readv`, `preadv` (`op="read"`) or `write`, `pwrite64`, `writev`, `pwritev` (`op="write"`) on a regular file, from the call to its return. Sockets, pipes and terminals are not regular files and are skipped, and so are the kernel's own files (`/proc`, `/sys`, cgroups, tracing). A read served from the page cache is a microsecond or two; a slow one waited for the disk. Not seen: `io_uring`, `mmap`ed files (page faults), `sendfile` and `splice`. A write usually only copies into the page cache: the disk wait is in `fsync` (`prioby_fsync`) or in the kernel's own flusher.
- **`prioby_runq`**: one wait for a CPU, from the moment the thread could run (a wakeup, or being preempted while running) until it runs, charged to the stack it resumes in. It is the kernel's own count (`run_delay` in `/proc/<tid>/schedstat`, kernels with `CONFIG_SCHED_INFO`), read as the thread runs: 99.4% of it in our test (a thread pinned with 3 busy loops). In Go, a goroutine woken by a channel or a timer resumes on a thread that was idle in the scheduler, so the wait shows under `runtime.findRunnable`, not under your function; a blocking system call made from your function is charged to it.
- **`prioby_calls`**: one entry into the function.
- **`prioby_async`**: one call of a hooked library function (a `pg` query, a `fetch`).
- **`prioby_cpu`** (Bun only): one sample of the JavaScript running on a thread the SDK is in (the main thread and Workers), 19 times a second; `cpu` is samples × 52.6 ms. Only JavaScript is counted: Bun's native work with no JavaScript on the stack is in the agent's CPU instead. Measured against the thread's own CPU time (`/proc/thread-self/stat`), two known functions in a 70 ms busy / 30 ms idle loop for 20 s on one CPU (`oven/bun:1.3`, `BUN_JSC_useSamplingProfiler=1`): the total was 98–100% of the thread's CPU, and each function's share was within 4 points of its share timed in the app (`fnA` 64% sent against 67–68% timed).

## Kinds and failed calls

Every `prioby_net` series has labels that say what was timed and how it ended. A label that does not apply is left out.

| Label | Values | Meaning |
|---|---|---|
| `phase` | `connect` | a TCP connect: from the app's `connect` until the connection is up or has failed |
| `proto` | `udp` | a DNS lookup: a UDP request to port 53 until the last reply (`dport="53"`) |
| `reply` | `none` | no reply: the app closed the socket first (its own timeout, or a last message that needs no reply, like Postgres' Terminate). For a connect: the app gave up while connecting |
| | `closed` | the server closed the connection without replying |
| | `reset` | the connection was reset, or the kernel gave up retransmitting |
| | `refused`, `timeout`, `error` | a connect that was refused, got no answer to its SYNs, or failed otherwise (unreachable) |
| `le` | `8192` … `68719476736`, `+Inf` | the call's duration bucket, in nanoseconds ([below](#latency-distribution)) |

A call without a reply is timed until its socket closes. A send after no reply on a connection the app keeps open joins the same round: Prioby cannot tell a retry from a request written in parts. A connect that fails inside the kernel before its first SYN (no route, no free local port) is not timed.

A query with no matcher on these labels sums every kind, as before plus connects, DNS and calls without a reply. Only rounds that got a reply: `phase="",proto="",reply=""`. Only connects: `phase="connect"`. Only DNS: `proto="udp"`. Only failures: `reply!=""`.

Go resolves names in its own goroutine, so Go's DNS shows under `net.dnsPacketRoundTrip`, not under the function that dialled. Concurrent Go lookups of the same name share one request. C libraries (glibc, musl) resolve on the calling thread.

## Latency distribution

Each call is counted in one bucket: `le` is the smallest power of two nanoseconds at or above its duration, from 2^13 (8 µs: shorter calls count there) to 2^36 (69 s); longer calls are `+Inf`. There are at most 25 values. Buckets are not cumulative, unlike Prometheus: a bucket holds the calls longer than half its `le`.

One function's distribution for a time range: list the `le` values of the query (`sumBy le`), then merge once per value with `le="<value>"` added and take the function's `calls`. At most 25 merges. The buckets' `calls` give p50, p95 and p99 to within a factor of 2; the `net_wait` of a bucket divided by its `calls` is the exact mean of that bucket.

## Slowest calls

Per process and 10-second window, the collector keeps its slowest network call (`-slow N`: N; `0`: none; v1.0.0 kept 5) of any kind (rounds, connects, DNS, gRPC) and writes each as its own `prioby_slow` series: one sample, its stack, and the labels `start` (unix nanoseconds), `duration` (nanoseconds), `dport`, and `phase`, `proto`, `reply` as above. List them with one series query (`sumBy start,duration,dport,phase,proto,reply`); a call's stack is one merge with its `start="<value>"`. The value adds up like `prioby_net`, but only over the calls that were kept.

## Per function, per port

A network wait is charged to the stack that sent the request: the function at the top of your code in that stack is the function that waited. The `dport` label is where it went (5432 Postgres, 443 HTTPS, your service's port). When the function cannot be found (Go HTTP clients and Node.js without the SDK send from a background routine), the wait still appears with its `dport`, under the runtime's own functions: you get the time per app and port, not per function ([support](support.md)).

## Overhead

### How it is measured

`lab/tool-matrix/overhead.mjs` measures what running Prioby takes from the apps it watches, next to the stock Parca agent alone:

1. **Four test apps:** the same small shop app in Go, Node.js, Python and Java (`tm-*-plain`, from `lab/tool-matrix/`), each capped at **1 CPU** (`--cpus=1`). With a cap, any CPU a profiler takes from the app shows up as fewer requests a second and slower requests, instead of being hidden by idle cores.
2. **The same load on each:** 8 workers for 30 s, after a 20 s warm-up, sending a fixed mix of requests: CPU work (15%), memory (15%), disk writes with `fsync` (15%), database queries (25%) and HTTP calls to another service (25%). Every probe Prioby has gets events to time.
3. **Four modes:**
   - **off:** no profiler at all
   - **agent:** the stock Parca agent alone, as shipped (19 Hz CPU sampling, off-CPU threshold 0.1)
   - **prioby:** the agent and the Prioby collector with its defaults (`-fsync -net`)
   - **prioby-all:** the agent and the collector with every optional probe on as well (`-lock -fileio -runq -in -chan -gc`)
4. **Three rounds,** each starting at a different mode, so slow drift on the host falls on every mode alike. The tables give the median of the three rounds.
5. **What the profilers use:** `docker stats` on the collector, the agent and the Parca server every 5 s during the load: CPU in % of one core, memory in MiB.

**How big the noise is:** with no profiler at all, the same app varied between rounds by up to 3.4% (Go), 5% (Node.js, Java) and 1.6% (Python) in requests a second. A change smaller than that is not a result.

Run it yourself (needs the tool-matrix apps and the Prioby Compose stack; it stops and starts the collector and the agent, and leaves the collector on with its defaults at the end):

```sh
node lab/tool-matrix/overhead.mjs --rounds 3 --seconds 30 --compose "-p prioby-ob -f deploy/compose.yml"
```

### What it costs your app, next to stock Parca

Measured 2026-12-20 with the collector of v1.1.0 (`main`), on Docker Desktop (Linux 7.0, arm64, 15 CPUs), with the Online Boutique, the demo store and about 30 other containers running on the same host. In brackets: the same test on 2026-12-19.

Requests a second, against no profiler:

| App | Parca agent alone | Agent + Prioby (defaults) | Agent + Prioby (every probe) |
|---|---|---|---|
| Go | −0.1% (+1.0) | −3.2% (−0.8) | −1.6% (+0.9) |
| Node.js | +2.3% (−1.1) | −2.6% (−3.0) | −0.9% (+0.2) |
| Python | −1.8% (−3.4) | −3.4% (−0.6) | −4.8% (−1.8) |
| Java | +0.5% (−0.3) | −1.0% (+0.2) | −0.8% (+0.5) |

Most of these changes are smaller than the noise. Two are lower in all three rounds:

- **Python with every probe:** 234–236 requests a second in every round, below every round of the agent alone (238–244): about 3% more than the agent costs.
- **Go with the defaults:** about 3% below the agent alone in every round. Go with every probe on, which runs the same probes and more, was only 1.6% below no profiler, so part of this is drift.

Median latency moved by 3.3% or less in every mode, except Java. Java's median jumps between about 56, 63 and 71 ms by itself, with no profiler too (70.7 ms in one round), so its +12% is not the profiler. Node.js's slowest 1% of requests (p99) varies between rounds by more than any mode's effect.

What the profilers used, in % of one core (`docker stats` every 5 s during the load):

| | CPU, median | CPU, highest | Memory |
|---|---|---|---|
| Parca agent | 7 to 11% (was 5%) | 38 to 91% | 518 to 551 MiB (was 340 to 365) |
| Prioby collector, defaults | 1.5% (was 1.1%) | 117% | 232 MiB (was 211) |
| Prioby collector, every probe | 4.1% (was 2.3%) | 96% | 384 MiB (was 291) |
| Parca server | about 1% | 70 to 126% | about 1.7 GiB |

The collector's highest values are in the first 5-second sample after each start (it reads every process's binaries and maps once). Under the steady load it stays at a few percent.

These are 30-second runs. Running for days uses more memory: the lab collector (`-fsync -net -in -gc`, about 37 containers, many short-lived processes and Go builds) used 440 to 550 MiB after 20 hours, still rising while containers and builds started. It evicts the data of processes and binaries that are gone, so this is not shown to be a leak, but it was not watched long enough to see where it levels off. Leave room above that in memory limits. The Parca server peaks far higher than the table's 1.7 GiB while the page queries it ([install](install.md#parcas-memory-and-retention)).

The eBPF programs' own run time across the host (`kernel.bpf_stats_enabled`, the same load, 20 s; measured 2026-12-19, not repeated on 2026-12-20):

| | Python app under load | Go app | Node.js app | Java app |
|---|---|---|---|---|
| Parca agent | 6.0 to 6.4 ms/s | 3.5 | 3.4 | 3.0 |
| Prioby, defaults | 14 ms/s (was 41) | 9 (was 21) | | |
| Prioby, every probe | 48 ms/s (was 160) | 31 (was 103) | 33 (was 96) | 26 (was 80) |

Raw results: `lab/tool-matrix/results/overhead-2026-12-20T04-30-58-848Z.json` (and `…2026-12-19T01-28-13-453Z.json`).

### Why the numbers are what they are

**Why it is cheap.** The collector times every event in the kernel, which costs well under a microsecond each, but it does not walk a stack for every event. Stacks are walked to a budget: about 2 per second per CPU per kind of event, like the agent's 19 Hz sampling ([exact totals, sampled stacks](#exact-totals-sampled-stacks)). Before 2026-12-19 every event walked its stack, and the cost with every probe on was up to 7% of an app's requests. `fsync` calls kept walking every stack until after v1.1.0 (about 12 µs in the app's thread after each call returned: on a database host doing thousands of commits a second, a real share of each commit); they follow the budget now. The rest of that cut: Go's idle futex waits are told apart in the kernel instead of after a stack walk, futex probes sit on the wait functions only (not on every wake), the run-queue probe reads the kernel's own `run_delay` at each switch instead of hooking every wakeup, and the collector reads its ring buffers in batches.

**Why every probe costs more than the defaults.** The defaults time network rounds and `fsync` calls: tens to thousands a second on the test apps. Their probes still run on every socket send and receive and every futex wake on the host, which is cheap but not free ([below](#what-the-default-probes-cost-per-event)). The optional probes fire on far more frequent events: every context switch (`-runq`), every futex wait (`-lock`), every `read` and `write` on any file descriptor (`-fileio`), every Go channel and mutex park (`-chan`, `-lock`). Each costs about 0.1 to 0.35 µs ([per call, per probe](#per-call-per-probe)), and sampling cannot remove that part: the event has to be timed to be counted. This is why none of them is on by default.

**Why Python is the one app that shows it.** The Python test app is a threaded server (`ThreadingHTTPServer`, one thread per request); under load its threads hand the interpreter lock (GIL) to each other all the time. Each hand-off is a futex wait and wake, and each request also reads and writes its sockets. So `-lock` and `-fileio` fire many more times per request in Python than in the other three apps. The eBPF run time agrees: 48 ms/s for the Python app with every probe, against 26 to 33 for the others.

**Why the collector and the agent use more than on 2026-12-19.** Both keep maps, symbols and stacks per process on the host, so both grow with what else runs there; about 40 containers ran during this test, and the page listed 77 to 80 apps. The agent, which Prioby did not change, grew by more (memory +50%) than the collector (+10% with the defaults), so most of the growth is most likely the host, not the collector. The collector's v1.1.0 additions (pod labels, more counters, a per-process walk budget) are in this measurement.

**What to expect on your host.** With the defaults, Prioby costs your apps about what the Parca agent already costs: around 1 to 3% of throughput on an app pinned to one CPU, within the noise of this test. With every probe on, expect a few percent more on apps with many lock hand-offs or small reads and writes (Python above all). Turn an optional probe on while you look for a problem, then off.

### Per call, per probe

Measured on Docker Desktop (Linux 7.0, arm64, 15 CPUs) with the live demo running, collector built from this repository. Per call: a benchmark pinned to one CPU, minimum of 5 runs, without and with each flag. Per host: the eBPF programs' own run time (`kernel.bpf_stats_enabled`, which adds clock reads of its own, so these are upper bounds) over 60 s, at two levels of the demo's load.

The stacks walked and the last column were measured on 2026-12-18, before the walk budget: each of the three now walks about 2 stacks per second per CPU at most ([exact totals, sampled stacks](#exact-totals-sampled-stacks)), and Go's idle futex waits are told apart without a walk. The cost on each call is the probes' own and has not changed.

| Flag | Cost on each call | Stacks walked (2026-12-18) | On this host (2026-12-18) |
|---|---|---|---|
| `-lock` | about +0.35 µs per futex wait (a wait and wake round trip between two threads: 1.0 → 1.35 µs) | every wait of 100 µs or longer, about 12 µs each, in the waiting thread as it wakes; 3,100 to 6,700 per second here, almost all idle threads (Go's idle threads above all: walked, then dropped) | 4 to 10% of one CPU |
| `-fileio` | about +0.27 µs per `read`/`write` call on **any** file descriptor, sockets and pipes included (the return probe fires for all of them): a cached 4 KiB `pread` 0.31 → 0.59 µs, `pwrite` 0.38 → 0.66 µs | reads and writes of 100 µs or longer: 15 to 200 per second here | 0.4 to 1.6% of one CPU |
| `-runq` | about +0.1 µs per pipe round trip between two threads (two wakeups, two switches: 2.0 → 2.1 µs) | waits of 1 ms or longer: 57 to 550 per second here | about 2% of one CPU at 13,000 wakeups a second |

The collector process itself used 3 to 6% of one CPU with all three on. None of the three is on by default: each costs more than `-fsync` and `-net` on a busy host. Turn one on while you look for a problem.

### What the default probes cost per event

Estimated from the code and from the closest measured probes above; **not measured yet**. `-net` hooks the kernel's TCP and UDP send and receive functions and `futex_wake_mark`, so its programs run on every socket send and receive and every futex wake on the host, by any process, not only on the apps' calls to databases and services. Each program first checks what it already knows (the collector itself, a socket with no round open, a server's socket, a UDP port other than 53, a thread with no round) and leaves after at most one or two map lookups. What remains is the probe's own cost, which sampling cannot remove:

| Event | Probes on it | Cost per event (estimate) |
|---|---|---|
| TCP send (`tcp_sendmsg`) | entry | 0.1 to 0.15 µs |
| TCP receive (`tcp_recvmsg`) | entry and return | 0.25 to 0.3 µs, like `-fileio`'s return probe (+0.27 µs, measured) |
| UDP send, UDP receive | entry; entry and return | 0.1 µs; 0.25 to 0.3 µs |
| Futex wake (`futex_wake_mark`, kernel 5.16+) | entry | about 0.1 µs |
| With `-in`: TCP receive and send again | a second entry and return probe | +0.25 to 0.3 µs a receive, +0.1 µs a send |
| `-fsync`: one `fsync` | entry and return | under 0.5 µs, plus about 12 µs for the few walked (the budget) |

A request and its reply over TCP cost about 0.4 µs. An app making a few thousand calls a second loses well under 0.1% of a core. A single-threaded server answering 100,000 small requests a second (Redis, memcached) could lose 3 to 6% of its throughput, about twice that with `-in`. The test apps above make a few hundred calls a second and cannot show this; a socket ping-pong pinned to one CPU, with and without `-net`, would measure it.

### Memory of the collector

The collector keeps maps and symbols for every process on the host, like the agent, so its memory grows with what runs there: 232 MiB with the defaults just after a start on the 15-CPU test host; 470 to 540 MiB after 11 hours there with `-fsync -net -in -gc`, before the changes below. These parts grow with the CPU count, all charged to the collector's memory limit (sizes from the code, not re-measured):

- the profiler's stack buffer: 8 stacks a second per CPU at the largest stack size (26 KiB), rounded up to a power of two: 4 MiB at 15 CPUs, 64 MiB at 192 (with `-ruby-cpu`, 19 a second: twice that);
- the tables of calls in flight (threads inside an `fsync`, a lock wait or a read, open network rounds and requests): 256 entries per CPU each, never fewer than before (16,384; 65,536 for rounds), so a busy big host does not lose calls from them;
- the per-CPU sums of the waits not walked (`-fsync`, `-lock`, `-fileio`, `-runq`) and of `-calls`: about 4 MiB each at most (16,384 processes up to 16 CPUs, fewer above, never under 4,096).

So each CPU beyond 16 adds about 0.5 MiB. Under a container memory limit (cgroup v2) the collector also holds its Go heap to 3/4 of the limit (unless `GOMEMLIMIT` is set), so it collects garbage harder near the limit instead of being killed.

**Kubernetes API.** The pod list it reads for container labels comes from the API server's cache (`resourceVersion=0`); a container no pod lists (Docker in Docker, a CI job) is asked for again after 15 s, then twice as long each time, up to every 10 minutes, instead of every 15 s.

Measured against the apps' own timers (the demo store's buttons and two small test programs, each run for 30 s with all three flags on):

| What | The app's own count | Prioby |
|---|---|---|
| File reads: 1 MiB `O_DIRECT` reads in Go (`readPage`, store's reads button) | 168,740 reads, 51.97 s | 168,740 reads, 51.04 s (98.2%) under `readPage` |
| Lock waits: 8 Ruby threads on one `Mutex`, held 2 ms each (`lock_stock`) | 10,801 waits, 209.2 s | 10,688 waits (99.0%), 203.6 s (97.3%) under `lock_stock` → `Thread::Mutex#lock` |
| Lock waits: 16 goroutines on one Go `sync.Mutex` (`lockStock`, store's locks button), before `lock="go-mutex"` | 10,542 waits, 450.1 s | none (Go parks the goroutine, see above) |
| Run-queue delay: a Go process on a CPU shared with 3 busy loops (`SCHED_IDLE`) | 11.81 s (the kernel's own `schedstat` run-queue time of its threads) | 11.06 s (93.7%); the rest is waits after preemption, not counted |

Go waits (`-lock -chan -gc`), a Go 1.26 test program that times each wait itself, 60 s, two runs (the second shown; the first agreed within 0.1 points, GC within 3 points). Docker Desktop, kernel 7.0, arm64:

| What | The program's own count | Prioby |
|---|---|---|
| `sync.Mutex`: 4 goroutines, held 5 ms each (`mutexWorker`) | 10,666 waits, 179.93 s | 10,665 waits, 179.61 s (99.8%), `lock="go-mutex"` |
| `RWMutex` readers behind a writer holding 10 ms of every 20 (`rwReader`) | 18,818 `RLock` calls, 50.88 s | 5,633 waits (the calls that slept), 50.78 s (99.8%) |
| Channel receive, a value every 20 ms (`chanConsumer`) | 2,989 waits, 60.22 s | 60.19 s (99.96%) |
| Channel send, drained every 30 ms (`chanSender`) | 1,994 waits, 60.22 s | 60.20 s (99.97%) |
| `select` on two channels, fed every 25 ms (`selectWaiter`) | 2,390 waits, 60.22 s | 60.20 s (99.96%) |
| 8 idle workers, one job every 100 ms (`idleWorker`) | 608 waits, 481.77 s | 481.76 s (100.0%) |
| GC stop-the-world pauses (about 63 GCs a second) | 3,800 GCs; `gctrace` pause clocks 599.2 ms; `MemStats.PauseTotalNs` 563.8 ms | 7,600 pauses (2 per GC), 677.1 ms: +13% over `gctrace`, about 10 µs per pause (first run: +16%, 5.5 µs) |
| Futex waits of the same program (`lock="futex"`), 100 s | 69,941 waits, 211.0 s before the idle filter | 16,985 waits, 0.74 s (0.62 s of it waits under 100 µs; the rest `runtime.lock2`) |
| Python `threading.Lock`, the app started 75 s after the collector (`python:3.12-slim`, `3.13-slim`) | | before the libc fix: 0 of 28.5 s under `wait_for_lock`; after: 37.83 of 37.83 s (3.12) and 37.91 of 37.91 s (3.13) |

## Memory

| Language | Type | Meaning |
|---|---|---|
| Node.js, Python, Ruby | `inuse_space` | bytes still alive, by the function that allocated them |
| Java, .NET | `alloc_space` | bytes allocated in the window (the allocation rate), alive or not |

Live memory is a snapshot: compare the shares of functions, not the sum over a time range. Details per language: [docs/sdk/](sdk/README.md#what-memory-means-in-each-language).

## Series per window

`prioby_net` writes one series per process, port, kind, end and `le` bucket that had a call: a function whose calls all take about the same time adds one or two series. Measured on Docker Desktop with the demo apps: 394 series per window without `le`, 503 with it (+28%). `prioby_slow` adds at most `-slow` (default 1) per process; at 5, it added 87 per window there.

## Time windows

The collector writes every 10 seconds, stamped with the start of those 10 seconds. A time range on the Prioby page or in the compare script includes whole 10-second blocks, so very short ranges are rough, and two ranges less than 10 seconds apart can share a block.
