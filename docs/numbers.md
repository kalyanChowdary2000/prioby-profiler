# Understanding the numbers

## Profile types

| Profile type | Written by | One sample is | Value types |
|---|---|---|---|
| `prioby_net` | collector (`-net`) | one outgoing TCP round: the app sends, then the time until the last reply arrives. Also one TCP connect, and one DNS lookup ([labels](#kinds-and-failed-calls)) | `net_wait` (nanoseconds), `calls` (count) |
| `prioby_slow` | collector (`-net`) | one of the 5 slowest network calls of a process in a 10-second window, with its start time ([below](#slowest-calls)) | `net_wait` (nanoseconds), `calls` (count) |
| `prioby_fsync` | collector (`-fsync`) | one `fsync`, `fdatasync` or `msync` | `fsync_wait` (nanoseconds), `calls` (count) |
| `prioby_lock` | collector (`-lock`) | one futex wait: a thread blocked on a lock, condition variable or semaphore until it is woken | `lock_wait` (nanoseconds), `calls` (count) |
| `prioby_fileio` | collector (`-fileio`) | one read or write call on a regular file; label `op` = `read` or `write` | `fileio_wait` (nanoseconds), `calls` (count) |
| `prioby_in` | collector (`-in`) | one incoming HTTP/1.x request on a server socket, from the read that brought its first bytes to the last write of its response; labels `route`, `status`, `port`, `le` ([below](#what-a-call-is)) | `request_time` (nanoseconds), `requests` (count) |
| `prioby_runq` | collector (`-runq`) | one wait for a CPU: from a thread's wakeup until it runs | `runq_wait` (nanoseconds), `calls` (count) |
| `prioby_calls` | collector (`-calls`) | calls of a function you named | `calls` (count) |
| `prioby_async` | SDKs | one async database or HTTP call, from its start to its end, under the function that started it | `async_wait` (nanoseconds), `calls` (count) |
| `prioby_memory` | SDKs | the runtime's own memory sample | `inuse_space` (live bytes) or `alloc_space` (allocated bytes) |
| `prioby_ping` | collector (`-ping`) | the health check's tiny test profile; ignore it | |
| `parca_agent` … | stock Parca agent | CPU samples, and off-CPU (wall-clock) samples | |

Every type starts with `prioby_`. Collectors built before 0.1.0 wrote the first two as `fireweave_net` and `fireweave_fsync`; data stored under those names stays under them.

## Exact, not sampled

Prioby times every network round and every `fsync`. Lock waits, file reads and writes and run-queue waits are timed every one too, but only the long ones get a stack: those shorter than 100 µs (`-lock`, `-fileio`) or 1 ms (`-runq`) are added per process under one frame, `[waits under 100µs, not unwound]`, because walking the stack would cost more than the wait ([overhead](#overhead)). Their time and count are in every total; only the function is missing. Its numbers are totals: 1,000 database queries of 30 ms each show as about 30 s, and the `calls` value shows 1,000. Divide the two for the time per call (the compare script does this).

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
  - **Idle threads are waits too.** A thread pool's worker waiting for work, Go's idle threads (`runtime.findRunnable`, `runtime.stopm`) and the main thread in `join` all show up, under runtime frames; the Prioby page scopes an app to its own code, so they stay out of its functions.
  - **Go:** `sync.Mutex`, channels and `WaitGroup` park the goroutine, not the thread, so they make no futex wait: a Go function waiting for a mutex does not appear (the demo store's locks button: 450 s of waits in `lockStock`, none of it in `prioby_lock`). Go's own mutex and block profiles show them. What does show is contention on the Go runtime's internal locks, and Go's idle threads.
  - **Python:** the waits are timed and counted per app, but in our test (`threading.Lock`, `python:3.12-slim` and `3.13-slim`) the stack kept native frames only; `fsync` in the same image was named.
- **`prioby_fileio`**: one `read`, `pread64`, `readv`, `preadv` (`op="read"`) or `write`, `pwrite64`, `writev`, `pwritev` (`op="write"`) on a regular file, from the call to its return. Sockets, pipes and terminals are not regular files and are skipped, and so are the kernel's own files (`/proc`, `/sys`, cgroups, tracing). A read served from the page cache is a microsecond or two; a slow one waited for the disk. Not seen: `io_uring`, `mmap`ed files (page faults), `sendfile` and `splice`. A write usually only copies into the page cache: the disk wait is in `fsync` (`prioby_fsync`) or in the kernel's own flusher.
- **`prioby_runq`**: one wait for a CPU, from the thread's wakeup (`sched_wakeup`, `sched_wakeup_new`) until it runs, charged to the stack it resumes in. A thread that was preempted while running and waits to run again is not counted (it had no wakeup): on a busy CPU that part is missing (6% of the kernel's own run-queue time in our test). In Go, a goroutine woken by a channel or a timer resumes on a thread that was idle in the scheduler, so the wait shows under `runtime.findRunnable`, not under your function; a blocking system call made from your function is charged to it.
- **`prioby_calls`**: one entry into the function.
- **`prioby_async`**: one call of a hooked library function (a `pg` query, a `fetch`).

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

Per process and 10-second window, the collector keeps its 5 slowest network calls of any kind (rounds, connects, DNS, gRPC) and writes each as its own `prioby_slow` series: one sample, its stack, and the labels `start` (unix nanoseconds), `duration` (nanoseconds), `dport`, and `phase`, `proto`, `reply` as above. List them with one series query (`sumBy start,duration,dport,phase,proto,reply`); a call's stack is one merge with its `start="<value>"`. The value adds up like `prioby_net`, but only over the calls that were kept.

## Per function, per port

A network wait is charged to the stack that sent the request: the function at the top of your code in that stack is the function that waited. The `dport` label is where it went (5432 Postgres, 443 HTTPS, your service's port). When the function cannot be found (Go HTTP clients and Node.js without the SDK send from a background routine), the wait still appears with its `dport`, under the runtime's own functions: you get the time per app and port, not per function ([support](support.md)).

## Overhead

Measured on Docker Desktop (Linux 7.0, arm64, 15 CPUs) with the live demo running, collector built from this repository. Per call: a benchmark pinned to one CPU, minimum of 5 runs, without and with each flag. Per host: the eBPF programs' own run time (`kernel.bpf_stats_enabled`, which adds clock reads of its own, so these are upper bounds) over 60 s, at two levels of the demo's load.

| Flag | Cost on each call | Stacks walked | On this host |
|---|---|---|---|
| `-lock` | about +0.35 µs per futex wait (a wait and wake round trip between two threads: 1.0 → 1.35 µs) | every wait of 100 µs or longer, about 12 µs each, in the waiting thread as it wakes; 3,100 to 6,700 per second here, almost all idle threads (Go's idle threads above all) | 4 to 10% of one CPU |
| `-fileio` | about +0.27 µs per `read`/`write` call on **any** file descriptor, sockets and pipes included (the return probe fires for all of them): a cached 4 KiB `pread` 0.31 → 0.59 µs, `pwrite` 0.38 → 0.66 µs | reads and writes of 100 µs or longer: 15 to 200 per second here | 0.4 to 1.6% of one CPU |
| `-runq` | about +0.1 µs per pipe round trip between two threads (two wakeups, two switches: 2.0 → 2.1 µs) | waits of 1 ms or longer: 57 to 550 per second here | about 2% of one CPU at 13,000 wakeups a second |

The collector process itself used 3 to 6% of one CPU with all three on. None of the three is on by default: each costs more than `-fsync` and `-net` on a busy host. Turn one on while you look for a problem.

Measured against the apps' own timers (the demo store's buttons and two small test programs, each run for 30 s with all three flags on):

| What | The app's own count | Prioby |
|---|---|---|
| File reads: 1 MiB `O_DIRECT` reads in Go (`readPage`, store's reads button) | 168,740 reads, 51.97 s | 168,740 reads, 51.04 s (98.2%) under `readPage` |
| Lock waits: 8 Ruby threads on one `Mutex`, held 2 ms each (`lock_stock`) | 10,801 waits, 209.2 s | 10,688 waits (99.0%), 203.6 s (97.3%) under `lock_stock` → `Thread::Mutex#lock` |
| Lock waits: 16 goroutines on one Go `sync.Mutex` (`lockStock`, store's locks button) | 10,542 waits, 450.1 s | none (Go parks the goroutine, see above) |
| Run-queue delay: a Go process on a CPU shared with 3 busy loops (`SCHED_IDLE`) | 11.81 s (the kernel's own `schedstat` run-queue time of its threads) | 11.06 s (93.7%); the rest is waits after preemption, not counted |

## Memory

| Language | Type | Meaning |
|---|---|---|
| Node.js, Python, Ruby | `inuse_space` | bytes still alive, by the function that allocated them |
| Java, .NET | `alloc_space` | bytes allocated in the window (the allocation rate), alive or not |

Live memory is a snapshot: compare the shares of functions, not the sum over a time range. Details per language: [docs/sdk/](sdk/README.md#what-memory-means-in-each-language).

## Series per window

`prioby_net` writes one series per process, port, kind, end and `le` bucket that had a call: a function whose calls all take about the same time adds one or two series. Measured on Docker Desktop with the demo apps: 394 series per window without `le`, 503 with it (+28%). `prioby_slow` adds at most 5 per process (87 per window there).

## Time windows

The collector writes every 10 seconds, stamped with the start of those 10 seconds. A time range on the Prioby page or in the compare script includes whole 10-second blocks, so very short ranges are rough, and two ranges less than 10 seconds apart can share a block.
