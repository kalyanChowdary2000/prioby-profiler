# Prioby SDKs (opt-in)

The collector times calls from the kernel and names the function whose thread waits. Three things it cannot see from there: the function behind an **async call**, which has returned before the reply comes; a **call that shares its connection** with others (gRPC); and **memory inside a language runtime**. An SDK reports these straight to the same Parca server, with one line added to how the app starts. It is off unless `PRIOBY_SDK_ENABLED=1`. Format and labels: [spec.md](spec.md).

| Language | Page | Async DB / HTTP named | Memory |
|---|---|---|---|
| Node.js | [node.md](node.md) | `pg`, `mysql2`, `ioredis`, `mongodb`, node-redis 4 to 6, postgres.js, Prisma 5 to 7, `drizzle-orm`, knex, Sequelize, TypeORM, kysely and Mongoose on these, `fetch`, `undici`, `http`/`https` (axios, got, node-fetch, ...), `@grpc/grpc-js` unary calls; file syncs (`fs` `fsync`, `fdatasync`) | live bytes |
| Bun | [node.md](node.md#bun) | the same as Node, plus `Bun.sql` and `Bun.redis`; file syncs are how Bun's disk waits get a function; also CPU per JavaScript function. **You rarely need it:** the collector names Bun's functions [without an SDK](../overview.md#how-bun-is-profiled) | heap total only (`[JS heap]`): Bun has no sampling heap profiler, so no stacks |
| Python | [python.md](python.md) | `asyncpg`, `psycopg` (async), `aiomysql`, SQLAlchemy's async engine and `databases` on these, the wait for a free connection of their pools, `redis.asyncio`, `motor` and PyMongo's async API, `aiohttp`, `httpx` (async), `grpcio` and `grpc.aio` unary calls | with `PRIOBY_MEMORY=1`: bytes allocated in 0.2 s of every 10 s and still alive |
| Ruby | [ruby.md](ruby.md) | `pg`, `mysql2`, `trilogy`, `redis-client` (redis 5+), `Net::HTTP` | with `PRIOBY_MEMORY=1`: bytes allocated in 0.2 s of every 10 s and still alive |
| Java | [java.md](java.md) | JDBC with any driver and any pool (queries, commits, rollbacks, the wait for a connection) and `java.net.http.HttpClient` (`send`, `sendAsync`), on virtual threads too | allocated bytes |
| .NET | [dotnet.md](dotnet.md) | not needed: the collector names .NET async waits | with `PRIOBY_MEMORY=1`: allocated bytes |

Go and Rust have no SDK: their memory comes from their own pprof endpoints, which Parca can scrape ([how](../install.md#gos-own-profiles-pprof)).

**HTTP/2 and gRPC** carry many calls at once on one connection, so the collector does not time them from outside ([what it leaves out](../numbers.md#what-is-not-timed)). An SDK times the call of the library, whatever the protocol: `fetch` and `undici` (Node.js, Bun), `httpx` (Python), `HttpClient` (Java), and gRPC's unary calls in Node.js and Python. gRPC clients in Java, .NET and Ruby are not timed. Go's are, by the collector (kernel 6.6+).

**Status:** version 1.4.0, named `prioby` on npm, PyPI and RubyGems, `Prioby` on NuGet and `io.github.kalyanchowdary2000:prioby` on Maven Central. The Node.js and Bun SDK is on npm (`npm install prioby`); the others are not published yet, install them from this repository. No SDK has a runtime dependency except .NET (three MIT libraries: two from Microsoft and Harmony, listed in `sdk/dotnet/THIRD-PARTY-NOTICES.txt`). Each SDK folder has the Apache-2.0 `LICENSE`.

## Is it on?

Each SDK prints one line to the app's error output (stderr) when it starts:

```
prioby: sdk 1.4.0 on, sending to http://parca:7070; hooks: pg, fetch, http, https, fs; memory: on
```

`hooks` lists the libraries the SDK found and attached to in this process; a library the app does not have is not listed. A copy bundled into the app's own file is out of reach, even when the package is installed too and therefore listed. Node's and Bun's line comes a second after the start and lists what the app has loaded by then; a library that is loaded later has a line of its own, `prioby: also hooked: …`. Worker threads print none. No line means the SDK was not loaded or `PRIOBY_SDK_ENABLED` is not `1`. `prioby: not started: …` means the SDK hit an error at start and switched itself off; the app runs on unchanged.

The Ruby SDK hooks a library when the app loads it, and says so in a line of its own: `prioby: hooked pg`. Its startup line mostly says `hooks: none yet`.

After that the SDK writes only when something fails, at most one line a minute, for example `prioby: writeraw: …` when the server cannot be reached. A failed upload drops that batch (Node.js and Bun send the first one again); it never stops, crashes or blocks the app.

## Settings (all SDKs)

| Variable | Default | Meaning |
|---|---|---|
| `PRIOBY_SDK_ENABLED` | unset (off) | `1` switches the SDK on. Unset: no hooks, no threads, nothing sent |
| `PRIOBY_SERVER` | `http://parca:7070` | Parca server base URL. **It must be reachable from the app** (see below). `parca:7070` and a trailing `/` are accepted, as for the collector: `http://` is added and the `/` dropped. For `https://` with a private CA, see the language page |
| `PRIOBY_SERVICE` | unset | Your name for the app, sent as the `service` label on every series. Use it to find the app on the Prioby page |
| `PRIOBY_VERSION` | unset | The app's build version, sent as the `version` label (compare before and after a release) |
| `PRIOBY_TOKEN` | unset | Sent as `Authorization: Bearer <token>` with every upload, for a proxy in front of Parca. Parca itself does not check it. Use `https://` in `PRIOBY_SERVER` when you set it |
| `PRIOBY_FLUSH` | `10` | Seconds between uploads, `10` or `10s`; Node.js and Bun send the first after 2 seconds. A value the SDK cannot read prints a warning and uses 10 |
| `PRIOBY_MEMORY` | off in Python, Ruby and .NET, on in Node, Bun and Java | `1` sends memory (`prioby_memory`), `0` does not. Python, Ruby and .NET default to off: their memory costs the most ([below](#cost-measured-in-the-lab)). Node takes its heap profile at most once a minute and, unless `PRIOBY_MEMORY=1`, turns memory off by itself when one would pause the app over 250 ms (a heap of a few hundred MB: [node.md](node.md#memory)). The startup line ends with `memory: on` or `memory: off` |
| `PRIOBY_COUNT` | unset | Names of your functions, comma-separated, whose calls and time are counted exactly (`prioby_calls`): `priced,Repo.save` in [Python](python.md#count-calls-of-your-functions) 3.12+, [Ruby](ruby.md#count-calls-of-your-methods) and [Java](java.md#count-calls-of-your-methods), `Priced,Repo.Save` in [.NET](dotnet.md#count-calls-of-your-methods), `priced` in [Node](node.md#count-calls-of-your-functions), which reaches top-level functions only, not `Repo.save` |

An upload is given up after 10 seconds (in Ruby after 30, because it may have to wait for the app's threads), and a failed one is not retried. Only the first one of Node.js and Bun, 2 seconds after the start, goes again with the next, in case Parca starts after the app; Bun gives it up after 2 seconds. At a normal exit (and for Node and Bun on SIGTERM when the app handles SIGTERM and then ends by itself: a `process.exit()` in the handler loses it) every SDK sends what it collected since the last upload, waiting at most 2 s.

### Reaching the Parca server

`http://parca:7070` is the Parca server that Prioby's Compose file starts, and that name resolves **only inside that Compose network** (`prioby_default`). Pick the case that fits:

| Where the app runs | `PRIOBY_SERVER` |
|---|---|
| A container on the `prioby_default` network (`docker run --network prioby_default …`, or `networks: [prioby_default]` with `external: true` in your Compose file) | `http://parca:7070` |
| Directly on the same machine | `http://localhost:7070`; if `PARCA_BIND` is set, that address instead of `localhost` |
| Another container or machine | the Parca address on your private network, e.g. `http://10.0.0.5:7070`. The server that the Compose file starts listens on 127.0.0.1 only; set `PARCA_BIND` in its `.env` to open it, private network only: Parca's write endpoint has no login ([SECURITY.md](../../SECURITY.md)) |
| Kubernetes | the Parca Service: `http://parca.parca.svc.cluster.local:7070` with the install of [kubernetes.md](../kubernetes.md) |

### Kubernetes

The same environment variables in the container spec; the SDK file comes from the image (see each language page for the Dockerfile lines):

```yaml
containers:
  - name: shop
    image: registry.example.com/shop:1.4.2
    env:
      - { name: PRIOBY_SDK_ENABLED, value: "1" }
      - { name: PRIOBY_SERVER, value: "http://parca.parca.svc.cluster.local:7070" }
      - { name: PRIOBY_SERVICE, value: "shop" }
      - { name: PRIOBY_VERSION, value: "1.4.2" }
      # the activation line of your language, for example:
      - { name: NODE_OPTIONS, value: "--require /opt/prioby/index.cjs" }
```

## What "memory" means in each language

The SDKs use each runtime's own heap profiler, and the runtimes measure different things:

| Language | Profile type in Parca | What the number is | Limits |
|---|---|---|---|
| Node.js | `prioby_memory` `inuse_space` | bytes still alive, sampled about once per 32 KiB allocated | a function V8 inlines into its caller is shown as the caller ([node.md](node.md)) |
| Bun | `prioby_memory` `inuse_space` | JavaScriptCore's live heap bytes as of its last collection, under one frame `[JS heap]` | no stacks: Bun has no sampling heap profiler |
| Python | `prioby_memory` `window_inuse_space` (only with `PRIOBY_MEMORY=1`) | bytes still alive of the objects allocated during 0.2 s of every 10 s: not the memory the process holds | `tracemalloc` is too slow to keep on ([python.md](python.md)) |
| Ruby | `prioby_memory` `window_inuse_space` (only with `PRIOBY_MEMORY=1`) | bytes still alive of the objects allocated during 0.2 s of every 10 s: not the memory the process holds | one frame per sample: the method that owns the allocating line, not the whole stack; each upload walks the whole heap ([ruby.md](ruby.md#memory)) |
| Java | `prioby_memory` `alloc_space` | bytes allocated (the allocation rate), not what is still alive | at most 150 allocations a second are sampled, none in the first 3 s ([java.md](java.md#memory)) |
| .NET | `prioby_memory` `alloc_space` (only with `PRIOBY_MEMORY=1`) | bytes allocated (the allocation rate), not what is still alive | one sample per ~100 KB allocated; no line numbers |

"Still alive" answers *what holds memory*; "allocated" answers *what makes the garbage collector work*.

## Cost measured in the lab

Requests served in 45 s by the same app with the SDK off and on, under the same load, on one machine (results files in `lab/tool-matrix/results/`). Differences of ±2% are within the spread of repeated runs with the SDK off. These runs were made with the SDKs before version 0.1.0 added the `http`/`https` (Node), `psycopg` and `httpx` (Python) hooks; those hooks were tested for correctness, not for cost.

| Language | Requests, SDK off → on | Other cost |
|---|---|---|
| Node.js | 10,811 → 11,058 (+2.3%); another run 11,361 → 11,214 (−1.3%); with the `http`/`https` hook (0.1.0): 10,781 → 10,552 (−2.1%) | Per hooked call, one CPU: 2–3 µs of CPU (1–1.5 µs with the SDK off; 1.1.0 took 14–47 µs, a stack for every call: now about 50 a second in a process). Each heap profile is a full garbage collection that pauses the app (about 1–2 ms per MB of heap on one CPU): at most once a minute, and memory turns itself off when one would pause over 250 ms. Longest event-loop stall with 3,000 call sites and a 290 MB heap: 89 ms (off: 49 ms; 1.1.0: 1.6 s). [node.md](node.md#cost). Optional: V8 inlining off for exact memory names, −2.2% (mixed load) to −8.5% (memory-heavy load) |
| Bun | 12,317 → 12,184 (−1.1%) | — |
| Python | 9,142 → 7,409 (−19%); another run −25%; version 0.1.0: 8,617 → 6,218 (−28%), all with memory on, which is now off unless `PRIOBY_MEMORY=1` | Those runs: an app of threads where every seventh request allocates 10,000 strings and keeps them. Since then measured on a Mac: 0.6 µs per timed call (1.2.1 took 5 to 37 µs), 6 to 10% more CPU instructions per request of a FastAPI app that mostly waits for its database, no measurable change of its CPU time and latency; with memory on, 1 to 2.5% of the requests. Start: 10 ms (1.2.1: 0.4 s). [python.md](python.md#cost) |
| Ruby | 4,849 → 4,877 (+0.6%), memory on | A small heap. Memory walks the whole heap at each upload: ~110 ms per 2 million live objects on one CPU (Ruby 3.3), so it is off unless `PRIOBY_MEMORY=1`. Per hooked or counted call (a no-op, one CPU): about 1 µs, 5–6 µs for an SQL text it has not seen (v1.2.1: 8–11 µs, a counted call 10–47 µs). A stack, for at most 100 calls a second, takes 3 µs, in a Rails request 50–80 µs ([ruby.md](ruby.md#cost)) |
| Java | 5,527 → 5,522 (−0.1%) | CPU per call: 0.1 µs for a query, 0.04 µs for a counted method (v1.2.1: 1.7 to 3.9 µs and 1 µs). Start-up: 0.04 s more ([java.md](java.md#cost)) |
| .NET | 10,825 → 10,628 (−1.8%), memory on | +55 MiB memory; idle CPU 0.1–0.2% → 0.5–3.4%. In an allocation-heavy app (~400,000 allocations/s, one CPU): +31% process CPU with memory on, none measurable with it off, so memory is off unless `PRIOBY_MEMORY=1` ([dotnet.md](dotnet.md#memory)) |

## Find the data

Open the app on the Prioby page: **Data from** shows **Prioby SDK** with a tick, and its async waits and memory are listed per function ([ui.md](../ui.md)). That page needs the collector on the app's host; without it, use the next two. `#/sdk` at the end of the page's address lists every app that sends SDK data; `#/explore` shows any profile, filtered by label.


Profile types: `prioby_async` (`async_wait` nanoseconds and `calls`, per `kind` = `db`, `http`, `grpc` or `fs` (Node/Bun file syncs); `db` series from Node, Python, Ruby and Java also carry `operation`, e.g. `SELECT orders`, `GET`, `orders.find`, at most 50 values per process and then `other`), `prioby_memory` (see the table above) and, with `PRIOBY_COUNT`, `prioby_calls` (`calls` count and `call_time` nanoseconds). Each series has the labels `comm`, `pid`, `container_id` and `sdk_version`, and `service` and `version` when set, so you can select one app or one container, for example `prioby_async:async_wait:nanoseconds:calls:count:delta{service="shop",kind="http"}`. New data shows up a few seconds after each upload.
