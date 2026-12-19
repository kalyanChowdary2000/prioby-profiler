# Prioby SDK: Node.js and Bun

Names the function that started each database query and HTTP request (`prioby_async`), reports live memory by allocation stack (`prioby_memory`, Node only), under Bun the CPU time of each JavaScript function (`prioby_cpu`, [Bun](#bun)), and, if you ask, counts calls of your own functions exactly (`prioby_calls`). One file, no dependencies: [`sdk/node/index.cjs`](../../sdk/node/index.cjs). Node 20 or newer. Settings, memory and cost for all languages: [README](README.md).

## Turn it on

Copy `sdk/node/index.cjs` into the image (or `npm install` the folder `sdk/node`), then load it before the app with `--require`. It works for CommonJS and ES module apps.

| How the app starts | Add |
|---|---|
| `node server.js` | `node --require /opt/prioby/index.cjs server.js` |
| Any launcher (`npm start`, PM2, nodemon, a framework CLI) | `NODE_OPTIONS="--require /opt/prioby/index.cjs"` in the environment. Every Node process that inherits it loads the SDK, `npm` itself included (two startup lines with `npm start`); each sends its own data |
| npm script | `"start": "node --require /opt/prioby/index.cjs server.js"` in `package.json` (only the app loads it) |
| PM2 | in `ecosystem.config.js`: `node_args: "--require /opt/prioby/index.cjs"` and the `PRIOBY_*` variables under `env`. In cluster mode each worker loads it (not tested) |

Always also set `PRIOBY_SDK_ENABLED=1` and `PRIOBY_SERVER` (it must be reachable from the app: [README](README.md#reaching-the-parca-server)).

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
prioby: sdk 0.1.0 on, sending to http://parca:7070; hooks: pg, fetch, http, https; memory: on
```

## What it hooks

| Library | Hooked | Kind | Tested |
|---|---|---|---|
| `pg` | `Pool.prototype.query`, `Client.prototype.query` (the app's own copy, found from the working folder) | `db` | pg 8.23.1 |
| `mysql2` | `Connection` and `Pool` `query` and `execute`, which `mysql2/promise` also calls; with a callback, a promise, or neither (time until the query's `end` event) | `db` | 3.27.0 (fakes of its shape in the self-check; the real package against an unreachable server: caller and operation named) |
| `ioredis` | `Redis` and `Cluster` `sendCommand`, which every command calls; a command sent again (queued before connect, cluster redirect) is counted once | `db` | 6.2.0 (as for mysql2) |
| `mongodb` | the driver's `executeOperation`, which every collection, database and cursor call goes through (a cursor's later batches too) | `db` | 7.10.1 (as for mysql2) |
| global `fetch` (undici) | `fetch` | `http` | Node 20, 24 |
| `node:http`, `node:https` | `request`, `get` (also `import { request } from "node:http"`) | `http` | axios 1.22.0 and node-fetch 3.3.2: caller named; plain `http.get`: caller named |
| `redis` (node-redis) 5 | `sendCommand`, which every command calls; node-redis 4 is not hooked (its commands do not go through `sendCommand`) | `db` | 5.8.2 under Bun, against a fake Redis server; not tested under Node |
| `@grpc/grpc-js` | the unary methods of clients made by `loadPackageDefinition` and `makeClientConstructor` (`makeGenericClientConstructor`); time until the callback | `grpc` | 1.14.7: caller named |

- The stack is taken when the call starts, so it holds the function that made the call even though that function returns before the wait.
- `http`/`https`: the time runs until the response has been read to the end. A response the app never reads is not counted.
- `got` (16.3.2 tested): its requests are counted, but under got's own functions (`flush`, `_makeRequest`), not the app function: got starts the request later, from its own queue.
- A call made inside another hooked call (fetch inside a library that uses `http`, a `mysql2` pool's query on its connection) is counted once. Calls made in the app's own callback of a hooked call are counted.
- `db` series have an `operation` label: `SELECT orders` (SQL: first word and table, no values), `GET` (Redis command), `orders.find` (MongoDB collection and command). The first 50 different operations in a process get their own label, later ones `other`. A query given as something other than text has none.
- Uploads run one at a time and do not keep a finished program running, except for an upload already under way: if the server does not answer, a program that ends waits up to 10 s for it.
- Not hooked: Prisma, `undici.request` used directly, gRPC streams, `mysql2` `PoolCluster`.

## Count calls of your functions

```sh
PRIOBY_COUNT=listProducts,placeOrder node --require /opt/prioby/index.cjs server.js
```

Sends `prioby_calls` with `calls` (exact count) and `call_time` (nanoseconds from the call until it returns, or until its promise settles), per stack: the function is the leaf, its callers above it. The startup line shows `count listProducts placeOrder` among the hooks.

- Reached: functions of the app's own files (not `node_modules`), CommonJS and ES modules, declared as `function NAME(`, `async function NAME(` or `export function NAME(` **at the start of a line** (top level). The SDK puts `NAME = timed(NAME)` at the start of line 1 of that file as Node loads it; declared functions exist before the file's first line runs, so every caller and every route registered with the function gets the timed one. Line numbers do not change.
- Not reached: `const NAME = () => …`, class methods, nested functions, TypeScript run directly by Node, Bun (the SDK says `PRIOBY_COUNT is not available under Bun`).
- The timed function keeps its `name` and `length` (Express reads `length` for error handlers). An `async` function returns a new promise that settles like the original; an unhandled rejection stays unhandled.
- Cost: one stack capture per call. Count functions called up to some thousands of times a second, not a hot inner loop.

## Memory

V8's sampling heap profiler, in the process (`node:inspector`, one sample per ~32 KiB, live objects only). When V8 inlines a hot function into its caller, its memory is shown under the caller. Starting Node with `--no-turbo-inlining --no-maglev-inlining` keeps the names, at a measured cost of 2–8.5% requests in the lab.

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
  - Do not set it in an app with busy Worker threads: the preload does not run in them, so each busy Worker's samples grow by about 0.2 MB a second and are never emptied. Leave it out there; the SDK still names CPU, with inlined functions credited to their caller.

What it names:

- **CPU per JavaScript function** (`prioby_cpu`, `samples/count` and `cpu/nanoseconds`), with file and line, from JavaScriptCore's own sampler (`bun:jsc`) at 19 Hz, Parca's rate. The eBPF agent cannot name Bun's JIT code, so the app page lists the app's functions from this series (labelled **JS CPU (Bun SDK)**); the apps list keeps the agent's CPU, which counts every thread and native time.
- **Waits per function** (`prioby_async`): `fetch`, `node:http`/`https`, `pg` and `ioredis` as in Node, and Bun's own clients: `Bun.sql`, `postgres` (postgres.js), `Bun.redis` and `redis` (node-redis 5). `Bun.sql` and postgres.js run a query when it is awaited; the stack is taken when the app makes the query, so the function that made it is named.
- Memory is off: Bun's inspector has no `HeapProfiler.startSampling`, and the startup line says `memory: off (…)`. `PRIOBY_COUNT` is not available.
- With no `node_modules` folder in the working folder or above it, Bun would install a package from npm the first time it is looked up. The SDK then does not look for `pg`, `mysql2`, `ioredis`, `mongodb`, `@grpc/grpc-js`, `postgres` or `redis`, so it does not slow the start, and **does not hook them**: an app that relies on Bun's auto-install gets no names for those libraries' calls. `Bun.sql`, `Bun.redis`, `fetch` and `http`/`https` are hooked either way.

Cost of the sampler alone (a prototype of it, without the rest of the SDK: no hooks, no encoding, no upload): a `Bun.serve` app and its load generator in their own containers at one CPU each, 16 clients, 4 interleaved rounds of 10 s. Server CPU per request: 101–104 µs off, 100–105 µs with the 19 Hz sampler and `BUN_JSC_useSamplingProfiler=1`, the same as off within the spread of the rounds; 9.3k–9.96k requests a second in every case; +1.2 MB memory. The sampler counts only while JavaScript runs, so an app that waits most of the time sends few samples.

The whole SDK, on against off (the same setup, the SDK's hooks and uploads included, `BUN_JSC_useSamplingProfiler=1`; 4 interleaved rounds): server CPU per request 100.8 µs off, 102.8 µs on (+2.0%, within the rounds' spread of about 4%); 9.6k–10.0k requests a second either way. Memory: +13.9 MB (51 → 65 MB), nearly all from modules the SDK loads under Bun as under Node (`node:http`/`https` about 10 MB, `node:zlib`); the sampler itself adds about 1 MB.

Still not named under Bun:

- Bun's native time with no JavaScript on the stack (its HTTP server, JSON, garbage collection): it stays in the agent's CPU as kernel frames and addresses. The collector's own network waits stay `[not unwound]`; the SDK's waits carry the names.
- Worker threads: the preload does not run in them. Only the main thread is sampled, and a Worker's calls are not timed (see above for `BUN_JSC_useSamplingProfiler` with busy Workers).
- Anonymous functions show as `<anonymous>` with file and line, and the page merges them by name; a `Bun.serve` handler named `fetch` merges with the global `fetch`.
- A function whose last statement is `return f()` has no frame of its own (JavaScriptCore tail calls).
- An app that keeps an `AsyncLocalStorage` context active loses the callers of its waits.
- Timers, Prisma, raw sockets and `bun:sqlite` have no wait hook (`bun:sqlite` calls are synchronous, so they should show as CPU under the caller).

Tested with Bun 1.3.14 on Linux arm64 (`oven/bun:1.3.14-slim`). `bun:jsc` is an internal, undocumented module, and `BUN_JSC_useSamplingProfiler` a JavaScriptCore option; a later Bun can change either.

## Self-check

```sh
node sdk/node/index.cjs   # prints "self-check ok"
bun sdk/node/index.cjs    # under Bun: prints "self-check ok"
```

It also runs a small app with the SDK on against an unreachable server, a broken `pg` and a failing stack capture, and checks that the app runs to the end and that its own error stacks are unchanged. A second app uses fakes shaped like `mysql2` (callback, promise, pool, no callback), `ioredis` (commands sent again at connect) and `mongodb`, more than 50 operations, and `PRIOBY_COUNT` on CommonJS and ES module functions, against a local server; it checks the callers, `operation` labels, call counts and the `other` label in what was sent. Under Bun it runs a busy function with the SDK on, in a folder with no `node_modules`, and checks that `prioby_cpu` names it, that no npm package is looked up, and that with the SDK off the sampler started by `BUN_JSC_useSamplingProfiler=1` is stopped.
