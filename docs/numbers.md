# Understanding the numbers

What Prioby measures, what is exact, what is an estimate, and what it does not time.

| Number | Exact or an estimate |
|---|---|
| Calls and waiting time of an app, per port and kind | exact: every call is counted and timed. What was lost is counted too ([what can be missing](#what-can-be-missing)) |
| Calls and waiting time of a function that is the only one to send a kind of request | exact |
| The split between functions that send the same kind of request | an estimate ([how close](#exact-totals-sampled-stacks)) |
| CPU per function | an estimate from about 19 samples a second on each CPU: small numbers are rough ([how close](#what-a-call-is)) |
| p50, p95 and p99 | to within a factor of 2 ([buckets](#latency-distribution)) |
| HTTP/2, WebSocket, message queues, connections that several calls share at a time (Lettuce, ioredis, Cassandra, Kafka) | not timed from outside, and listed as such ([what is not timed](#what-is-not-timed)) |

How exact the times are, measured against programs that count and time their own calls: the counts agree to within 0.1%, or to one call where a program made few; the time per call to within 0.4 ms. Most of that difference is the program's own work around the call, which its clock includes and Prioby does not. From the end-to-end test of 2026-12-25 ([scenario S17](../tests/e2e/README.md), Linux 7.0 on arm64, 60 s):

| What the program did | Its own count and clock | Prioby |
|---|---|---|
| quick calls | 1,198 calls, 20.26 ms each | 1,198 calls, 20.17 ms |
| calls that take 2 seconds | 7 calls, 2,000.35 ms | 6 calls, 2,000.24 ms |
| uploads of 1 MB | 300 calls, 30.45 ms | 300 calls, 30.37 ms |
| replies that come in ten pieces | 40 calls, 1,001.45 ms | 40 calls, 1,001.37 ms |
| HTTPS | 18 calls, 16.15 ms | 18 calls, 15.77 ms |
| connections that are refused | 60, 0.33 ms | 60, 0.03 ms |
| a neighbour that calls as fast as it can | 1,065,107 calls, 0.22 ms | 1,064,443 calls, 0.15 ms |

## Profile types

| Profile type | Written by | One sample is | Value types |
|---|---|---|---|
| `prioby_net` | collector (`-net`) | one call to a database or service: from the first byte of the request to the last byte of its reply. Also one TCP connect, and one DNS lookup ([labels](#kinds-and-failed-calls)) | `net_wait` (nanoseconds), `calls` (count) |
| `prioby_slow` | collector (`-net`) | the slowest network call of a program in a container in a 10-second window (`-slow N`: the N slowest), with its start time ([below](#slowest-calls)) | `net_wait` (nanoseconds), `calls` (count) |
| `prioby_fsync` | collector (`-fsync`) | one `fsync`, `fdatasync` or `msync` | `fsync_wait` (nanoseconds), `calls` (count) |
| `prioby_lock` | collector (`-lock`) | one futex wait: a thread blocked on a lock, condition variable or semaphore until it is woken (label `lock="futex"`); or one Go `sync.Mutex`/`RWMutex` wait of a goroutine (`lock="go-mutex"`, kernel 6.6+) | `lock_wait` (nanoseconds), `calls` (count) |
| `prioby_chan` | collector (`-chan`, kernel 6.6+) | one Go channel wait: a goroutine blocked in a send, a receive or a `select` until it can go on | `chan_wait` (nanoseconds), `calls` (count) |
| `prioby_gc` | collector (`-gc`, kernel 6.6+, Go 1.21+) | one Go GC stop-the-world pause of a process, under the single frame `[GC stop-the-world]`. Container runtimes and node agents (containerd and its shims, `dockerd`, `docker-proxy`, `kubelet`, `k3s`, `runc`) are not probed for this or any other Go call or wait | `gc_pause` (nanoseconds), `pauses` (count) |
| `prioby_fileio` | collector (`-fileio`) | one read or write call on a regular file; label `op` = `read` or `write` | `fileio_wait` (nanoseconds), `calls` (count) |
| `prioby_in` | collector (`-in`) | one incoming HTTP/1.x request on a server socket, from the read that brought its first bytes to the last write of its response; labels `route`, `status`, `port`, `le` ([below](#what-a-call-is)) | `request_time` (nanoseconds), `requests` (count) |
| `prioby_runq` | collector (`-runq`) | one wait for a CPU: from when a thread could run until it runs | `runq_wait` (nanoseconds), `calls` (count) |
| `prioby_offcpu` | collector (`-off-cpu`) | one wait that took a thread off its CPU, whatever for; idle threads show their whole idle time | `offcpu_wait` (nanoseconds), `calls` (count) |
| `prioby_calls` | collector (`-calls`) | calls of a function you named | `calls` (count) |
| `prioby_async` | SDKs | one async database or HTTP call, from its start to its end, under the function that started it | `async_wait` (nanoseconds), `calls` (count) |
| `prioby_memory` | SDKs | the runtime's own memory sample | `inuse_space` (live bytes, Node), `alloc_space` (allocated bytes, Java, .NET with `PRIOBY_MEMORY=1`) or `window_inuse_space` (Python, Ruby: bytes allocated during 0.2 s of every upload interval and still alive at its end) |
| `prioby_cpu` | Node SDK under Bun (without it, Bun's functions are in `parca_agent`) | one 52.6 ms sample (19 Hz) of a JavaScript stack, from JavaScriptCore's own sampler ([below](#what-a-call-is)) | `samples` (count), `cpu` (nanoseconds) |
| `prioby_start` | collector | a program in a container started and still ran 3 seconds later: a deploy, a restart, a reload of `bun --watch`. The page's [Compare](ui.md#compare) finds restarts with it | `starts` (count) |
| `prioby_ping` | collector (`-ping`) | the health check's tiny test profile; ignore it | |
| `parca_agent` | collector (`-cpu`), or a Parca agent of your own | one CPU sample of any process, about 19 a second on each busy CPU. The type has the name that the stock Parca agent uses, so the page reads either of the two | `samples` (count) |

## Exact totals, sampled stacks

Prioby times and counts every network call, every `fsync`, every incoming request, every Go call and wait and, with their flags, every lock wait, file read and write and wait for a CPU. Its numbers are totals: 1,000 database queries of 30 ms each show as about 30 s, and the `calls` value shows 1,000. Divide the two for the time per call.

To say which function made a call, the collector reads the stack of the calling thread. That costs far more than timing the call, so on a busy host it reads only some: about 2 a second per CPU for each kind of event. On a quiet host nearly every event has its stack.

- **Network calls and incoming requests** are grouped by what they look like: the same process and port, and the same statement, command or route without its values. In each period the first call of a group is read, and four to eight more picked at random. The period follows the load, from a fraction of a second to about a minute. So a rare call keeps its function however busy its neighbours are, and no call gets the function of one that looks different.
- **Waits and Go calls** are picked by their length: a long one always, a short one by chance. Until a process has had its first stack in a period of about 10 seconds its chance is 16 times as high, so an app with few, short waits has its functions too, also beside very busy ones.
- **The time and count of what was not read** are shared out over the stacks that were read in the same group, and for waits over those of the same process that took about as long (up to four times), so that a function with a few long waits gets nothing of another one's many short ones. When none was read in these 10 seconds, all of it goes to one stack of the last minutes; when there are several, they take turns. For waits that is one about as long, or else one of the next length on either side.

Totals stay exact this way, and so does a function that alone sends a kind of request. When two functions send the same one, the split between them is an estimate: with N stacks read, a function that makes the share p of the calls is typically shown within √(p(1−p)/N) of it. With 100 stacks and a share of 30% that is about 5 points. Over HTTPS the text is hidden, so all calls of a process to one server name look alike. A process that sends more than 16 new kinds of request to one port in a period has the others in one group.

Time without any stack to share it with is shown under one frame, `[not unwound]`: for example the first calls of a program that has just started, before the collector has read it. Go calls and waits, and what `-calls` counts, are found inside the program: in a program file that Prioby has not seen in the last 10 minutes they count from about 3 seconds after its start. A file that does not belong to root and is not part of a container's image is probed anew at every start: its Go calls count from about 25 milliseconds after that, and what `-calls` counts from about 3 seconds.

### What can be missing

The collector counts what it loses: `/status` and the page's **Health** say so when over 1% of the waits and calls of the last minute are missing.

| Why | Counter | How much |
|---|---|---|
| More threads are inside the same kernel function at once than its return probe has room for: 4,096, or 2 per CPU (at least 10) where Prioby may not write to tracefs, as under Docker's AppArmor profile on Ubuntu and Debian (`-check` says so) | `prioby_waits_lost_total` (`-fsync`, `-lock`, `-fileio`) | none on a normal host with the room for 4,096 |
| A ring buffer was full (network calls, incoming requests, Go calls and waits) | `prioby_ring_lost_total` | 0 in the lab |
| The kernel skipped a probe because another eBPF program was running on that CPU (kernels with full preemption, under full load) | `prioby_probe_skipped_total` | 0.9% of the runs with 256 busy threads on 4 CPUs, kernel 7.0 |
| The collector was not running, or Parca was away for longer than the kept windows (5 minutes by default) | `prioby_windows_dropped_total` | [install](install.md#flags) |

### What is not timed

On some connections many calls are on their way at once, or none gets an answer. Timing them from outside would give wrong numbers, so Prioby leaves them out and lists them: on the page under **Health**, "Connections that are not timed", and in the page's API with a short word for the reason:

| `why` | The connection carries | What you can do |
|---|---|---|
| `http2` | HTTP/2, seen in clear text or offered when a TLS connection opens. gRPC uses it, and so do many HTTPS clients: `curl` and Java's `HttpClient` by default | Go: nothing, its gRPC and HTTP calls are timed inside the program (kernel 6.6+). Other languages: the [SDK](sdk/README.md), where it hooks the client library |
| `messages` | WebSocket, AMQP (RabbitMQ), NATS or MQTT in clear text; inside TLS the last three, known by their ports 5671, 4222 and 8883 | read the queue's own metrics |
| `overlap` | several calls at once: the client sends a request while others on the same connection still wait. Lettuce (Spring Boot's Redis client), ioredis, node-redis, StackExchange.Redis and the clients of Cassandra and Kafka do so when the app makes calls at the same time. Which reply belongs to which call cannot be seen from outside | the [SDK](sdk/README.md), where it hooks the client library (ioredis, node-redis, `redis.asyncio`); a client with a pool of connections; or the server's own metrics |
| `one-way` | messages that get no reply, such as logs | nothing: the app does not wait for them |
| `opened-before` | TLS that was open before the collector started, so it may be HTTP/2. Not to the usual ports of databases (5432, 6432, 3306, 1433, 6379, 6380, 27017): those are timed | nothing, its next connection is timed. Restart an app that keeps its connections for days |

The page's own data has them all, under `collectors[].untimed` (`comm`, `containerId`, `container`, `workload`, `namespace`, `pid`, `port`, `why`, `connections`):

```sh
curl -s http://localhost:7171/api/hosts
```

Left out without a mention: the server's side of a connection (for incoming HTTP requests there is `-in`), calls to the Parca server, and requests that the kernel itself encrypts (kernel TLS) or sends over Multipath TCP: of those only the connect and the handshake show.

Timed though it should not be: a WebSocket inside TLS (`wss://`), and a message queue inside TLS on another port than those above. From outside they look like slow replies: each message that the app sends shows as a call that lasts until its next one, so an app that only listens seems to wait all the time.

## What a "call" is

- **`prioby_net`**: one request and its reply on a TCP connection, timed on the client's own socket: from the first byte that the app sends to the last byte of the reply that it reads. Every kernel from 5.10 on is timed the same way. A query that streams a large result is one call until its last byte. A query in a transaction of its own, as many Python drivers send it, is three: `BEGIN`, the query and `COMMIT`.
  - **When a call ends** is known once the next request starts, the connection closes, or it has been silent for 5 s. The silence is not part of the call.
  - **Pauses.** A reply may pause. What comes after more than 4 s of silence belongs to it only when it is more than 512 bytes (less is a server's goodbye). A reply that goes on after a fourth such pause is a subscription, and its call ended with the first answer. An event stream that sends more often than every 4 s is one call until it ends, and all of its time is then in the 10-second window in which it ended: hours of waiting at once, for example at a deploy.
  - **Messages that nobody asked for:** a PostgreSQL notification (`LISTEN`), or the message that a Redis server sends to a client-side cache. When the app reads one within 4 s of a reply, it counts as more of that reply, and the call shows too long, by the time until the message. From outside the two look the same. When many of them cross a request on the network (more than 3 for a hundred calls), the connection is listed as `overlap`. Calls are exact on a connection that does not also listen.
  - **Several requests sent at once**, without waiting for the replies (a Redis pipeline), are one call: the time is right, the count is of waits, not of commands.
  - **Calls that overlap on a shared connection** (a request goes out while another one still waits) are one call too, from the first request to the last reply: the time is how long at least one of them waited, the count is of waits. Where Prioby cannot tell which replies came for the earlier requests, three times in a hundred calls or many times in a row, it stops timing the connection and lists it as [`overlap`](#what-is-not-timed); a few calls before that can show too short. Redis, Cassandra and Kafka in clear text are known by their requests. In other protocols and inside TLS, only a reply that the server sent before it had the newest request gives an overlap away. So behind a server that is close by but slow to answer it can stay unseen, and calls show too short.
  - **An upload that the server refuses early** (401 or 413, before it has read all of it) is one call, until that answer. What the client still sends after it is in no call. Inside TLS it cannot be seen that this is no new request: if the next request comes within a second, its call shows too long, by the time since then.
  - **An upload with `Expect: 100-continue`** counts as two calls, and so does a PostgreSQL `COPY … FROM STDIN`: the server's word that the data may come, then the data with the wait until the server has them.
  - **HTTPS (HTTP/1.1)** and other TLS connections: the first call is the handshake, from the ClientHello to the server's reply, under the function that connected. Each request after it is a call, as without TLS.
  - **Go `net/http` clients** (kernel 6.6+) are timed inside the program instead, HTTP/2 included: one call is one `http.Client` request, from `net/http.(*Transport).roundTrip` to the response headers, under the function that made it (`proto="http"`, `dport` from the URL). A call made inside another one, such as the token that an `http.RoundTripper` of yours fetches first, is a call of its own, and its time is not in the outer one's.
  - **Go gRPC clients** (kernel 6.6+): one call is one unary call (`proto="grpc"`), or one wait for the next message of a stream (`proto="grpc-stream"`), under the function that made it, without a `dport`.
  - **Hand-off threads:** StackExchange.Redis (.NET) sends from a thread of its own. Its calls show under the thread that woke it, then a `[handed off to another thread]` frame, then the sending thread's stack.
- **`prioby_in`** (`-in`, off by default): one HTTP/1.x request to a server in any language, without a code change: from the read that brought the request line to the last response write before the connection's next request, its close, or one second without a write (a stream that pauses for longer is counted up to its first such pause). A file sent with `sendfile` is part of its response. Keep-alive connections give one sample per request; a pipelined request (read before the previous response started) is not counted. Labels: `route` is the method and path with the query dropped and ids normalised: a segment of digits, a UUID, 16 or more hex digits, an e-mail address or a token becomes `:id` (`GET /orders/:id`), and so do 8 or more letters and digits with two digits, or with a digit and a capital letter, in them (`x7k2m9q1`, but also `Q4Summary`); at most 100 routes per process, the rest are `other`. `status` is `2xx` … `5xx` (a `1xx` is not the answer: a WebSocket upgrade is not counted). `port` is the listening port; `le` is the bucket, like `prioby_net`. The stack is the one that wrote the response's first line. The handler is in it only when the handler itself sends the answer: Go's `net/http` sends a small answer after the handler has returned, and the stack then ends in `net/http.(*response).finishRequest`. Only requests are counted that got an `HTTP/1.x NNN` response line, so other protocols on a listening port never are.
  - **The server's time:** the time is what the server spent, not what the client waited: connection setup, the request's time on the network and the client reading the response are not in it (Python's `http.server` writes headers and body apart; the client then waited 47 ms for a 6 ms request, Nagle and delayed ACK).
  - **Not seen:** HTTPS (the bytes are encrypted), HTTP/2 and gRPC (one connection carries many requests at once).
  - **Measured** with v1.1.0 on arm64, kernel 7.0: 8,398 of 8,400 requests counted (Go `net/http`, Python `http.server`), and Go's mean time per route within 0.4 ms of the client's.
- **`prioby_fsync`**: one flush: an `fsync`, `fdatasync` or `msync`, or a write to a file opened with `O_SYNC`. The counts were exact in every lab language (Go: 2,184 of 2,185). An `fsync` in a container's own file system (overlayfs) flushes the file below it too: that is one call, not two.
- **`prioby_lock`**: one futex wait (`FUTEX_WAIT`, `WAIT_BITSET`, `LOCK_PI`, `LOCK_PI2`, `WAIT_REQUEUE_PI`, `futex_waitv`), from the call until the thread is woken: the blocking locks, condition variables and semaphores of C, C++, Rust, Java, .NET, Python and Ruby. Not counted: waits that ran out (a timed sleep, not a wait for a lock), and waits ended by a client library's writer thread (StackExchange.Redis): `prioby_net` already has that time, under the caller.
  - **Go's idle threads are left out.** A thread of the Go runtime with no goroutine to run sleeps on a futex. That is no contention, and it was 87% of all lock time on a busy test host. A futex wait of a Go program without any stack to share it with is left out too: it is nearly always such a sleep.
  - **Other runtimes' idle threads are still waits.** A thread pool's worker that waits for work, or a main thread in `join`, shows up under the runtime's frames (Java, .NET, Node.js, Python's gRPC). The Prioby page scopes an app to its own code, so they stay out of its functions; in Parca, filter on your function.
  - **Go `sync.Mutex` and `RWMutex`** (`lock="go-mutex"`, kernel 6.6+, Go 1.17+ amd64 / 1.18+ arm64): Go parks the goroutine, not the thread, so these make no futex wait. They are timed also where the kernel does not let `-lock` time futex waits. Prioby times the runtime functions the `sync` package calls only to sleep (`runtime_SemacquireMutex`, `runtime_SemacquireRWMutexR`, `runtime_SemacquireRWMutex`) per goroutine, under the waiting goroutine's stack. The spinning before the sleep (a few µs) is not counted; `sync.WaitGroup` and `sync.Cond` waits are not.
  - **Alpine images:** their C library (musl) comes without the tables that lead from a function to its caller, and without symbols. Prioby follows the library's machine code instead, so a wait shows the functions that led to it, with `[ld-musl-….so.1]` where the library is. That works for about nine tenths of the library's code; a CPU sample taken in the rest (number formatting, `iconv`, regular expressions) ends there.
- **`prioby_chan`** (`-chan`, kernel 6.6+): one wait of a goroutine inside `runtime.chansend`, `runtime.chanrecv` or `runtime.selectgo`, from its call to `runtime.gopark` until it runs again, under the goroutine's stack. Waits of the runtime's own goroutines are left out. **Idle goroutines dominate:** a worker blocked on its job channel waits the whole time it has no work, so worker pools, tickers and `select` loops show their idle time. A goroutine that never wakes is never counted: the time is written when the wait ends. Read it per function, not as a total.
- **`prioby_gc`** (`-gc`, kernel 6.6+, Go 1.21+): one stop-the-world pause, from `runtime.stopTheWorldWithSema` (reason GC sweep termination or mark termination: two pauses per GC cycle) to the return of `runtime.startTheWorldWithSema`, per process; stops for other reasons (`ReadMemStats`, goroutine profiles) are left out. The value includes stopping and restarting the threads, so it is a few µs above the pause clocks of `GODEBUG=gctrace=1`.
- **`prioby_fileio`**: one `read`, `pread64`, `readv`, `preadv` (`op="read"`) or `write`, `pwrite64`, `writev`, `pwritev` (`op="write"`) on a regular file, from the call to its return. Sockets, pipes and terminals are not regular files and are skipped, and so are the kernel's own files (`/proc`, `/sys`, cgroups, tracing). A read served from the page cache is a microsecond or two; a slow one waited for the disk. Not seen: `io_uring`, `mmap`ed files (page faults), `sendfile` and `splice`. A write usually only copies into the page cache: the disk wait is in `fsync` (`prioby_fsync`) or in the kernel's own flusher.
- **`prioby_runq`**: one wait for a CPU, from the moment the thread could run (a wakeup, or being preempted while running) until it runs, charged to the stack it resumes in. It is the kernel's own count (`run_delay` in `/proc/<tid>/schedstat`, kernels with `CONFIG_SCHED_INFO`), read as the thread runs: 99.4% of it in our test (a thread pinned with 3 busy loops). In Go, a goroutine woken by a channel or a timer resumes on a thread that was idle in the scheduler, so the wait shows under `runtime.findRunnable`, not under your function; a blocking system call made from your function is charged to it.
- **`prioby_calls`**: one call of the function.
- **`prioby_async`**: one call of a hooked library function (a `pg` query, a `fetch`).
- **`prioby_offcpu`** (`-off-cpu`): one wait that took a thread off its CPU, whatever the reason: a reply, a lock, a timer, an idle worker. Read it per function, not as a total: idle threads dominate.
- **`parca_agent`** (`-cpu`): one stack from each CPU that is busy at that moment, every 53.7 ms. `samples` × 53.7 ms is the CPU time. The period is not 1/19 s on purpose: work that repeats at a fixed rate (a timer, a load test) would come into step with it and be hit every time or never. Programs that did this (1 to 30 ms, 1 to 50 times a second, 1.4 to 3.6 s of CPU in a minute) showed 0.91 to 1.08 times what the kernel counted for them. Requests come at irregular times, and then a number is as good as its samples are many: with N of them it is typically within 1/√N, and one time in twenty more than twice that off. 2 s of CPU are 37 samples: up to a third too much or too little; 60 s are 1,100: 6%. A sample from a process that the collector has not read yet has no stack: it is shared over the stacks of the same process, or shown as `[not unwound]`. While a Parca agent of your own runs on the host, the collector takes none, so nothing is counted twice.
- **`prioby_cpu`** (Bun): one sample of the JavaScript running on a thread the SDK is in (the main thread and Workers), 19 times a second; `cpu` is samples × 52.6 ms. Bun's native work with no JavaScript on the stack is in the collector's CPU samples instead. Against the thread's own CPU time, the total was 98 to 100% and each function's share within 4 points.

## Kinds and failed calls

Every `prioby_net` series has labels that say what was timed and how it ended. A label that does not apply is left out.

| Label | Values | Meaning |
|---|---|---|
| `phase` | `connect` | a TCP connect: from the app's `connect` until the connection is up or has failed |
| `proto` | `udp` | a DNS lookup: a UDP request to port 53 until the last reply (`dport="53"`). When one of the replies is lost and the C library asks again after 5 s, those 5 s are in it |
| | `http`, `grpc`, `grpc-stream` | a Go call, timed inside the program ([above](#what-a-call-is)) |
| | `unix` | a call over a Unix socket (`-unix`; no `dport`) |
| `reply` | `none` | no reply: the app closed the socket first, for example at its own timeout. For a connect: the app gave up while connecting |
| | `closed` | the server closed the connection without replying |
| | `reset` | the connection was reset, or the kernel gave up retransmitting |
| | `refused`, `timeout`, `error` | a connect that was refused, got no answer to its SYNs, or failed otherwise (unreachable) |
| `le` | `8192` … `68719476736`, `+Inf` | the call's duration bucket, in nanoseconds ([below](#latency-distribution)) |

A call without a reply is timed until its socket closes. What the app sends within a second of the send before it, with no reply in between, is part of the same request. So is what it sends later, when the request is an HTTP one or has 4 KB by then: an upload over a slow link, or one whose body is made as it goes, is one call. A connect that fails inside the kernel before its first SYN (no route, no free local port) is not timed.

A query with no matcher on these labels sums every kind. Only calls that got a reply: `phase="",proto="",reply=""`. Only connects: `phase="connect"`. Only DNS: `proto="udp"`. Only failures: `reply!=""`.

Go resolves names in its own goroutine, so Go's DNS shows under `net.dnsPacketRoundTrip`, not under the function that dialled. Concurrent Go lookups of the same name share one request. C libraries (glibc, musl) resolve on the calling thread.

## Latency distribution

Each call is counted in one bucket: `le` is the smallest power of two nanoseconds at or above its duration, from 2^13 (8 µs: shorter calls count there) to 2^36 (69 s); longer calls are `+Inf`. There are at most 25 values. Buckets are not cumulative, unlike Prometheus: a bucket holds the calls longer than half its `le`.

One function's distribution for a time range: list the `le` values of the query (`sumBy le`), then merge once per value with `le="<value>"` added and take the function's `calls`. At most 25 merges. The buckets' `calls` give p50, p95 and p99 to within a factor of 2; the `net_wait` of a bucket divided by its `calls` is the exact mean of that bucket.

## Slowest calls

Per program in a container and 10-second window, the collector keeps the slowest network call (`-slow N`: N; `0`: none) of any kind (connects, DNS and gRPC too) and writes each as its own `prioby_slow` series: one sample, its stack, and the labels `start` (unix nanoseconds), `duration` (nanoseconds), `dport`, and `phase`, `proto`, `reply` as above. List them with one series query (`sumBy start,duration,dport,phase,proto,reply`); a call's stack is one merge with its `start="<value>"`. The value adds up like `prioby_net`, but only over the calls that were kept.

## Per function, per port

A network wait is charged to the stack that sent the request: the function at the top of your code in that stack is the function that waited. The `dport` label is where it went (5432 Postgres, 443 HTTPS, your service's port). When the function cannot be found (Node.js without the SDK sends from the runtime's event loop, Go's HTTP client on kernels before 6.6 from a goroutine of its own), the wait still appears with its `dport`, under the runtime's own functions: you get the time per app and port, not per function ([support](support.md#what-you-get-per-language)).

## Overhead

<a id="what-it-costs-your-app-next-to-stock-parca"></a>
What Prioby costs a host and the apps on it, measured on 2026-12-26 with four apps under load at the same time, each held to 0.75 CPU:

| | No profiler | v1.3.1 | v1.3.0 | v1.2.1 with its Parca agent |
|---|---|---|---|---|
| Go app, requests a second | 259 | 257 (−0.6%) | 255 (−1.4%) | 251 (−2.9%) |
| Node.js app | 170 | 169 (−0.7%) | 170 (−0.2%) | 168 (−1.5%) |
| Python app | 212 | 212 (−0.1%) | 213 (+0.4%) | 206 (−2.8%) |
| Java app | 118 | 116 (−0.9%) | 116 (−1.0%) | 116 (−1.1%) |
| Collector | | 2.3% of one core, 70 MiB | 2.4%, 75 MiB | 1.4%, 77 MiB |
| Parca agent | | not needed | not needed | 14.0%, 205 MiB |
| Inside the kernel | | 1.2% of one core | 1.2% | 4.7% |
| **In all, without the Parca server** | | **3.5% of one core, 70 MiB** | **3.6%, 75 MiB** | **20.1%, 282 MiB** |
| Parca server | 0.6% | 1.0% of one core | 1.0% | 5.5% |

The memory in this table is that of the processes alone. With its tables in the kernel the collector takes 128 MiB, v1.3.0 166 ([memory](#memory-of-the-collector)).

The median request took 30.6, 37.4, 36.6 and 70.7 ms without a profiler (Go, Node.js, Python, Java), and 30.6, 38.1, 36.5 and 70.9 ms with Prioby. Without a profiler the same app served 1 to 5% more or fewer requests from one round to the next, so a change of 1% is no result.

**v1.4.0 costs no more.** It was measured next to v1.3.1 later on the same day, in three rounds of the same test:

| | No profiler | v1.4.0 | v1.3.1 |
|---|---|---|---|
| Go app, requests a second | 271 | 267 (−1.3%) | 270 (−0.5%) |
| Node.js app | 204 | 202 (−0.9%) | 200 (−1.6%) |
| Python app | 232 | 231 (−0.5%) | 230 (−0.9%) |
| Java app | 119 | 119 (−0.2%) | 119 (0.0%) |
| Collector | | 1.3% of one core, 63 MiB | 1.6%, 67 MiB |
| Inside the kernel | | 1.0% of one core | 1.0% |
| **In all, without the Parca server** | | **2.3% of one core, 63 MiB** | **2.6%, 67 MiB** |

v1.3.1 took 3.5% in the first table and 2.6% here, on the same virtual machine: compare the columns of one table, not two tables. In a virtual machine that has nested virtualization on, reading the clock takes longer, and Prioby costs more: there the kernel part was 4.9% of one core for both versions, the collector 2.5% (v1.3.1: 3.3%), and the apps served 1 to 2% fewer requests (v1.3.1: 1 to 3%).

**With a Bun app,** whose functions v1.4.0 names from outside, in five rounds with that app alone: 233 requests a second without a profiler, 234 with v1.4.0, 232 with v1.3.1. The collector took 1.2% of one core (v1.3.1: 1.5%), the kernel part 0.3% (0.2%). A Bun app that does little else than wait for the network feels it more: at 1,570 requests a second, each with about 7 network calls, a request took 158 µs of CPU time instead of 145, and 161 with v1.3.1.

**With idle apps** the collector of v1.3.1 took 1.5% of one core, and v1.3.0 2.3%. Between its writes to Parca, which come every 10 seconds, it was about 0.7%, and v1.3.0 1.2%.

These are the defaults: CPU samples, network calls and `fsync`. With six optional probes on at once (`-lock`, `-fileio`, `-runq`, `-in`, `-chan`, `-gc`; not `-off-cpu`, `-unix` and `-calls`), in two more rounds, the apps served 0 to 3% fewer requests (Java 0%, Go 1%, Python 2%, Node.js 3%) and Prioby used 11% of one core. So turn one on to look for a problem, then off again.

**It can cost more on your host.** The same test on 2026-12-25, while other work ran on the same computer, took 2.6 times as much CPU time for both older versions: 9% of one core for v1.3.0, and 52% for v1.2.1 with its agent. The apps then served 0 to 5% fewer requests with v1.3.0, 5 to 20% fewer with v1.2.1, and 6 to 20% fewer with the same six probes of v1.3.0 on, which took 31% of one core. So compare the columns of one table, not two tables, and measure on a host of yours before you rely on a percentage.

### How it is measured

1. **Four test apps:** the same small shop app in Go, Node.js, Python and Java (`tm-go-plain`, `tm-node-noflags`, `tm-python-plain`, `tm-java-plain`, from `lab/tool-matrix/`). Each may use **0.75 CPU**. With a cap, any CPU that Prioby takes from the app shows up as fewer requests a second and slower requests, instead of being hidden by idle cores.
2. **The same load on all four at once:** 8 workers per app for 95 s, sending a fixed mix of requests: CPU work (16%), memory (16%), disk writes with `fsync` (16%), database queries (26%) and HTTP calls to another service (26%). Every probe gets events to time.
3. **Four modes:** no profiler; this version; v1.3.0; v1.2.1 as its install file set it up, with the Parca agent.
4. **Three rounds,** each starting at a different mode, so slow drift on the host falls on every mode alike. A first run before them does not count: the machine is faster in its first minutes. The result is the median.
5. **What Prioby uses itself,** over the last 50 s of each load: the CPU time and the anonymous memory that the containers' cgroups count, and the run time that the kernel counts for the eBPF programs (`kernel.bpf_stats_enabled`). That second part is spent inside the apps' own system calls, so it is also in the apps' numbers above. The programs that measure run once before, so that the collector knows them by then.
6. **Idle apps:** the same apps without a request; the collector's CPU time is read every half second for 30 seconds, from 25 seconds after its start, three times for each version.
7. **The machine:** a virtual machine with 6 CPUs and 8 GB, Linux 7.0, arm64, on an Apple M5 Pro. Not a production server: measure on one of yours before you rely on a percentage.

The raw rounds and the scripts that made them: [this run](../lab/tool-matrix/results/README.md#overhead-2026-12-26), [the one of 2026-12-25](../lab/tool-matrix/results/README.md#overhead-2026-12-25). `node lab/tool-matrix/overhead.mjs` runs a similar test on your machine: no profiler, the defaults, and those six probes on, one app after another at 1 CPU each.

### Why the numbers are what they are

**Why it is cheap.** The collector times every event in the kernel, but reads a stack for only about 2 a second per CPU and kind of event ([exact totals, sampled stacks](#exact-totals-sampled-stacks)). So the expensive part does not grow with the load.

**What makes it dearer.** The collector reads the file of every program it has not seen, so its first seconds after a start, and a host that starts new programs all the time, cost more. So do more CPUs: each is sampled 19 times a second, and about 2 stacks a second per CPU are read for each kind of event. The table is from 6 CPUs; this version was not measured on more. Memory grows with the number of different programs that run ([below](#memory-of-the-collector)).

**Why the optional probes are off.** They fire on far more frequent events: every context switch (`-runq`, `-off-cpu`), every futex wait (`-lock`), every `read` and `write` on any file descriptor (`-fileio`), every Go channel wait (`-chan`). Each event costs a fraction of a microsecond, and sampling cannot remove that part: the event has to be timed to be counted. Python has the most lock waits, because its threads hand the interpreter lock to each other all the time. Turn an optional probe on while you look for a problem, then off.

### Per call, per probe

What an optional probe adds to each event. Measured with v1.1.0 on arm64 (Docker Desktop, kernel 7.0) with a benchmark pinned to one CPU, the minimum of 5 runs, without and with each flag:

| Flag | Cost on each call |
|---|---|
| `-lock` | about +0.35 µs per futex wait (a wait and wake round trip between two threads: 1.0 → 1.35 µs) |
| `-fileio` | about +0.27 µs per `read` or `write` call on **any** file descriptor, sockets and pipes included (a cached 4 KiB `pread`: 0.31 → 0.59 µs) |
| `-runq` | about +0.1 µs per pipe round trip between two threads (two wakeups, two switches: 2.0 → 2.1 µs) |

### What the default probes cost per event

`-net` and `-fsync` run on these events, whichever process makes them, and leave after one or two look-ups when the event is not a client's call:

| Event | Probe |
|---|---|
| TCP send | `tcp_sendmsg`, entry |
| Data that an app reads from a TCP connection | a tracepoint in the kernel's receive path; no return probe |
| A TCP connection that opens or closes | the tracepoint of the state change |
| UDP send, receive and close | entry only |
| Futex wake (kernel 5.16+), only once a StackExchange.Redis client (.NET) has sent something | entry only |
| `fsync`, `fdatasync`, `msync` | entry and return |
| With `-in`: TCP receive and send | a second program on each |

Per event, on the two days of [the runs above](#overhead) (time in the kernel, from the kernel's own statistics; the second number is v1.3.0's, from the busier day):

| Event | Cost |
|---|---|
| TCP send | 1.1 to 3.7 µs |
| Data received on a TCP connection | 0.4 to 3.0 µs |
| A TCP connection that opens or closes | 0.3 to 3.3 µs a state change, 2.2 to 6.2 µs a connect |
| UDP send, receive | 0.8 to 3.2 µs, 0.3 to 2.2 µs |
| `fsync` | 5 to 9 µs at its end (its start was not measured) |
| A Go call that is timed inside the program | 6.7 to 16 µs |
| One CPU sample | 15 to 23 µs on average over busy and idle CPUs, 19 times a second on each |

So 1,000 calls a second on open connections (a send and a reply each) take 1.5 to 7 ms of every second: 0.2 to 0.7% of one core.

### Memory of the collector

70 MiB for the process in the run above, with four apps and their database on the host. Its tables in the kernel count towards the container too, so `docker stats` shows more: 128 MiB on this machine with 6 CPUs, of which the process was 74 MiB and the kernel part 54 MiB (v1.3.0: 166 MiB).

The collector keeps the names and unwind tables of every program that runs on the host, so its memory grows with the number of different programs, not with the load. A few tables grow with the CPU count. It drops what belongs to processes and files that are gone. Under a container memory limit (Docker, Kubernetes, systemd) it holds its own heap to 3/4 of the limit, unless `GOMEMLIMIT` is set, and says so at start: `memory: Go heap held to 768 MiB (3/4 of the container's limit)`.

**Kubernetes API.** The collector asks for the node's pods when it sees the first event of a new container, at most every 5 s, from the API server's cache (`resourceVersion=0`). A container no pod lists (Docker in Docker, a CI job) is asked for again after 5 s, then twice as long each time, up to every 10 minutes.

### How exact the optional probes are

Measured with v1.1.0 on arm64 (Docker Desktop, kernel 7.0) against the apps' own timers, 30 to 60 s each:

| What | The app's own count | Prioby |
|---|---|---|
| File reads: 1 MiB `O_DIRECT` reads in Go | 168,740 reads, 51.97 s | 168,740 reads, 51.04 s (98.2%) |
| Lock waits: 8 Ruby threads on one `Mutex`, held 2 ms each | 10,801 waits, 209.2 s | 10,688 waits (99.0%), 203.6 s (97.3%) |
| Python `threading.Lock` (`python:3.12-slim`) | 37.83 s | 37.83 s |
| Waits for a CPU: a thread pinned to a CPU with 3 busy loops | the kernel's own count | 99.4% of it |
| Go `sync.Mutex`: 4 goroutines, held 5 ms each | 10,666 waits, 179.93 s | 10,665 waits, 179.61 s (99.8%) |
| Go `RWMutex` readers behind a writer | 50.88 s | 50.78 s (99.8%) |
| Go channel receive, send and `select` | 60.22 s each | 60.19 to 60.20 s (99.96%) |
| Go GC stop-the-world pauses, about 63 GCs a second | 599 ms (`gctrace`) | 677 ms: +13%, about 10 µs per pause (an earlier run: +16%, 5.5 µs) |

## Memory

| Language | Type | Meaning |
|---|---|---|
| Node.js | `inuse_space` | bytes still alive, by the function that allocated them |
| Python, Ruby (with `PRIOBY_MEMORY=1`) | `window_inuse_space` | bytes allocated during 0.2 s of every 10 s and still alive at its end, not the memory the process holds |
| Java; .NET with `PRIOBY_MEMORY=1` | `alloc_space` | bytes allocated in the window (the allocation rate), alive or not |

Live memory is a snapshot: compare the shares of functions, not the sum over a time range. Details per language: [docs/sdk/](sdk/README.md#what-memory-means-in-each-language).

## Series per window

`prioby_net` writes one series per program in a container, port, kind, end and `le` bucket that had a call: a function whose calls all take about the same time adds one or two series. All processes of a program (the workers of a server, a tool started once per request) are one. `prioby_slow` adds at most `-slow` (default 1) per program and container.

## Time windows

The collector writes every 10 seconds, stamped with the start of those 10 seconds. A time range on the Prioby page or in the compare script includes whole 10-second blocks, so very short ranges are rough, and two ranges less than 10 seconds apart can share a block.
