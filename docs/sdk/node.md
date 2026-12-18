# Prioby SDK: Node.js and Bun

Names the function that started each database query and HTTP request (`prioby_async`), reports live memory by allocation stack (`prioby_memory`, Node only), and, if you ask, counts calls of your own functions exactly (`prioby_calls`). One file, no dependencies: [`sdk/node/index.cjs`](../../sdk/node/index.cjs). Node 20 or newer. Settings, memory and cost for all languages: [README](README.md).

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

The same file, with `--preload`:

```sh
PRIOBY_SDK_ENABLED=1 PRIOBY_SERVER=http://parca:7070 bun --preload /opt/prioby/index.cjs server.ts
```

Or in `bunfig.toml`: `preload = ["/opt/prioby/index.cjs"]` (not tested). Database and HTTP calls are named as in Node. Memory is off: Bun's inspector has no `HeapProfiler.startSampling`, and the startup line says `memory: off (…)`.

## Self-check

```sh
node sdk/node/index.cjs   # prints "self-check ok"
```

It also runs a small app with the SDK on against an unreachable server, a broken `pg` and a failing stack capture, and checks that the app runs to the end and that its own error stacks are unchanged. A second app uses fakes shaped like `mysql2` (callback, promise, pool, no callback), `ioredis` (commands sent again at connect) and `mongodb`, more than 50 operations, and `PRIOBY_COUNT` on CommonJS and ES module functions, against a local server; it checks the callers, `operation` labels, call counts and the `other` label in what was sent.
