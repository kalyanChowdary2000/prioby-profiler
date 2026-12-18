# Understanding the numbers

## Profile types

| Profile type | Written by | One sample is | Value types |
|---|---|---|---|
| `prioby_net` | collector (`-net`) | one outgoing TCP round: the app sends, then the time until the last reply arrives | `net_wait` (nanoseconds), `calls` (count) |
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

## Per function, per port

A network wait is charged to the stack that sent the request: the function at the top of your code in that stack is the function that waited. The `dport` label is where it went (5432 Postgres, 443 HTTPS, your service's port). When the function cannot be found (Go HTTP clients and Node.js without the SDK send from a background routine), the wait still appears with its `dport`, under the runtime's own functions: you get the time per app and port, not per function ([support](support.md)).

## Memory

| Language | Type | Meaning |
|---|---|---|
| Node.js, Python, Ruby | `inuse_space` | bytes still alive, by the function that allocated them |
| Java, .NET | `alloc_space` | bytes allocated in the window (the allocation rate), alive or not |

Live memory is a snapshot: compare the shares of functions, not the sum over a time range. Details per language: [docs/sdk/](sdk/README.md#what-memory-means-in-each-language).

## Time windows

The collector writes every 10 seconds, stamped with the start of those 10 seconds. A time range on the Prioby page or in the compare script includes whole 10-second blocks, so very short ranges are rough, and two ranges less than 10 seconds apart can share a block.
