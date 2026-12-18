# Understanding the numbers

## Profile types

| Profile type | Written by | One sample is | Value types |
|---|---|---|---|
| `prioby_net` | collector (`-net`) | one outgoing TCP round: the app sends, then the time until the last reply arrives. Also one TCP connect, and one DNS lookup ([labels](#kinds-and-failed-calls)) | `net_wait` (nanoseconds), `calls` (count) |
| `prioby_slow` | collector (`-net`) | one of the 5 slowest network calls of a process in a 10-second window, with its start time ([below](#slowest-calls)) | `net_wait` (nanoseconds), `calls` (count) |
| `prioby_fsync` | collector (`-fsync`) | one `fsync`, `fdatasync` or `msync` | `fsync_wait` (nanoseconds), `calls` (count) |
| `prioby_calls` | collector (`-calls`) | calls of a function you named | `calls` (count) |
| `prioby_async` | SDKs | one async database or HTTP call, from its start to its end, under the function that started it | `async_wait` (nanoseconds), `calls` (count) |
| `prioby_memory` | SDKs | the runtime's own memory sample | `inuse_space` (live bytes) or `alloc_space` (allocated bytes) |
| `prioby_ping` | collector (`-ping`) | the health check's tiny test profile; ignore it | |
| `parca_agent` … | stock Parca agent | CPU samples, and off-CPU (wall-clock) samples | |

Every type starts with `prioby_`. Collectors built before 0.1.0 wrote the first two as `fireweave_net` and `fireweave_fsync`; data stored under those names stays under them.

## Exact, not sampled

Prioby times every network round and every `fsync`. Its numbers are totals: 1,000 database queries of 30 ms each show as about 30 s, and the `calls` value shows 1,000. Divide the two for the time per call (the compare script does this).

The stock agent's CPU profile is sampled (19 times a second by default), so small numbers are rough. Its off-CPU profile, if you look at it, records a share of the waits only: at the install's `--off-cpu-threshold=0.1`, Parca's own wait values are about 10% of the real time. Prioby's are the real time.

## What a "call" is

- **`prioby_net`**: one round on one TCP connection, from the first byte the app sends to the last reply before it sends again. One SQL query on a pooled connection is usually one round; a query that streams a large result is still one round. Only the client side is timed: a connection on a port that something listens on, in that container's network namespace, is a server's and is skipped.
  - **HTTP/2 and gRPC:** one connection carries many calls at once, so a round is not a call. The collector recognises cleartext HTTP/2 from its frames and does not time those connections. Instead, **Go gRPC clients** are timed per unary call at `google.golang.org/grpc.(*ClientConn).Invoke` (`proto="grpc"`) and per stream receive at `(*clientStream).RecvMsg` (`proto="grpc-stream"`: one call is one wait for the next message) (kernel 6.6 or newer, no code change), under the function that made the call, with no `dport` label; Python (`grpcio`) and Node.js (`@grpc/grpc-js`) clients are timed per call by the SDK (`prioby_async`, `kind="grpc"`). gRPC over TLS is still timed as rounds. Measured on Google's Online Boutique: [NOTES](project/NOTES.md#online-boutique-2026-12-17).
  - **Go `net/http` clients** (kernel 6.6+): one call is one `http.Client` request, timed at `net/http.(*Transport).roundTrip` from the call to the response headers, under the function that made it (`proto="http"`, `dport` from the URL). The writer goroutine's TCP rounds of that process are dropped, so the request is not counted twice. See [support.md](support.md#what-you-get-per-language).
  - Pipelined Redis is not handled: overlapping requests may be counted as one round charged to the first sender. The .NET cart service of Online Boutique (StackExchange.Redis) had 3,947 rounds for 4,090 Redis commands.
  - **Hand-off threads:** StackExchange.Redis sends from its own thread. A round sent by that thread within 2 ms of a wake-up by another thread of the app is shown under the waking thread's stack, then a `[handed off to another thread]` frame, then the sending thread's stack. The round's time starts at the send, not when the caller queued it (16–1,000 µs earlier on Online Boutique).
- **`prioby_fsync`**: one flush system call. The counts were exact in every lab language (Go: 2,184 of 2,185).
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
