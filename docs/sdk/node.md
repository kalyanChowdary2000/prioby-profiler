# Prioby SDK: Node.js and Bun

Names the function that started each database query, HTTP request and file sync (`prioby_async`), reports live memory by allocation stack (`prioby_memory`; under Bun the heap total only), under Bun the CPU time of each JavaScript function (`prioby_cpu`, [Bun](#bun)), and, if you ask, counts calls of your own functions exactly (`prioby_calls`). One file, no dependencies: [`sdk/node/index.cjs`](../../sdk/node/index.cjs). Node 20 or newer. Settings, memory and cost for all languages: [README](README.md).

## Turn it on

Copy `sdk/node/index.cjs` into the image (or `npm install` the folder `sdk/node`), then load it before the app with `--require`. It works for CommonJS and ES module apps.

| How the app starts | Add |
|---|---|
| `node server.js` | `node --require /opt/prioby/index.cjs server.js` |
| Any launcher (`npm start`, PM2, nodemon, a framework CLI) | `NODE_OPTIONS="--require /opt/prioby/index.cjs"` in the environment. Every Node process that inherits it loads the SDK, `npm` itself included (two startup lines with `npm start`); each sends its own data |
| npm script | `"start": "node --require /opt/prioby/index.cjs server.js"` in `package.json` (only the app loads it) |
| PM2 | in `ecosystem.config.js`: `node_args: "--require /opt/prioby/index.cjs"` and the `PRIOBY_*` variables under `env`. In cluster mode each worker loads it (not tested) |

Always also set `PRIOBY_SDK_ENABLED=1` and `PRIOBY_SERVER` (it must be reachable from the app: [README](README.md#reaching-the-parca-server)). `PRIOBY_SERVER` may be written as the collector's `PARCA` is, `10.0.0.5:7070`: without a scheme the SDK adds `http://`, and a trailing `/` is dropped. The startup line shows the address it uses.

**The file must be in the image.** `--require` of a file that is not there stops Node before the app starts, whatever `PRIOBY_SDK_ENABLED` says (`PRIOBY_SDK_ENABLED` only switches off an SDK that is loaded). If the same environment reaches images without the file (shared Helm values, a base config), use this line instead; it loads the SDK when the file is there and does nothing when it is not (Node 20 and newer, tested on 20, 22 and 24):

```sh
NODE_OPTIONS="--import=data:text/javascript,await(import('file:///opt/prioby/index.cjs').catch(()=>0))"
```

Under Bun a missing `--preload` file stops the app too (`error: preload not found`), and there is no such line: keep the file in every image that has `BUN_OPTIONS`.

**HTTPS with a private CA.** Node does not read `SSL_CERT_FILE`. Give the CA file to the app with `NODE_EXTRA_CA_CERTS=/path/to/ca.pem` (Node reads it at start; Bun too). Without it the SDK logs, for example, `prioby: writeraw: fetch failed: DEPTH_ZERO_SELF_SIGNED_CERT (a private CA: start the app with NODE_EXTRA_CA_CERTS=/path/to/ca.pem)`.

Dockerfile:

```dockerfile
COPY sdk/node/index.cjs /opt/prioby/index.cjs
ENV NODE_OPTIONS="--require /opt/prioby/index.cjs" \
    PRIOBY_SDK_ENABLED=1 \
    PRIOBY_SERVER=http://parca:7070 \
    PRIOBY_SERVICE=shop
CMD ["node", "server.js"]
```

Look for this line in the app's log:

```
prioby: sdk 1.1.0 on, sending to http://parca:7070; hooks: pg, fetch, http, https, fs; memory: on
```

## What it hooks

| Library | Hooked | Kind | Tested |
|---|---|---|---|
| `pg` | `Pool.prototype.query`, `Client.prototype.query` (the app's own copy, found from the working folder) | `db` | pg 8.23.1 |
| `mysql2` | `Connection` and `Pool` `query` and `execute`, which `mysql2/promise` also calls; with a callback, a promise, or neither (time until the query's `end` event) | `db` | 3.27.0 (fakes of its shape in the self-check; the real package against an unreachable server: caller and operation named) |
| `ioredis` | `Redis` and `Cluster` `sendCommand`, which every command calls; a command sent again (queued before connect, cluster redirect) is counted once | `db` | 6.2.0 (as for mysql2) |
| `mongodb` | the driver's `executeOperation`, which every collection, database and cursor call goes through (a cursor's later batches too) | `db` | 7.10.1 (as for mysql2) |
| global `fetch` (undici) | `fetch` | `http` | Node 20, 24 |
| `undici` (the npm package: Elasticsearch 8 and other clients) | `request` of every `Client`, `Pool` and `Agent` (`Dispatcher.prototype.request`), and the module's `request` | `http` | a fake of undici 5–7's shape in the self-check |
| `node:http`, `node:https` | `request`, `get` (also `import { request } from "node:http"`) | `http` | axios 1.22.0 and node-fetch 3.3.2: caller named; plain `http.get`: caller named |
| `redis` (node-redis) 5 | `sendCommand`, which every command calls | `db` | 5.8.2 under Bun, against a fake Redis server; not tested under Node |
| `redis` (node-redis) 4 | each command method (`get` and `GET`; they send through a private method, not `sendCommand`), `sendCommand`, and `multi().exec()`/pipelines (one call, no `operation`). Not in `legacyMode` | `db` | 4.7.1 against Redis 7: `SET`, `GET`, `HGETALL`, `PING` and a `multi` named under their callers; a fake of its shape in the self-check |
| Prisma (`@prisma/client`, the `prisma-client-js` generator) | every model call (`prisma.order.findMany`) and raw query (`$queryRaw`, `$executeRaw`): Prisma makes each as a lazy promise through the client's own `_createPrismaPromise`, in the app's call, and runs it when it is awaited. The SDK replaces the exported `PrismaClient` with one that wraps that method in each new client (subclasses too); the stack is taken when the call is made (Prisma's runtime frames left out), the time runs from the first `await` until it settles. `operation` is the model and action, `Order.findMany` (raw queries: none) | `db` | 6.19.3 with SQLite: `Order.create`, `Order.findMany` (a `$extends` client too) and `$queryRaw` named under their callers; a fake of its shape in the self-check |
| `@grpc/grpc-js` | the unary methods of clients made by `loadPackageDefinition` and `makeClientConstructor` (`makeGenericClientConstructor`); time until the callback | `grpc` | 1.14.7: caller named |

- The stack is taken when the call starts, so it holds the function that made the call even though that function returns before the wait.
- `http`/`https`: the time runs until the response has been read to the end. A response the app never reads is not counted.
- `fetch` and `undici` `request`: the time runs until the call's promise settles, which is when the response headers have arrived (the call's completion, spec §4). Reading the body (`res.json()`, `body.text()`) is not in it, so the same request shows less time than through `http`/`https`.
- `got` (16.3.2 tested): its requests are counted, but under got's own functions (`flush`, `_makeRequest`), not the app function: got starts the request later, from its own queue.
- A call made inside another hooked call (a library that calls `http` from its own hooked call, a `pg` or `mysql2` pool's query on the connection it takes for `pool.query`) is counted once. Calls made in the app's own callback of a hooked call are counted. The SDK tells them apart without `AsyncLocalStorage`, which on Node 20 and 22 would slow every `await` of the app (see [Cost](#cost)).
- Every call is timed and counted. Its stack is taken for about 10 calls a second per kind and operation ([Cost](#cost)); the time and count of the others are shared out over the stacks taken of the same series, so totals stay exact and a function's share is an estimate on a busy app, as for the collector ([numbers](../numbers.md#exact-totals-sampled-stacks)). A series with no stack taken in an upload window keeps its time under `[not unwound]`. With Prisma, every database call takes its stack (it tells Prisma's own driver-adapter queries apart).
- `db` series have an `operation` label: `SELECT orders` (SQL: first word and table, no values), `GET` (Redis command), `orders.find` (MongoDB collection and command). The first 50 different operations in a process get their own label, later ones `other`. A query given as something other than text has none.
- Uploads run one at a time and do not keep a finished program running, except for an upload already under way: if the server does not answer, a program that ends waits up to 10 s for it.
- The last batch is sent when the program ends by itself (its event loop is empty), and on `SIGTERM` when the app has its own `SIGTERM` listener (which then decides when to exit), waiting at most 2 s; memory alone is not sent then. With no listener of the app's, `SIGTERM` ends the program at once, as without the SDK, and the last batch is lost: a listener of the SDK's alone would make `SIGTERM` wait for a busy event loop. `process.exit()` and other signals end without it. A process that is PID 1 in a container ignores `SIGTERM` with or without the SDK.
- `PRIOBY_FLUSH` must be seconds above 0 and at most 86400; any other value prints `prioby: PRIOBY_FLUSH=… is not seconds between 0 and 86400: using 10`.
| `node:fs` | `fsync`, `fdatasync` (callback), `fsyncSync`, `fdatasyncSync` (the thread waits: time in the call), and `sync`/`datasync` of a `FileHandle` (`fs/promises`; wrapped when the app opens its first one) | `fs` | Node 24, Bun 1.3 (self-check: all forms named under their caller) |

- Not hooked: Prisma interactive transactions (`$transaction(async (tx) => …)`: the `tx` client makes its own promises), array transactions (`$transaction([…])`), the `prisma-client` generator of Prisma 7 (the client is generated into the app's source and never goes through `@prisma/client`'s export; its runtime's exports cannot be changed), `undici` `stream`/`pipeline`, gRPC streams, `mysql2` `PoolCluster`. With a Prisma driver adapter (`@prisma/adapter-pg` and others), the adapter's own `pg` or `mysql2` queries are not counted again: the Prisma call has the time.
- `fs` (file syncs): the collector already times every `fsync` and names it for Node (`prioby_fsync`); under Bun it counts them but cannot name JavaScriptCore's frames, so this is how a Bun app's disk waits get a function. Under Node the same syncs show in both, as **Disk flushes** (collector) and **File sync** (SDK).

## Count calls of your functions

```sh
PRIOBY_COUNT=listProducts,placeOrder node --require /opt/prioby/index.cjs server.js
```

Sends `prioby_calls` with `calls` (exact count) and `call_time` (nanoseconds from the call until it returns, or until its promise settles), per stack: the function is the leaf, its callers above it. The startup line shows `count listProducts placeOrder` among the hooks.

- Reached: functions of the app's own files (not `node_modules`), CommonJS and ES modules, declared as `function NAME(`, `async function NAME(` or `export function NAME(` **at the start of a line** (top level). The SDK puts `NAME = timed(NAME)` at the start of line 1 of that file as Node loads it; declared functions exist before the file's first line runs, so every caller and every route registered with the function gets the timed one. Line numbers do not change.
- Not reached: `const NAME = () => …`, class methods, nested functions, TypeScript run directly by Node, Bun (the SDK says `PRIOBY_COUNT is not available under Bun`: Node's module hooks do not run there, and a Bun runtime plugin loads every file it matches as an ES module, which breaks CommonJS files).
- The timed function keeps its `name` and `length` (Express reads `length` for error handlers). An `async` function returns a new promise that settles like the original; an unhandled rejection stays unhandled.
- Cost: every call is timed; stacks are taken for about 10 calls a second per function, as for the hooks ([Cost](#cost)). A call without a stack in its upload window is shown under the function alone. Still, do not count a hot inner loop.

## Memory

V8's sampling heap profiler, in the process (`node:inspector`, one sample per ~32 KiB, live objects only). When V8 inlines a hot function into its caller, its memory is shown under the caller. Starting Node with `--no-turbo-inlining --no-maglev-inlining` keeps the names, at a measured cost of 2–8.5% requests in the lab.

`PRIOBY_MEMORY=0` turns memory off (the startup line ends `memory: off`; under Bun no heap total is sent). Unset, it is on, within these limits:

- To answer, V8 first runs a full garbage collection on the app's thread, so **every heap profile pauses the app**. Measured at one CPU (Node 24, `--cpus=1`, 3 profiles each): 52–91 ms at 58 MB of used heap, 186–198 ms at 149 MB, 318–384 ms at 300 MB, 497–739 ms at 567 MB; in an app busy at the same time, 1.6–2.0 s at 294 MB. Several CPUs make it faster (V8 marks in parallel).
- The SDK takes it at most once a minute, and no sooner than 200 times the last pause after it (so at most 0.5% of the time). Uploads in between carry no memory.
- Before each one it estimates the pause from the used heap (1 ms per MB until it has measured one, then the rate of the last one). When the estimate, or a measured pause, is over 250 ms, it turns memory off and prints once `prioby: memory turned off: a heap profile of 303 MB would pause the app about 303 ms (V8 runs a full garbage collection for it); PRIOBY_MEMORY=1 keeps it on, taken less often`. In practice memory stays on for heaps up to one or two hundred MB.
- `PRIOBY_MEMORY=1` keeps it on whatever the pause (still at most once a minute and 0.5% of the time): for a large heap that is one pause of seconds every few minutes.
- At most 2,000 stacks are sent, the biggest; the others are summed under one frame, `[smaller stacks]`.

## Cost

What the app pays, and why:

- **Per hooked call:** a wrapper, two clock reads and, for databases, the `operation` label: about 1–4 µs of CPU. Taking a stack costs 7–60 µs (it grows with the stack's depth), so the SDK takes one for about 10 calls a second per kind and operation (at most 20; with Prisma, every database call), and shares the time and count of the others over them at each upload, as the collector does ([What it hooks](#what-it-hooks)).
- **No `AsyncLocalStorage`:** on Node 20 and 22 it turns on promise hooks for the whole process, which made every `await` of the app 2–3x slower, hooked or not. Node 24 does not have that cost.
- **Uploads:** every 10 s; one series per turn of the event loop, gzip on Node's thread pool, at most 2,000 call stacks per upload (the calls of more are shared out like those without a stack) and 2,000 memory stacks.
- **Memory:** a full garbage collection per heap profile, bounded as [above](#memory).

Measured in containers at one CPU each (`--cpus=1`), 3 interleaved rounds, against SDK 1.1.0; median (range):

| | SDK off | SDK 1.1.0 | this version |
|---|---|---|---|
| CPU per hooked call, stack 5 deep, Node 22 | 0.76 µs (0.72–2.1) | 16.5 µs (8.1–23.0) | 2.4 µs (2.2–5.7) |
| the same, stack 40 deep, Node 22 | 1.5 µs (1.1–2.5) | 47.2 µs (25.7–56.6) | 3.1 µs (2.1–7.0) |
| stack 5 deep, Node 24 | 1.2 µs (0.7–2.1) | 13.9 µs (7.0–16.1) | 3.2 µs (1.6–5.3) |
| stack 40 deep, Node 24 | 1.6 µs (1.1–3.4) | 35.9 µs (21.4–38.7) | 3.5 µs (2.0–6.3) |
| 1 million `await`s, nothing hooked, Node 22 | 56 ms (39–69) | 158 ms (91–194) | 51 ms (39–96) |
| longest event-loop stall per run, Node 22: 3,000 call sites, about 4,000 calls a second, 290 MB of heap, 40 s | 49 ms (40–84) | 1,581 ms (1,449–2,332) | 89 ms (31–119): memory turned itself off (303 MB would pause about 300 ms) |
| the same with `PRIOBY_MEMORY=1` | | | 1,564 ms (1,563–1,962) once, at its one heap profile; 9–81 ms in the other windows |

The per-call test is a fake `pg` that answers on the next turn of the event loop, 20,000 sequential queries, CPU time from `process.cpuUsage()`; a real driver spends tens of µs per call itself. With SDK 1.1.0 the stall app served 139–148k calls in 40 s, with this version 151–152k, as with the SDK off (150–152k). The stall test builds its heap from 400 allocation stacks, makes each call from one of 3,000 generated functions and measures the event loop's delay (`monitorEventLoopDelay` and a 5 ms timer).

## Bun

The same file. Set four variables and mount the file; the start command (`bun src/index.ts`, `bun --watch src/index.ts`) stays as it is. Restart the app after setting them.

```yaml
# docker-compose.yml, the app's service
environment:
  PRIOBY_SDK_ENABLED: "1"
  PRIOBY_SERVER: http://parca:7070
  BUN_OPTIONS: --preload=/opt/prioby/index.cjs
  BUN_JSC_useSamplingProfiler: "1"
volumes:
  - ./sdk/node/index.cjs:/opt/prioby/index.cjs:ro
```

- `BUN_OPTIONS` adds `--preload` to every `bun` started with that environment (tested with `bun app.ts`, `bun --watch app.ts`, `bun run <script>` and `bun install`). Write it with `=`: `--preload=/opt/prioby/index.cjs`. With a space (`--preload /opt/prioby/index.cjs`) `bun install` fails, and `bun run` prints its usage text and exits 0 without starting the app. `bun --preload /opt/prioby/index.cjs server.ts` does the same for one command; `preload = ["/opt/prioby/index.cjs"]` in `bunfig.toml` is not tested.
- `BUN_JSC_useSamplingProfiler=1` keeps the names of inlined functions. JavaScriptCore compiles a hot function into its caller; without the variable that function's time goes to the caller (in the test app, `tax` and `priceOrder` called from `chargePayment` were missing from about 99% of samples). With it, every function is named with its line. Without it the SDK prints at startup `prioby: BUN_JSC_useSamplingProfiler=1 is not set: inlined functions are credited to their caller`.
- The variable starts JavaScriptCore's sampler every 1 ms in every JavaScript VM of the process, Worker threads included, and keeps every sample in memory. The SDK slows it to 19 Hz and empties it, but only on the thread it was loaded in:
  - Never set it without the preload: with nothing to empty it, memory grows (41.8 to 117 MB in 40 s in a test). Set it together with `BUN_OPTIONS`; a `--preload` on the command line is not passed to the `bun` processes the app starts, but the variable is.
  - Worker threads: the preload does not run in them, so the SDK adds itself to the `preload` option of every `Worker` the app starts (`new Worker(…)` and `node:worker_threads`). Each Worker then drains its own sampler, or stops it when the SDK is off, and sends its own CPU and waits under the same process. A Worker started by a library that the SDK did not see (one made before the preload ran) still grows by about 0.2 MB a second when busy.

What it names:

- **CPU per JavaScript function** (`prioby_cpu`, `samples/count` and `cpu/nanoseconds`), with file and line, from JavaScriptCore's own sampler (`bun:jsc`) at 19 Hz, Parca's rate, in the main thread and in Workers. A sample with no JavaScript frame at all (Bun's native work: its HTTP server, JSON, garbage collection) is not sent: the agent's CPU has that time. In a sample with an app frame, the runtime's own frames (no file, `[native code]`, `node:` modules, such as `processTicksAndRejections`) are left out and their time stays with the app frames around them; a named builtin the app called (`fetch`, `JSON.parse`) stays as the leaf. JavaScriptCore shows an `async` function twice in a row (its body over a wrapper); the wrapper is dropped, real recursion stays. Measured against the main thread's own CPU time (`/proc/thread-self/stat`) with two known functions in a 70 ms busy / 30 ms idle loop, 20 s, one CPU: total 98–100% of the thread's CPU; each function's share within 4 points of its timed share ([numbers](../numbers.md#what-a-call-is)). The eBPF agent cannot name Bun's JIT code, so the app page lists the app's functions from this series (labelled **JS CPU (Bun SDK)**); the apps list keeps the agent's CPU, which counts every thread and native time.
- **Waits per function** (`prioby_async`): `fetch`, `node:http`/`https`, `pg`, `ioredis`, Prisma and file syncs (`fs`) as in Node, and Bun's own clients: `Bun.sql`, `postgres` (postgres.js), `Bun.redis` and `redis` (node-redis 4 and 5). File syncs are the only way a Bun app's disk waits get a function: the collector counts them but cannot name JavaScriptCore's frames. `Bun.sql` and postgres.js run a query when it is awaited; the stack is taken when the app makes the query, so the function that made it is named.
- Memory: the heap total only. Bun's inspector has no `HeapProfiler.startSampling`, so there are no allocation stacks; the SDK sends JavaScriptCore's live heap bytes (`bun:jsc` `heapSize()`, as of its last collection) as `prioby_memory` `inuse_space` under one frame, `[JS heap]`, from the main thread. The startup line says `memory: heap total only`. `PRIOBY_COUNT` is not available ([why](#count-calls-of-your-functions)).
- With no `node_modules` folder in the working folder or above it, Bun would install a package from npm the first time it is looked up. The SDK then does not look for `pg`, `mysql2`, `ioredis`, `mongodb`, `@grpc/grpc-js`, `undici`, `postgres`, `redis` or `@prisma/client`, so it does not slow the start, and **does not hook them**: an app that relies on Bun's auto-install gets no names for those libraries' calls. `Bun.sql`, `Bun.redis`, `fetch`, `http`/`https` and file syncs are hooked either way. Hooking a package as Bun installs it would need a runtime plugin, which loads files as ES modules (see `PRIOBY_COUNT`): not done.

Cost of the sampler alone (a prototype of it, without the rest of the SDK: no hooks, no encoding, no upload): a `Bun.serve` app and its load generator in their own containers at one CPU each, 16 clients, 4 interleaved rounds of 10 s. Server CPU per request: 101–104 µs off, 100–105 µs with the 19 Hz sampler and `BUN_JSC_useSamplingProfiler=1`, the same as off within the spread of the rounds; 9.3k–9.96k requests a second in every case; +1.2 MB memory. The sampler counts only while JavaScript runs, so an app that waits most of the time sends few samples.

The whole SDK, on against off (the same setup, the SDK's hooks and uploads included, `BUN_JSC_useSamplingProfiler=1`; 4 interleaved rounds): server CPU per request 100.8 µs off, 102.8 µs on (+2.0%, within the rounds' spread of about 4%); 9.6k–10.0k requests a second either way. Memory: +13.9 MB (51 → 65 MB), nearly all from modules the SDK loads under Bun as under Node (`node:http`/`https` about 10 MB, `node:zlib`); the sampler itself adds about 1 MB.

Still not named under Bun:

- Bun's native time with no JavaScript on the stack (its HTTP server, JSON, garbage collection): it stays in the agent's CPU as kernel frames and addresses, and is not in `prioby_cpu`. The collector's own network waits stay `[not unwound]`; the SDK's waits carry the names.
- Workers made before the SDK loaded (see above).
- Anonymous functions show as `<anonymous>` with file and line, and the page merges them by name; a `Bun.serve` handler named `fetch` merges with the global `fetch`.
- A function whose last statement is `return f()` has no frame of its own (JavaScriptCore tail calls).
- An app that keeps an `AsyncLocalStorage` context active loses the callers of its waits.
- Timers, raw sockets and `bun:sqlite` have no wait hook (`bun:sqlite` calls are synchronous, so they should show as CPU under the caller).

Tested with Bun 1.3.14 on Linux arm64 (`oven/bun:1.3.14-slim`). `bun:jsc` is an internal, undocumented module, and `BUN_JSC_useSamplingProfiler` a JavaScriptCore option; a later Bun can change either.

## Self-check

```sh
node sdk/node/index.cjs   # prints "self-check ok"
bun sdk/node/index.cjs    # under Bun: prints "self-check ok"
```

It also runs a small app with the SDK on against an unreachable server, a broken `pg` and a failing stack capture, and checks that the app runs to the end and that its own error stacks are unchanged. A second app, sending to `127.0.0.1:<port>/` (no scheme, a trailing `/`), uses fakes shaped like `pg` (a pool's own query on its client counted once), `mysql2` (callback, promise, pool, no callback), `ioredis` (commands sent again at connect), `mongodb`, node-redis 4, Prisma (a subclass of `PrismaClient`, a query awaited twice is counted once, a driver adapter's query is not counted again), file syncs (every form), more than 50 operations, and `PRIOBY_COUNT` on CommonJS and ES module functions, against a local server; it checks the callers, `operation` labels, call counts and the `other` label in what was sent. It also checks that a burst of 2,000 calls from two functions, past the stack budget, is counted exactly with both functions named, that memory is sent, that `PRIOBY_MEMORY=0` turns it off, how a TLS failure is logged, that an invalid `PRIOBY_FLUSH` falls back to 10 s, and that the last batch is sent when the program ends by itself and on `SIGTERM`. Under Bun it runs a busy function (also inside an `async` function and in a `Worker`) with the SDK on, in a folder with no `node_modules`, and checks that `prioby_cpu` names all three, that `prioby_memory` has the heap total, that file syncs are sent as `kind="fs"` under their caller, that no npm package is looked up, that `PRIOBY_MEMORY=0` sends no memory, and that with the SDK off the sampler started by `BUN_JSC_useSamplingProfiler=1` is stopped. CI and the release run it in `oven/bun:1.3` (`scripts/check.sh`).
