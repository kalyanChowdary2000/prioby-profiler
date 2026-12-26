# Prioby SDK spec (L3, plan.md P12, D20)

Status: **draft for review** (2026-12-16). SDKs for Node, Python, Ruby, Java and .NET were built against this draft (Bun uses the Node SDK); what they do and what they measured: [docs/sdk/](README.md), NOTES P13–P18. Where the build changed the draft, §6 says so.

## 1. Purpose and scope

The eBPF collector (L1) names the function behind a wait when the waiting thread's stack holds that function. It cannot name the function when:

- an **async call** returns before the wait (Node, Bun, Python asyncio callers, Java `CompletableFuture`; .NET `async` waits turned out to be named by the collector, NOTES P1/P7), or
- the data lives **inside the runtime**: heap memory (Java, .NET, Python, Node, Ruby), or call counts of JIT-compiled functions (Metric B2), or
- the eBPF profiler **cannot name the runtime's CPU**: Bun's JavaScriptCore (the collector's profiler has no unwinder for it: its CPU shows without function names).

An SDK is an opt-in library, loaded with one line, that reports exactly these four things. Nothing else.

**Must not duplicate the eBPF-only signals** (plan §3.3): fsync timing and counts, wait cause from the kernel stack, DB/network time per port (`prioby_net`), CPU names for native code. An SDK sends CPU only for a runtime eBPF cannot name (JavaScriptCore, §6). An SDK never times a socket or a disk write itself. (Exception, as for CPU: the Node SDK times `fs` `fsync`/`fdatasync` calls, `kind="fs"`, because under Bun the collector counts them but cannot name JavaScriptCore's frames; under Node they show in both.) (The Java SDK times the JDBC call as the app made it, not a socket.)

## 2. Activation

- Off unless `PRIOBY_SDK_ENABLED=1`. With the variable unset, loading the SDK does nothing (no threads, no hooks, no memory).
- One activation line per runtime:

| Runtime | Line |
|---|---|
| Node | `node --require prioby app.js` |
| Python | `import prioby` in `sitecustomize`, `python -m prioby app.py`, or `python -m prioby -m <module>` (`prioby-run`) |
| Ruby | `ruby -rprioby app.rb` |
| Java | `-javaagent:prioby.jar` |
| .NET | `DOTNET_STARTUP_HOOKS=/path/Prioby.dll` |
| Bun | `bun --preload prioby app.ts`, or `BUN_OPTIONS=--preload=prioby` (with `=`: the space form breaks `bun install` and `bun run`); with `BUN_JSC_useSamplingProfiler=1` for CPU (§6) and `BUN_JSC_useTailCalls=0`, without which JavaScriptCore drops functions that end in `return other()` from every stack |

Package names are placeholders; names and registries are decided in P20.

- Configuration (environment only): `PRIOBY_SERVER` (Parca base URL, default `http://parca:7070`; `host:port` gets `http://`, a trailing `/` is dropped), `PRIOBY_FLUSH` (seconds, default 10, in Node and Bun after a first upload at 2 s; `10s` is read as 10; an unreadable value warns and uses 10, it never switches the SDK off), `PRIOBY_VERSION` (the app's build version, see §5), `PRIOBY_SERVICE` (the `service` label), `PRIOBY_TOKEN` (sent as `Authorization: Bearer <token>`), `PRIOBY_COUNT` (function names to count, §6), `PRIOBY_MEMORY` (`1` sends `prioby_memory`, `0` does not; off by default in Python, Ruby and .NET, where memory costs the most, §6; on by default in Java, Node and Bun).
- **Never stops the app.** Every failure of the SDK (start, a hook on an unexpected library version, stack capture, upload) is caught and logged to stderr; the app keeps running. Uploads time out after 10 s (Ruby: 30 s, which may be the wait for the app's threads) and are not retried, except the first one of Node and Bun, 2 s after the start: when the connection fails or a proxy answers 502 or 503, the next one has its data too. At a normal exit the Node and Bun (`beforeExit`, and `SIGTERM` when the app listens for it), Python (`atexit`), Ruby (`at_exit`), Java (shutdown hook) and .NET (`ProcessExit`) SDKs send what they collected since the last upload, with a 2 s time limit, so a short script still sends. Node and Python skip this when the server did not answer the upload before in time (Python: in any process forked from the same one), so that a dead server does not cost 2 s for every job of a queue.
- **One startup line** on stderr, naming the server, the hooks that attached and whether memory is on, e.g. `prioby: sdk 1.3.1 on, sending to http://parca:7070; hooks: pg, fetch, http, https, fs; memory: on`.
- **Forking servers** (gunicorn, Puma cluster): each child process starts its own upload thread (Python `os.register_at_fork`, Ruby `Process._fork`).

## 3. Wire format

The collector's format (`collector/writer.go`), so one server path serves both:

- `POST {PRIOBY_SERVER}/api/profiles/writeraw`, `Content-Type: application/json`.
- Body: `{"series": [{"labels": {"labels": [{"name": …, "value": …}, …]}, "samples": [{"rawProfile": "<base64 of gzip pprof>"}]}]}`.
- One pprof per series per flush; `__name__` label = the profile type (§4). Labels sorted by name.
- The Parca endpoint has **no authentication** (SECURITY.md). The SDK sends no secrets; it must not send request data, arguments or payloads.
- On error: drop the batch (but see the first upload of Node and Bun above), log once per minute, never block or slow the app. Memory bound: at most one pending batch.
- A 200 counts only from Parca: its answer to a write is JSON (`{}`). Anything else answered with 200 (a login page, the Prioby page's own port) is logged as an error, once per minute, with the address.
- `PRIOBY_TOKEN` and a password in `PRIOBY_SERVER` (`https://user:password@host`, sent as basic auth) go to that host only: never to another one after a redirect, never into the log. White space around the token is dropped.

Parca v0.30.1 offers only `WriteRaw`, `Write`, `WriteArrow` and pull scraping (`parca.yaml` `scrape_configs`). It has **no Pyroscope-compatible `/ingest` endpoint** (checked in `upstream/parca/proto/parca/profilestore/v1alpha1/profilestore.proto`), so Pyroscope SDKs cannot be pointed at Parca as they are.

## 4. Profile types

All new types use `prioby_*` (plan §0). Sample types follow the collector: a value type plus `calls/count`.

| `__name__` | Sample types | Stack | Value |
|---|---|---|---|
| `prioby_async` | `async_wait/nanoseconds`, `calls/count` | the **initiating** function's stack, captured when the async call starts | time from start of the call to its completion |
| `prioby_memory` | per runtime: `alloc_space/bytes`, `inuse_space/bytes`, or `window_inuse_space/bytes` (Python, Ruby: bytes allocated in a short window and still alive at its end; not memory in use) | allocation stack | bytes |
| `prioby_cpu` | `samples/count`, `cpu/nanoseconds` (period `cpu/nanoseconds` 52,632,000) | the sampled JavaScript stack | samples, and samples × the period (Bun only, §6) |
| `prioby_calls` | `calls/count`; from an SDK also `call_time/nanoseconds` | the function's stack (the function is the leaf) | number of calls (only for functions the user lists, §6); the SDK's `call_time` is the time from the call to its return, or to its promise or coroutine finishing |

## 5. Labels

| Label | Value |
|---|---|
| `__name__` | the profile type |
| `comm` | process name, as the kernel reports it (`/proc/self/comm`) so SDK and collector series join |
| `pid` | process id |
| `container_id` | the container's 64-digit id: the last one in `/proc/self/cgroup`; without one there (cgroup v2 hides it), the one in a `containers/<id>/` path of `/proc/self/mountinfo` (Docker, Podman), unless this is a Kubernetes pod (next row). Outside a container it is the process's systemd service, the last part of the path in `/proc/self/cgroup` that ends in `.service` (`shop.service`; not `user@1000.service`), else the user who started it (`user-1000.slice`); the collector's series carry the same. Neither: no label |
| `pod`, `namespace`, `container` | instead of `container_id` in a Kubernetes pod on cgroup v2, where nothing in the pod names its container id. A pod shows as a `/pods/<uid>/containers/<name>/` path in `/proc/self/mountinfo`: `container` is that name, `pod` is `POD_NAME` when set (a pod on the host network needs it, through the downward API), else `HOSTNAME`, else the host name, and `namespace` the content of `/var/run/secrets/kubernetes.io/serviceaccount/namespace`, when it can be read. The collector's and the agent's series of that container carry the same three |
| `version` | `PRIOBY_VERSION` if set; the clean source for comparing builds (plan §5.4) |
| `kind` | `prioby_async` only: `db`, `http`, `grpc` (from the hooked client library) or `fs` (Node/Bun file syncs) |
| `operation` | `prioby_async` `kind="db"` only, where the SDK sees the statement (Node, Python, Ruby, Java; a JDBC `PreparedStatement` gets the SQL it was prepared with, and the calls of a `Connection` are `COMMIT`, `ROLLBACK` and `SET`): `SELECT orders` (SQL, rule below), `GET` (Redis command), `orders.find` (MongoDB collection and command). Never values or parameters. Bounded: the first 50 different values in a process get their own label, every later one is `other`. Missing when the statement is not text (a prepared-statement object, a connect) |
| `service` | `PRIOBY_SERVICE` if set |
| `sdk_version` | the SDK's own version (1.3.1) |

**The operation of an SQL statement**, the same in every SDK. One pass over the text that knows comments, quoted text and brackets:

1. The first word, in capitals, after spaces, opening brackets, `;` and comments. No word there: no label.
2. The table: the name after the first `FROM` (`SELECT`, `DELETE`) or `INTO` (`INSERT`, `REPLACE`) at the statement's own bracket level, or after `UPDATE`. `ONLY`, `LOW_PRIORITY`, `IGNORE` and `OR <word>` before the name are passed over. A bracket right after `FROM` is a query: its own first `FROM` counts. So a `FROM` in a function (`extract(epoch FROM at)`), in a subquery of the select list or after `DISTINCT` (`IS DISTINCT FROM`) does not count, and a `;` ends the search.
3. A name is parts joined by dots, each bare or in `"…"`, `` `…` `` or `[…]`: the quotes go, a space inside them stays (`SELECT Order Items`). Digits alone are not a name.
4. Where the text can be read in two ways, there is no table: a quote after an odd number of backslashes (MySQL reads on, PostgreSQL ends), Oracle's `q'…'`, a `#` not followed by `>` or `-` (MySQL's comment, PostgreSQL's operator), a comment or quoted text that does not end. The same when the first 2,000 words and signs hold no table.
5. At most 80 characters.

Examples that every self-check reads: [sdk/testdata/labels.tsv](../../sdk/testdata/labels.tsv), and for the identity labels [sdk/testdata/identity.tsv](../../sdk/testdata/identity.tsv). An SDK may keep the labels of statements it has seen (at most 1,000, none longer than 1,000 characters).

No user-supplied free-form labels in v1 (cardinality). `operation` is derived, not free-form, and capped at 51 values per process (50 and `other`).

## 6. What each SDK hooks

- **Async attribution** (the libraries hooked as built, with tested versions: [docs/sdk/README.md](README.md)): wrap the runtime's DB and HTTP client entry points (e.g. Node `pg`, `fetch`/`http`; Python `asyncpg`, `aiohttp`/`httpx`; Java `HttpClient.sendAsync`, JDBC; Ruby `pg`, `Net::HTTP`; .NET none, the collector names its async waits). At call start, capture the stack (the initiating function); at completion, record the duration against that stack. The start record is carried across awaits by a closure in Node/Bun (the completion callback or promise handler; `AsyncLocalStorage`, whose promise hooks slow every `await` on Node 20 and 22, only for libraries that lose the app's function otherwise: [node.md](node.md#cost)), and by the runtime's context mechanism elsewhere: Python `contextvars`, Ruby fiber-locals; Java needs none (the stack is taken at the `sendAsync` call and the time is added when its `CompletableFuture` completes). If a runtime cannot attribute the wait to the initiating function, the SDK says so and the language stays a gap (P13–P18 prompt).
- **Stacks, to a budget:** every call is timed and counted, always. Its stack is taken as long as the process takes no more than 100 a second (Node and Bun: 50), so in an app with fewer hooked calls the split between functions is exact. Above that the budget is shared once a second from the calls of the last one: an operation (series) with few calls keeps all its stacks, the busy ones get the same number each, by chance per call, and a stack counts for the calls it was picked from (1 / chance). The totals of a series stay exact; calls without a stack are shared out over the stacks of their series at the upload.
- **Memory:** the runtime's own heap profiler; no allocation hooks of our own. As built (NOTES P13–P18):

| Runtime | Source | Value | Limit found |
|---|---|---|---|
| Node | V8 sampling heap profiler (`node:inspector`) | `inuse_space` | inlined functions are reported under their caller |
| Bun | `bun:jsc` `heapSize()`, main thread | `inuse_space`, one frame `[JS heap]` | `HeapProfiler.startSampling` missing: heap total only, no stacks |
| Python | `tracemalloc`, 0.2 s of every 10 s; only with `PRIOBY_MEMORY=1` | `window_inuse_space`: live bytes of objects allocated in the window | always on: 10–17× slower allocation, so duty-cycled; duty-cycled it still cost 19–28% of requests, so off by default |
| Ruby | `ObjectSpace.trace_object_allocations`, 0.2 s of every 10 s; only with `PRIOBY_MEMORY=1` | `window_inuse_space`, one frame (the owning method) | no stack, only the allocation line; each upload walks the whole heap (~110 ms per 2 million objects), so off by default |
| Java | JFR `jdk.ObjectAllocationSample` | `alloc_space` (delta) | allocation rate, not live bytes |
| .NET | EventPipe GC `AllocationTick` via TraceEvent `TraceLog`; only with `PRIOBY_MEMORY=1` | `alloc_space` (delta) | needs two MIT dependencies (a third, Harmony, for call counts), loaded in the SDK's own load context; no line numbers; +31% CPU in an allocation-heavy app, so off by default |

- **What async each SDK hooks, as built:** Node/Bun `pg`, `mysql2`, `ioredis`, `mongodb`, `redis` (node-redis 4 to 6), `postgres` (postgres.js), Prisma (`@prisma/client`: each model call and raw query, in `$transaction` too, from the app's call until it settles), `drizzle-orm` (the driver's call, under the function that made the query), `fs` `fsync`/`fdatasync` (all forms, `kind="fs"`), `fetch`, `undici` `request` and `fetch` (all until the response headers: the call's promise settles), `http`/`https` (until the response is read), `@grpc/grpc-js` unary; Bun also `Bun.sql`, `Bun.redis`; libraries that call one of these later (knex, Sequelize, got and others) under the function that called them; Python `asyncpg`, `psycopg` (async), `aiomysql`, `motor`, `redis.asyncio`, `aiohttp`, `httpx` (async), `grpcio` and `grpc.aio` unary; Ruby `pg`, `mysql2`, `trilogy`, `redis-client`, `Net::HTTP`; Java `HttpClient.send` and `sendAsync` (until the returned `CompletableFuture` completes) and JDBC `Statement.execute*`, `Connection.commit`, `rollback` and `setAutoCommit`, and `getConnection`: on Java 17 and newer alike, every call, by two calls that the SDK's own code puts into the method as its class loads; .NET none (the collector names .NET async waits).
- **CPU (Bun only):** the eBPF profiler cannot name JavaScriptCore's JIT code, so the Node SDK under Bun samples the main thread with JavaScriptCore's own sampler (`bun:jsc`) at 19 Hz, the collector's rate, and sends `prioby_cpu` with file and line per frame. `BUN_JSC_useSamplingProfiler=1` keeps inlined functions named; it starts a 1 ms sampler that keeps its samples in memory in every JavaScript VM of the process, Worker threads included. The SDK sets the interval and drains the buffer on the thread it is preloaded in (or stops the sampler when the SDK is off). The preload does not run in a Worker, so the SDK adds itself to the `preload` option of every `Worker` made after it loaded (global `Worker` and `node:worker_threads`): each drains its own sampler and sends its own CPU. So the variable is set only together with the preload in `BUN_OPTIONS`. A sample with no JavaScript frame is not sent (native time stays with the agent); the runtime's own frames are left out of a sample that has an app frame, and the wrapper frame JavaScriptCore puts under the body of an `async` function with an `await` is dropped. No other SDK sends CPU.
- **Function names (Bun only):** JavaScriptCore names no async arrow function, async function expression or callback. The SDK looks the position up in the app's source at the upload: the file is printed by `Bun.Transpiler` in one fixed layout with the position marked, and the function around the mark is named by the text before it ([node.md](node.md#bun)). A position that does not fit stays `<anonymous>`, and so does every one in a file that was replaced after the app started; a wrong name is never sent on purpose. Look-ups take at most 1% of the time per file.
- **Call counts:** opt-in list of function names (`PRIOBY_COUNT=fn1,fn2`), off by default; `prioby_calls` with `calls/count` and `call_time/nanoseconds`, one sample per stack of the counted function (§4). Built in every SDK (2026-12-18): Node, Python 3.12+, Ruby, Java, .NET. Names are trimmed, empty ones dropped; the startup line lists them sorted, as `count NAME NAME` among the hooks. A name is the function's plain name (every function of that name) or `Class.method`; the stack's leaf is the counted function. How each finds a function by name without the module exporting it:
  - **Node:** each of the app's own files (not `node_modules`), CommonJS and ES modules, gets `NAME = timed(NAME)` put at the start of line 1 when it declares `function NAME(` at the start of a line. Declared functions exist before a file's first line runs, so every caller and every route registered with the function gets the timed one. Arrow functions in `const`, methods and nested functions are not reached; a listed `Class.method` is named in the log as not counted, and so is a name that no loaded file declares. Not under Bun: Node's module hooks do not run there, and a Bun runtime plugin loads every file it matches as an ES module, which breaks CommonJS files.
  - **Python (3.12+):** `sys.monitoring` reports the start of every function once and is switched off for each function whose `co_qualname` (`Repo.save`) or `co_name` (`save`) is not listed; `__main__` and private functions are reached. Python 3.11: not available.
  - **Ruby:** `Module#method_added` and `singleton_method_added` (prepended to `Module` and `BasicObject`) see each method as it is defined; a listed one gets its own `TracePoint(:call, :return)` aimed at it with `enable(target:)`, so no other method is traced; one for each `def`, however many classes it runs for, because they share the code. `:return` also comes when the method raises. Methods defined before the SDK loads are not reached.
  - **Java:** the same two calls as for JDBC, put into each listed method as its class loads, so inlined calls count too and `main` waits for nothing. Constructors, `native` methods, methods of the JDK and Kotlin's `suspend` functions are not reached.
  - **.NET:** each of the app's assemblies (not the shared framework), as it loads, is searched by reflection; a listed method (or local function, by its own name) is rewritten by Harmony (MIT) with a prefix and a finalizer. A method returning an unfinished `Task` or `ValueTask` is timed until that ends. Generic methods are not reached.

## 7. Build or reuse (B12)

Evidence, checked 2026-12-16 on the lab apps:

| Part | Existing open-source engine | License | Fits? |
|---|---|---|---|
| Memory, Node/Bun | `@datadog/pprof` 5.21.0 (heap profiler; inside `@pyroscope/nodejs` 0.7.2) | Apache-2.0 | Emits pprof → WriteRaw directly. Under Bun it failed: "Heap profiler is not enabled" (`lab/tool-matrix/apps/bun/pyroscope-crash.log`) |
| Memory, Python | `tracemalloc` (standard library) | PSF | Build the pprof from its snapshots |
| Memory, Java | JFR allocation events | JDK | Convert JFR → pprof |
| Memory, .NET | EventPipe allocation events | MIT (runtime) | Convert → pprof |
| Memory, Ruby | `ObjectSpace` allocation tracing | Ruby | Convert → pprof |
| Async attribution | none found that reports the initiating function's stack | — | **Build** |
| Call counts | .NET: Harmony 2.4 (method rewriting) | MIT | **Built** in each SDK (§6), .NET's on Harmony |
| Transport | Pyroscope SDKs push to Pyroscope's own ingest API, which Parca does not have (§3) | — | **Build** (small: §3) |

**Proposed B12 decision:** build the SDKs; reuse only each runtime's heap profiler for memory. Record as a decision in plan §7 after review. The SDKs were built this way; `@datadog/pprof` was not needed (Node's own `node:inspector` heap sampling was enough).

## 8. Tests (per SDK, P13–P18 gate)

- With `PRIOBY_SDK_ENABLED=1` on the language's lab app: the async DB and HTTP functions are named in Parca (`prioby_async`), memory where planned (`prioby_memory`).
- `prioby_net` / `prioby_fsync` verdicts unchanged (judge, SDK off vs on).
- Request rate SDK off vs on, same load.
- `PRIOBY_SDK_ENABLED` unset: no new threads, no series written.
- Scored by `fw-judge.mjs` as their own rows (P19).
