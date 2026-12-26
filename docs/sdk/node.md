# Prioby SDK: Node.js and Bun

Names the function that started each database query, HTTP request and file sync (`prioby_async`), reports live memory by allocation stack (`prioby_memory`; under Bun the heap total only), under Bun the CPU time of each JavaScript function (`prioby_cpu`, [Bun](#bun): the collector names Bun's functions without this SDK), and, if you ask, counts calls of your own functions exactly (`prioby_calls`). One file, no dependencies: [`sdk/node/index.cjs`](../../sdk/node/index.cjs). Node 20 or newer. Settings, memory and cost for all languages: [README](README.md).

## Turn it on

Install it from npm and load it before the app. It works for CommonJS and ES module apps:

```sh
npm install prioby
node --require prioby server.js
```

Under Bun ([more below](#bun)):

```sh
bun add prioby
BUN_JSC_useSamplingProfiler=1 BUN_JSC_useTailCalls=0 bun --preload prioby server.ts
```

The name `prioby` is looked up from the folder the app starts in, so start it where its `node_modules` is. **In a monorepo** install it in the app's own package, as one of its `dependencies`: when only the root's `package.json` has it, or as a dev dependency, an install for production or for one package leaves it out, and the app then does not start. In an image's environment (`NODE_OPTIONS`, `BUN_OPTIONS`) write the full path, `/app/node_modules/prioby/index.cjs`, **after** the install step: with the name, every `node`, `npm` or `bun` started in another folder stops (Bun, where there is no `node_modules` folder, downloads the package at each start instead). `prioby@next` is the latest commit on `main` (published on every push, for testing); the default is the latest release.

Without npm, or for one path that works from any folder, copy `sdk/node/index.cjs` into the image. The rest of this page uses that path, `/opt/prioby/index.cjs`; with the package it is `<app folder>/node_modules/prioby/index.cjs`.

| How the app starts | Add |
|---|---|
| `node server.js` | `node --require /opt/prioby/index.cjs server.js` |
| Any launcher (`npm start`, PM2, nodemon, a framework CLI) | `NODE_OPTIONS="--require /opt/prioby/index.cjs"` in the environment. Every Node process that inherits it loads the SDK, `npm` itself included (two startup lines with `npm start`); each sends its own data |
| npm script | `"start": "node --require /opt/prioby/index.cjs server.js"` in `package.json` (only the app loads it) |
| PM2 | in `ecosystem.config.js`: `node_args: "--require /opt/prioby/index.cjs"` and the `PRIOBY_*` variables under `env`. **Cluster mode:** PM2 sets `env` only after a worker has loaded the SDK, which then stays off: set the `PRIOBY_*` variables in the environment PM2 itself starts with (tested with `pm2-runtime` 7.1.4 on Node 22 and 24) |

Always also set `PRIOBY_SDK_ENABLED=1` and `PRIOBY_SERVER` (it must be reachable from the app: [README](README.md#reaching-the-parca-server)). `PRIOBY_SERVER` may be written as the collector's `PARCA` is, `10.0.0.5:7070`: without a scheme the SDK adds `http://`, and a trailing `/` is dropped. The startup line shows the address it uses.

**The file must be in the image.** `--require` of a file that is not there stops Node before the app starts, whatever `PRIOBY_SDK_ENABLED` says (`PRIOBY_SDK_ENABLED` only switches off an SDK that is loaded). If the same environment reaches images without the file (shared Helm values, a base config), use this line instead; it loads the SDK when the file is there and does nothing when it is not (Node 20 and newer, tested on 20, 22 and 24):

```sh
NODE_OPTIONS="--import=data:text/javascript,await(import('file:///opt/prioby/index.cjs').catch(()=>0))"
```

Under Bun a missing `--preload` file stops the app too (`error: preload not found`). A file of two lines that [lets the app start without the SDK](#without-a-change-to-the-apps-repository) is below.

**HTTPS with a private CA.** Node does not read `SSL_CERT_FILE`. Give the CA file to the app with `NODE_EXTRA_CA_CERTS=/path/to/ca.pem` (Node and Bun read it at start). Without it the SDK logs, for example, `prioby: writeraw: self-signed certificate (a private CA: start the app with NODE_EXTRA_CA_CERTS=/path/to/ca.pem)`.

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
prioby: sdk 1.4.1 on, sending to http://parca:7070; hooks: pg, fetch, http, https, fs; memory: on
```

It comes one second after the start (at the end of a program that is shorter), with the libraries that the app has loaded by then. One that is loaded later is named in a line of its own: `prioby: also hooked: mysql2`.

## What it hooks

| Library | Hooked | Kind | Tested |
|---|---|---|---|
| `pg` | `Pool.prototype.query`, `Client.prototype.query` | `db` | pg 8.23.1 |
| `mysql2` | `Connection` and `Pool` `query` and `execute`, which `mysql2/promise` also calls; with a callback, a promise, or neither (time until the query's `end` event) | `db` | 3.27.0 against MySQL 8.0 under Node 22 and 24, Bun 1.3.14 and 1.5.0; fakes of its shape in the self-check |
| `ioredis` | `Redis` and `Cluster` `sendCommand`, which every command calls, each one of a pipeline or `multi()` too; a command sent again (queued before connect, cluster redirect) is counted once. The app gets ioredis's own promise | `db` | 6.2.0 and 5.11.1 against Redis and a Redis Cluster of three nodes, under Node 24, Bun 1.3.14 and 1.5.0 |
| `mongodb` | the driver's `executeOperation`, which every collection, database and cursor call goes through (a cursor's later batches too) | `db` | 7.10.1 (a fake of its shape in the self-check; the real package against an unreachable server); mongoose 9 (driver 7.9.1) against MongoDB 7 under Node 22 and Bun 1.5.0 |
| global `fetch` (undici) | `fetch` | `http` | Node 20, 24 |
| `undici` (the npm package: Elasticsearch 8 and other clients) | `request` of every `Client`, `Pool` and `Agent` (`Dispatcher.prototype.request`), and the module's `request` and `fetch` | `http` | 8.14.1 under Node 22 and 24; a fake of undici 5–7's shape in the self-check |
| `node:http`, `node:https` | `request`, `get` (also `import { request } from "node:http"`) | `http` | axios 1.22.0 and node-fetch 3.3.2: caller named; plain `http.get`: caller named |
| `redis` (node-redis) 5 and 6 | `sendCommand`, which every command calls, and `multi().exec()`/pipelines (one call, no `operation`) | `db` | 6.4.0 and 5.12.5 against Redis under Node 22 and 24, Bun 1.3.14 and 1.5.0: commands, transactions, pipelines and a pool's, each under its caller |
| `redis` (node-redis) 4 | each command method (`get` and `GET`; they send through a private method, not `sendCommand`), `sendCommand`, and `multi().exec()`/pipelines (one call, no `operation`). Not in `legacyMode` | `db` | 4.7.1 against Redis 7: `SET`, `GET`, `HGETALL`, `PING` and a `multi` named under their callers; a fake of its shape in the self-check |
| Prisma 5, 6 and 7 (`@prisma/client`) | every model call (`prisma.order.findMany`) and raw query (`$queryRaw`, `$executeRaw`), however it is awaited (`.then()`, `.catch()` and `.finally()` too): Prisma makes each as a lazy promise through the client's own `_createPrismaPromise`, in the app's call, and runs it when it is awaited. The SDK wraps that method in each new client (subclasses and `$extends` clients too); the stack is taken when the call is made (Prisma's runtime frames left out), the time runs from the first `await` until it settles. Queries in both forms of `$transaction` are timed one by one, each under the function that made it. `operation` is the model and action, `Order.findMany` (none for raw queries, and in Prisma 5 only inside `$transaction`). Prisma 8 is another ORM, without `@prisma/client`: not covered, and not tested (it sends its queries through `pg`, which is timed). **Prisma 7:** clients of both generators, in `node_modules` or generated into the app's source. **Prisma 5 and 6:** the client of `prisma-client-js`, in `node_modules` or in an `output` folder (this one tested with 6.19.3 under Node 22) | `db` | 7.10.1 with `@prisma/adapter-pg` under Bun 1.3.14, 1.4.4 and 1.5.0 and Node 20, 22 and 24, and 6.19.3 and 5.22.0 with and without the adapter under Bun 1.5.0 and Node 22: 22 to 24 ways to make a call (extensions, nested transactions, failing calls), each under its function with the exact count; a fake of both shapes in the self-check |
| `postgres` (postgres.js) | a query runs when it is awaited: the stack is taken when the app makes it, the time runs from the `await` | `db` | 4.3.0 against Postgres under Node 20, 22 and 24 and Bun 1.4.5; a fake of its shape in the self-check |
| `drizzle-orm` | its queries run when they are awaited, from a microtask, where no function of the app is on the stack: the SDK takes the stack when the query is made and puts it under the driver's call (`pg`, `mysql2`, postgres.js, `Bun.sql`). Seen from the second query of each query class on: the first one shows drizzle's own `then` | with the driver | 0.45.4 under Bun 1.3.14 and 1.5.0, on postgres.js, `pg` and `Bun.sql`: selects, updates, relational queries and transactions named under their callers; a fake of its shape in the self-check |
| `@grpc/grpc-js` | the unary methods of clients made by `loadPackageDefinition` and `makeClientConstructor` (`makeGenericClientConstructor`); time until the callback | `grpc` | 1.14.7: caller named |
| `node:fs` | `fsync`, `fdatasync` (callback), `fsyncSync`, `fdatasyncSync` (the thread waits: time in the call), and `sync`/`datasync` of a `FileHandle` (`fs/promises`; wrapped when the app opens its first one) | `fs` | Node 24, Bun 1.3 (self-check: all forms named under their caller) |

- **Every copy of a library is hooked, when the app loads it:** two versions of `pg`, and those of a monorepo's packages, too. A library that the app does not load costs nothing. A copy bundled into the app is out of reach. If the app then has a connection to a database's port and no library for it is hooked, the log says so (Linux).
- **ES modules tell nobody that they are loaded.** So the SDK itself loads `drizzle-orm`'s and postgres.js's query classes at the start (under Bun also Prisma's runtime), when the app has the package: it looks from the folder of the entry file, the working folder, and the workspace packages linked in their `node_modules`. `got`, `ky`, `kysely`, `stripe`, `openai` and others that are loaded as ES modules are hooked at their first call, so that one still shows the library's own functions.
- The stack is taken when the call starts, so it holds the function that made the call even though that function returns before the wait. After an `await`, the functions that called this one are gone from the stack, as in any JavaScript error: what the engine still knows is shown (the functions that wait for this one).
- `http`/`https`: the time runs until the response has been read to the end. A response the app never reads is not counted.
- `fetch` and `undici` `request`: the time runs until the call's promise settles, which is when the response headers have arrived (the call's completion, spec §4). Reading the body (`res.json()`, `body.text()`) is not in it, so the same request shows less time than through `http`/`https`.
- **Libraries that send your call later,** from a queue or after an `await` of their own, would show only their own functions. The SDK keeps the stack of your call for these: `drizzle-orm`, knex, objection, Sequelize, TypeORM, kysely, Mongoose, supabase-js, `got`, `ky`, superagent, `openai` and `@anthropic-ai/sdk` (`create()`), `stripe`, `gaxios` (Google's clients), Next.js's `fetch`, and `ioredis` with `enableAutoPipelining`. Seen under the function that called them, on Node 20, 22 and 24 and Bun 1.4.5: knex 3.3.0, Sequelize 6.37.8, TypeORM 1.1.4 and kysely 0.29.10 on `pg` and a real Postgres, got 16.3.2, ky 2.3.0, superagent 10.4.2, axios 1.23.0, stripe 23.4.0, supabase-js 2.121.0, gaxios 8.4.0, openai 7.82.1 and Anthropic's 1.25.0; Mongoose 9.13.6 on a real MongoDB on Node 24, Bun 1.3.14 and 1.5.0 (on Node 20 and 22 the stack also has Mongoose's own functions, called by yours). On Node 20 and 22 a query that a function returns without an `await` shows the caller of that function instead.
- A call made inside another hooked call (a library that calls `http` from its own hooked call, a `pg` or `mysql2` pool's query on the connection it takes for `pool.query`) is counted once. Calls made in the app's own callback of a hooked call are counted. The SDK tells them apart without `AsyncLocalStorage`, which on Node 20 and 22 would slow every `await` of the app (see [Cost](#cost)).
- **Every call is timed and counted; stacks are taken to a budget** of about 50 a second for the whole process ([Cost](#cost)). In a second with no more calls than that, each one's stack is taken and the split between functions is exact. With more, an operation that has few calls keeps all its stacks and the busy ones share the rest. The time and count of a call without a stack are shared out over the stacks of the same series, each in proportion to the calls it stands for: totals stay exact, and a function's share is an estimate on a busy app, as for the collector ([numbers](../numbers.md#exact-totals-sampled-stacks)). A series with no stack taken in an upload window keeps its time under `[not unwound]`.
- `db` series have an `operation` label: `SELECT orders` (SQL: first word and table, no values; only the first word where the end of a quoted value cannot be told, after a backslash, `$$` or a `#` comment), `GET` (Redis command), `orders.find` (MongoDB collection and command). The first 50 different operations in a process get their own label, later ones `other`. A query given as something other than text has none.
- The first upload goes out 2 s after the start. When Parca starts after the app, so that the connection fails or a proxy answers 502 or 503, the next upload has that data too. Any other failed upload is dropped.
- Uploads run one at a time. A finished program waits at most 2 s for an upload under way and 2 s more for its last batch, and does not wait again for a server that did not answer. Under Bun, whose `fetch` always keeps a program running, an upload under way has its own limit of 10 s then (2 s for the first one), and a Worker, too, ends up to 2 s later. A program that is started anew for each job (cron, a queue's consumer) cannot know that the server is silent: each one waits its 2 s.
- Uploads follow a redirect, from `http://` to `https://` for example: a 301 or 302 only to the same path on the same host (another one is mostly a login page; the log names the new address), a 307 or 308 also to another host, and then without `PRIOBY_TOKEN`.
- `PRIOBY_SERVER` can hold a login, `https://user:password@parca.example`: it is sent as Basic authentication and left out of the log. With `PRIOBY_TOKEN` set, the token is sent instead.
- **Worker threads (Node):** each one loads the SDK too and sends its own waits. Its last ones go with the main thread's next batch, so a Worker never waits for the server (they are lost after `terminate()` or `process.exit()`). The startup line and the heap profile are the main thread's: memory that a Worker holds is not shown. Under Bun see [below](#bun).
- When `fetch` refuses a call at once (a URL it cannot parse, a blocked port), the stack of the error's `cause` has two lines of the SDK in it (`runApp`, `prioby`), and so has that of an error thrown in the app's own callback of a `pg` or `mysql2` call. An `ioredis` command on a closed connection has four in its error's stack.
- The last batch is sent when the program ends by itself (its event loop is empty), and on `SIGTERM` when the app has its own `SIGTERM` listener (which then decides when to exit), waiting at most 2 s; memory alone is not sent then. With no listener of the app's, or once it has been taken away again (as execa does when its command ends; under Bun up to a second later), `SIGTERM` ends the program at once, as without the SDK, and the last batch is lost: a listener of the SDK's alone would make `SIGTERM` wait for a busy event loop. `process.exit()`, an error that nobody catches and other signals end without it: an app that fails some seconds after its start shows what it did in its first 2 seconds, when the first upload goes out; one that fails sooner shows nothing. A process that is PID 1 in a container ignores `SIGTERM` with or without the SDK.
- `PRIOBY_FLUSH` must be seconds above 0 and at most 86400; any other value prints `prioby: PRIOBY_FLUSH=… is not seconds between 0 and 86400: using 10`.

- Not hooked: Prisma's fluent calls inside an interactive transaction (`tx.user.findUnique(…).posts()`); drizzle's queries with a drizzle cache under Bun (timed, without the app's function); postgres.js cursors read with `for await`, and its `.execute()` without an `await`; after you edit a file under `bun --hot`, drizzle's queries (timed, mostly without the app's function) and the calls of a client of Prisma's `prisma-client` generator (not timed), until you restart the app or use `bun --watch`; in Prisma 6 a client of the `prisma-client` generator, which `prisma init` of 6.19 writes (the queries of its driver adapter are timed, without the app's function under Bun); `undici` `stream`/`pipeline`; gRPC streams, `mysql2` `PoolCluster`. With a Prisma driver adapter (`@prisma/adapter-pg` and others), the adapter's own `pg` or `mysql2` queries are not counted again: the Prisma call has the time.
- `fs` (file syncs): the collector times every `fsync` (`prioby_fsync`), but it can name only Node's `fsyncSync` and `fdatasyncSync`: `fs.fsync` with a callback and `FileHandle.sync()` run on a thread of Node's own, and Bun's functions have no names from outside. So this is how those disk waits get a function. The same syncs show in both, as **Disk flushes** (collector) and **File sync** (SDK).

## Count calls of your functions

```sh
PRIOBY_COUNT=listProducts,placeOrder node --require /opt/prioby/index.cjs server.js
```

Sends `prioby_calls` with `calls` (exact count) and `call_time` (nanoseconds from the call until it returns, or until its promise settles), per stack: the function is the leaf, its callers above it. The startup line shows `count listProducts placeOrder` among the hooks.

- Reached: functions of the app's own files (not `node_modules`), CommonJS and ES modules, declared as `function NAME(`, `async function NAME(` or `export function NAME(` **at the start of a line** (top level). The SDK puts `NAME = timed(NAME)` at the start of line 1 of that file as Node loads it; declared functions exist before the file's first line runs, so every caller and every route registered with the function gets the timed one. Line numbers do not change.
- Not reached: `const NAME = () => …`, class methods (an entry like `Repo.save` is named in the log: `PRIOBY_COUNT: not counted: Repo.save`), nested functions, TypeScript run directly by Node, Bun (the SDK says `PRIOBY_COUNT is not available under Bun`: Node's module hooks do not run there, and a Bun runtime plugin loads every file it matches as an ES module, which breaks CommonJS files).
- A name that no file of the app declares in this way is said in the log, after a minute or at the end of a shorter program: `PRIOBY_COUNT: nothing counted for listProduct: …`. Not in an app that starts Workers, which may have loaded the file, nor by the primary process of a cluster.
- The timed function keeps its `name` and `length` (Express reads `length` for error handlers). An `async` function returns a new promise that settles like the original and has what the function put on it (a `cancel()`); an unhandled rejection stays unhandled. Only a real promise is waited for, not one of a class of its own: a function that returns a query builder (knex, drizzle-orm, a mongoose query, postgres.js) has returned when it returns, because to wait for a builder is to run its query.
- Cost: every call is timed; stacks are taken to the same budget as for the hooks ([Cost](#cost)). A call without a stack in its upload window is shown under the function alone. Still, do not count a hot inner loop.

## Memory

V8's sampling heap profiler, in the process (`node:inspector`, one sample per ~32 KiB, live objects only). When V8 inlines a hot function into its caller, its memory is shown under the caller. Starting Node with `--no-turbo-inlining --no-maglev-inlining` keeps the names, at a measured cost of 2–8.5% requests in the lab.

`PRIOBY_MEMORY=0` turns memory off (the startup line ends `memory: off`; under Bun no heap total is sent). Unset, it is on, within these limits:

- To answer, V8 first runs a full garbage collection on the app's thread, so **every heap profile pauses the app**. Measured at one CPU (Node 24, `--cpus=1`, 3 profiles each): 52–91 ms at 58 MB of used heap, 186–198 ms at 149 MB, 318–384 ms at 300 MB, 497–739 ms at 567 MB; in an app busy at the same time, 1.6–2.0 s at 294 MB. Several CPUs make it faster (V8 marks in parallel).
- The SDK takes it at most once a minute, and no sooner than 200 times the last pause after it (so at most 0.5% of the time). Uploads in between carry no memory.
- Before each one it estimates the pause from the used heap (1 ms per MB until it has measured one, then the rate of the last one). When the estimate, or a measured pause, is over 250 ms, it turns memory off and prints once `prioby: memory turned off: a heap profile of 303 MB would pause the app about 303 ms (V8 runs a full garbage collection for it); PRIOBY_MEMORY=1 keeps it on, taken less often`. In practice memory stays on for heaps up to one or two hundred MB. V8 has one heap sampler per process: when another heap profiler is loaded in the app (Pyroscope, Datadog, Google Cloud), the SDK leaves it running for that one.
- `PRIOBY_MEMORY=1` keeps it on whatever the pause (still at most once a minute and 0.5% of the time): for a large heap that is one pause of seconds every few minutes.
- At most 2,000 stacks are sent, the biggest; the others are summed under one frame, `[smaller stacks]`.

## Cost

What the app pays, and why:

- **Per hooked call:** a wrapper, two clock reads and, for databases, the `operation` label: about 1–4 µs of CPU. Taking a stack costs 7–60 µs (it grows with the stack's depth), so the SDK takes about 50 a second in the whole process and shares the time and count of the other calls over them at each upload, as the collector does ([What it hooks](#what-it-hooks)). The first second of a burst has more: 100 to 200 with one operation, 1,100 with 20 operations and 20,000 calls. In an app with Prisma, every call of a database driver also reads the top 10 frames of its stack, to tell the queries of Prisma's own driver adapters.
- **`AsyncLocalStorage` on Node 20 and 22, only where nothing else helps.** It turns on promise hooks for the whole process there, and every `await` gets slower, hooked or not: 1 million of them took 164 to 213 ms instead of 45 to 54, 0.14 µs more for each. The SDK does without it until the app sends a request through `got`, supabase-js, `openai`, `@anthropic-ai/sdk`, `stripe` or `gaxios`, which lose the app's function in any other way (Next.js uses it itself). To load these libraries costs nothing. Node 24 does not have that cost (38 to 43 ms, and 46 to 62 with the SDK).
- **Uploads:** the first after 2 s, then every 10 s; one series per turn of the event loop, gzip on Node's thread pool, at most 2,000 call stacks per upload (the calls of more are shared out like those without a stack) and 2,000 memory stacks.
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

The same package. The start command (`bun src/index.ts`, `bun --watch src/index.ts`) stays as it is:

1. In the app's folder, the one with its `package.json`: `bun add prioby`. Later, `bun update --latest prioby` updates it.
2. Five variables in the app's environment. Restart the app after setting them.

```yaml
# docker-compose.yml, the app's service
environment:
  PRIOBY_SDK_ENABLED: "1"
  PRIOBY_SERVER: http://parca:7070
  BUN_OPTIONS: --preload=prioby
  BUN_JSC_useSamplingProfiler: "1"
  BUN_JSC_useTailCalls: "0"
```

- Bun looks for `prioby` from the folder it starts in: `apps/api` in a monorepo (Compose: `working_dir`). When it starts in another one, write the path: `--preload=/app/apps/api/node_modules/prioby/index.cjs`. Where `node_modules` does not have the package, every `bun` with this variable stops with `error: preload not found "prioby"`, also with `PRIOBY_SDK_ENABLED=0`: in a Dockerfile set `BUN_OPTIONS` after the install step. Where there is no `node_modules` folder, there or above, Bun downloads the latest `prioby` from npm at each start instead.
- `BUN_OPTIONS` adds `--preload` to every `bun` started with that environment (tested with `bun app.ts`, `bun --watch app.ts`, `bun run <script>` and `bun install`). It has to be in the environment itself: from a `.env` file Bun reads it too late. Write it with `=`: with a space (`--preload prioby`) `bun install` fails, and `bun run` prints its usage text and exits 0 without starting the app. `bun --preload prioby server.ts` does the same for one command; `preload = ["prioby"]` in the `bunfig.toml` of the folder Bun starts in works too.
- `import "prioby"` as the app's first line also works, but names less: before Bun 1.5, calls of functions that the app imports by name from `node:http`, `node:fs` or `undici` are not timed.
- `BUN_JSC_useSamplingProfiler=1` keeps the names of inlined functions. JavaScriptCore compiles a hot function into its caller; without the variable that function's time goes to the caller (in the test app, `tax` and `priceOrder` called from `chargePayment` were missing from about 99% of samples). With it, inlined functions are named too, each with its line (except while they run native math: see the list at the end of this section). Without it the SDK prints at startup `prioby: BUN_JSC_useSamplingProfiler=1 is not set: inlined functions are credited to their caller`.
- `BUN_JSC_useTailCalls=0` keeps every function on the stack. ES modules and TypeScript run in strict mode, where JavaScriptCore drops a function that ends in `return other()` before `other` runs: `const getOrders = () => db.query(…)` would never show, and its time would go to its caller. Node.js never drops them. No speed difference was measured (50 million such calls: 29–33 ms either way); only recursion about 100,000 calls deep that relied on it now ends in a `RangeError`, as it does in Node.js. Without it the SDK prints at startup `prioby: BUN_JSC_useTailCalls=0 is not set: …`.
- Both are options of JavaScriptCore, not of Bun. **Bun does not start with one it does not know, or with an empty value** (`error: invalid JSC environment variable`), so start the app once after every Bun upgrade. Both work from Bun 1.3.14 to 1.5.0.
- `BUN_JSC_useSamplingProfiler` starts JavaScriptCore's sampler every 1 ms in every JavaScript VM of the process, Worker threads included, and keeps every sample in memory. The SDK slows it to 19 Hz and empties it, but only on the thread it was loaded in:
  - Never set it without the preload: with nothing to empty it, memory grows (41.8 to 117 MB in 40 s in a test). Set it together with `BUN_OPTIONS`; a `--preload` on the command line is not passed to the `bun` processes the app starts, but the variable is.
  - Worker threads: the preload does not run in them, so the SDK adds itself to the `preload` option of every `Worker` the app starts (`new Worker(…)` and `node:worker_threads`). Each Worker then drains its own sampler, or stops it when the SDK is off, and sends its own CPU and waits under the same process, the last batch when it ends by itself (not after `terminate()` or `process.exit()`). Loading the SDK costs each Worker 12 to 30 ms of CPU at its start, 29 to 36 ms when `postgres` and `drizzle-orm` are installed (Bun 1.4.5). An app that makes Workers all the time should run Bun 1.4.4 or newer: 1.3.14 keeps the code of ended Workers, the SDK's too, in memory. A Worker started by a library that the SDK did not see (one made before the preload ran) still grows by about 0.2 MB a second when busy.

### Without a change to the app's repository

Put this second Compose file next to it, and start with both. When a new container starts for the first time, Bun takes the SDK from npm (69 KB). When it cannot, the app starts without the SDK, and its log says `prioby: not loaded: …`. Where a firewall swallows the requests to npm, each start waits for that, half a minute or more.

```yaml
# prioby.yml: COMPOSE_FILE=docker-compose.yml:/path/to/prioby.yml docker compose up -d
services:
  api:   # your service's name
    configs: [{ source: prioby, target: /opt/prioby.mjs }]
    environment:
      PRIOBY_SDK: "1.4.1"   # the version. To update: change it, then "up -d" again
      PRIOBY_SDK_ENABLED: "1"
      PRIOBY_SERVER: http://parca:7070
      BUN_OPTIONS: --preload=/opt/prioby.mjs
      BUN_JSC_useSamplingProfiler: "1"
      BUN_JSC_useTailCalls: "0"
configs:
  prioby:
    content: |
      import { profile } from "bun:jsc"
      try { await import("prioby@" + process.env.PRIOBY_SDK) }
      catch (e) { console.error("prioby: not loaded:", e.message); profile(() => {}, 1e6) }
```

`PRIOBY_SERVER` is the address [as the app reaches it](README.md#reaching-the-parca-server). It needs Docker Compose 2.23.1 or newer, and an image without a `node_modules` folder in `/opt` or `/`. If the app has `BUN_OPTIONS` of its own, write both values here.

**With `read_only: true`** Compose cannot start the container this way, and has stopped the old one by then. Save the three lines under `content` as a file, write `file: /full/path/prioby.mjs` in place of `content: |` and the lines, and set `BUN_INSTALL_CACHE_DIR` to a folder the app can write to, such as `/tmp` with `tmpfs: [/tmp]`.

The last of the three lines slows down JavaScriptCore's sampler, which nobody empties without the SDK. Tested with Bun 1.3.14, 1.4.5 and 1.5.0.

### What it names

- **Every function, by the name in your source.** Bun gives no name to an async arrow function, an async function expression or a callback, so the SDK looks them up in the app's source file while it uploads:

  | In the source | Shown as |
  |---|---|
  | `const quote = async () => {…}`, `this.quote = async …`, `class { quote = async () => {…} }`, `{ quote: async () => {…} }` | `quote` |
  | `app.get("/orders", async (c) => {…})` | `app.get("/orders", ...)` |
  | `router.get("/orders", asyncHandler(async (req, res) => {…}))` | `router.get("/orders", asyncHandler(...))` |
  | `router.route("/orders").get(async (req, res) => {…})` | `router.route("/orders").get(...)` |
  | `Bun.serve({ routes: { "/orders/:id": { GET: async () => {…} } } })` | `GET /orders/:id` |
  | `db.transaction(async (tx) => {…})` inside `createOrder` | `db.transaction(...) in createOrder` |
  | `const save = useCallback(async () => {…})` | `save = useCallback(...)` |
  | `(async () => {…})()` inside `start` | `<anonymous> in start` |
  | `export default async function () {…}` | `default` |
  | `class Order { constructor() {…} }` | `Order` |
  | `const auth = (role) => async (c, next) => {…}` (the inner function) | `<anonymous> in auth` |
  | a file's top level | `(module)` |

  What does not fit stays `<anonymous>` with its file and line, which is better than a wrong name. The page adds the end of the file's path to callbacks and other names that repeat (`router.get("/", ...) (src/routes/orders.ts)`).

  A name is text of the source: identifiers; quoted keys that read as a name or a route (`{ "by-id": … }`); and of a call's strings only a path that is its first argument, without its query (`"/orders?x=1"` gives `"/orders"`) and up to 150 characters (a longer one is left out). Other strings (an e-mail address as a key, a message) are never sent. At most 200 characters.

  Checked against TypeScript's own parser at 142,000 places in 8 projects (Hono, Nest, tRPC, Fastify, Express, Drizzle, Elysia, Excalidraw): 99.9% the same; the others differ in wording or have no name. And in 3 million sampled frames of TypeScript, Prettier, Zod, RxJS and Lodash (as they are, in a bundle, and minified): 99.9% of the 222,000 that Bun left without a name got one.

  And against 770 generated programs whose stacks are known (functions of every form nested in each other, on Bun 1.3.14, 1.4.4 and 1.5.0): of about 165,000 frames of waits on each version none had a wrong name, and at most 0.1% had none. CPU samples are harder, since Bun does not always say where in a function a sample was: on 1.5.0, 98% of 5,400 sampled stacks were right in every frame, 1.9% had a frame without its name, and 0.3 to 0.5% had a caller too few or the wrapper of an async function too many.
- **Where the source is read.** The file has to be where Bun says it is; the SDK reads and parses it in the upload, once for each new place in the code, mostly off the app's thread: it holds the event loop for 5 to 8 ms at a time per MB of the file. This takes at most 1% of the time per file. Small files do not notice; in a file of about 1 MB or more (a bundle), code that runs for the first time can show as `<anonymous>` for an upload or more, in one of 15 MB (a second each time) for some minutes.
  - **Big files.** Parsing takes, for a moment, up to 25 times the file's size in memory. A file over 20 MB, or one for which the container has too little memory left, is not read: the SDK prints `prioby: … is too big (…) to be read for the names of its functions …`, and its unnamed functions stay `<anonymous>`.
  - **A file replaced while the app runs** (a `git pull`, a deploy into the same folder, an edit under `bun --hot`) no longer is the code that runs. From then on its unnamed functions show as `<anonymous>`, not under the names of the new file, until a restart, and the SDK prints one line: `prioby: … changed after the app started: …`. `bun --watch` restarts the process, so names stay. (With `bun --hot`, use Bun 1.4.4 or newer: in 1.3 an upload that fails during a reload can stop the app's timers.) The same goes for a source edited after its bundle was built (with a source map), and for a hard link made to a file while the app runs, which looks like a change.
  - **Code that is not what its file says gets wrong names,** and the SDK cannot tell: a file that a runtime plugin (`Bun.plugin`, `onLoad`) rewrites as it loads, and code that a tool runs under a source file's name (`node:vm`, `//# sourceURL=`). Compilers for other extensions (`.vue`, `.svelte`) are safe: such files are not looked up. Code from `eval` and `new Function` is not looked up either.
  - **`bun build` bundles** work too, without a source map or with the sources still at their paths. Minified code gives the minified names. To keep them all, minify with `--minify-syntax --minify-whitespace`, without `--minify`: `--keep-names` helps only from Bun 1.5 on, and not with `async function` declarations. Leave `pg`, `mysql2`, `ioredis` and the other packages of [What it hooks](#what-it-hooks) out of the bundle (`--external pg`, or `--packages external`): the SDK cannot reach a copy inside it. `fetch`, `node:http`, `Bun.sql`, `Bun.redis` and file syncs are hooked either way. A bundle made of files that have source maps of their own is mapped back only once by Bun: its unnamed functions stay `<anonymous>`.
  - **Executables** (`bun build --compile`): give the preload with `BUN_OPTIONS=--preload=/opt/prioby/index.cjs`, or build with `--compile-exec-argv="--preload /opt/prioby/index.cjs"`; the names come from the code inside the executable. Compile without `--sourcemap`: with one, Bun reports source files that are not there. `pg`, `mysql2`, `ioredis` and the other npm clients cannot be timed in an executable, and with `--external` it does not start (`Cannot find package 'pg'`): run a bundle made with `--packages external` instead when you need them. `fetch`, `node:http`, `Bun.sql` and `Bun.redis` are timed.
  - Do not `import "prioby"` in code that is bundled: the SDK then cannot tell its own functions from the app's (it prints `prioby: the SDK is bundled into the app, …`). Load it with `--preload`.
- **CPU per JavaScript function** (`prioby_cpu`, `samples/count` and `cpu/nanoseconds`), with file and line, from JavaScriptCore's own sampler (`bun:jsc`) at 19 Hz, the collector's rate, in the main thread and in Workers. A sample with no JavaScript frame at all (Bun's native work: its HTTP server, JSON, garbage collection) is not sent: the collector's CPU samples have that time. In a sample with an app frame, the runtime's own frames (no file, `[native code]`, `node:` modules, such as `processTicksAndRejections`) are left out and their time stays with the app frames around them; a named builtin the app called (`fetch`, `JSON.parse`) stays as the leaf. JavaScriptCore shows an `async` function that has an `await` twice in a row (its body over a wrapper); the wrapper is dropped, and every real caller stays, one of the same name too (a repository's `find` under a service's `find`). Measured against the main thread's own CPU time (`/proc/thread-self/stat`) with two known functions in a 70 ms busy / 30 ms idle loop, 20 s, one CPU: total 98–100% of the thread's CPU; each function's share within 4 points of its timed share ([numbers](../numbers.md#what-a-call-is)), except for native math (below). While the SDK sends it, the app page lists the app's functions from this series (labelled **JS CPU (Bun SDK)**); the apps list keeps the agent's CPU, which counts every thread and native time.
- **Waits per function** (`prioby_async`): the libraries [above](#what-it-hooks) and file syncs (`fs`) as in Node, and Bun's own clients, `Bun.sql` and `Bun.redis`. File syncs are the only way a Bun app's disk waits get a function: the collector counts them but cannot name JavaScriptCore's frames. `Bun.sql` and postgres.js run a query when it is awaited; the stack is taken when the app makes the query, so the function that made it is named. The `BEGIN` and `COMMIT` of `Bun.sql`'s `begin()` are sent by Bun itself and are not counted; postgres.js's are.
- Memory: the heap total only. Bun's inspector has no `HeapProfiler.startSampling`, so there are no allocation stacks; the SDK sends JavaScriptCore's live heap bytes (`bun:jsc` `heapSize()`, as of its last collection) as `prioby_memory` `inuse_space` under one frame, `[JS heap]`, from the main thread. The startup line says `memory: heap total only`. `PRIOBY_COUNT` is not available ([why](#count-calls-of-your-functions)).
- With no `node_modules` folder next to or above the entry file and the working folder, Bun would install a package from npm the first time it is looked up. The SDK then does not look for `pg`, `mysql2`, `ioredis`, `mongodb`, `@grpc/grpc-js`, `undici`, `postgres`, `redis` or `@prisma/client`, so it does not slow the start, and **does not hook them**: an app that relies on Bun's auto-install gets no names for those libraries' calls. `Bun.sql`, `Bun.redis`, `fetch`, `http`/`https` and file syncs are hooked either way. Hooking a package as Bun installs it would need a runtime plugin, which loads files as ES modules (see `PRIOBY_COUNT`): not done.

### What it costs

Cost of the sampler alone (a prototype of it, without the rest of the SDK: no hooks, no encoding, no upload): a `Bun.serve` app and its load generator in their own containers at one CPU each, 16 clients, 4 interleaved rounds of 10 s. Server CPU per request: 101–104 µs off, 100–105 µs with the 19 Hz sampler and `BUN_JSC_useSamplingProfiler=1`, the same as off within the spread of the rounds; 9.3k–9.96k requests a second in every case; +1.2 MB memory. The sampler counts only while JavaScript runs, so an app that waits most of the time sends few samples.

The whole SDK, on against off (its hooks and uploads included, `BUN_JSC_useSamplingProfiler=1` and `BUN_JSC_useTailCalls=0`; an app that makes one request of its own per request, 8 clients, 30,000 to 36,000 requests a second on one CPU; 5 interleaved rounds of 6 s, medians and the range of the rounds): on Bun 1.5.0 29.4 µs of CPU per request off (26.2–33.2) and 28.0 µs on (27.4–29.9), no difference that can be measured; on 1.3.14 30.6 µs off (28.5–31.3) and 32.4 µs on (30.1–33.6), about 2 µs a request. In an earlier run it was 2.4 and 1.6 µs. An app that does more per request pays the same microseconds, so a smaller share. Memory after that load: 40 → 54 MB on 1.5.0 and 61 → 82 MB on 1.3.14, most of it from modules the SDK loads (`node:http`/`https`, `node:zlib`). In an app with many database calls and code places, 23–24 MB more on 1.5.0 and 27–34 MB on 1.3.14 after 8 minutes.

### Still not named

- Bun's native time with no JavaScript on the stack (its HTTP server, JSON, garbage collection): it stays in the collector's CPU samples, without function names, and is not in `prioby_cpu`. The collector's own network waits stay `[not unwound]`; the SDK's waits carry the names.
- **A function that is busy in native math** (`Math.sin`, `cos`, `exp`, `log`, `pow` with a fractional exponent, `%` on fractional numbers): JavaScriptCore's sampler loses it in half or more of its samples, and **its time shows under its caller** (on Bun 1.3.14 also under a builtin that ran before it, such as `now`). In an app that computes distances, the function with 79% of the CPU showed 8%. So when a function that calls such math looks slow, look at what it calls. Not affected: integer math, `Math.sqrt`, `Math.round`, strings, regular expressions, JSON, `Map`, sorting. Bun's sampler does this without the SDK too (1.3.14 to 1.5.0).
- Workers made before the SDK loaded (see above).
- A function in an array or a `?:`, and a class field's own initial value: `<anonymous>`, with `in` and the function around it when there is one, and file and line.
- On Bun 1.5, an async method with a standard (not `experimentalDecorators`) decorator; on every version, a function at the moment its `await using` disposes.
- `Bun.fetch`, also as `import { fetch } from "bun"`: a function of its own that cannot be replaced, so its calls are not timed. Use the global `fetch`.
- The app's function when a library sends its call after an `await` of its own: V8 finds it through the awaits (`at async`), JavaScriptCore does not. The SDK keeps it for the [libraries it knows](#what-it-hooks), from their first or second call on (seen with Bun 1.4.5). The stack stops at the library's function for others, and for kysely's first `execute`, objection, the `list()` of `openai` and `@anthropic-ai/sdk`, and the `COMMIT` that postgres.js and drizzle send themselves.
- Two functions of one name in different files (`list` in two repositories) share a row on the page, as under Node.
- An app that keeps an `AsyncLocalStorage` context active loses the callers of its waits.
- Timers, raw sockets and `bun:sqlite` have no wait hook (`bun:sqlite` calls are synchronous, so they should show as CPU under the caller).

Tested with Bun 1.3.14, 1.4.4 and 1.5.0 on Linux arm64 (`oven/bun:…-slim`). `bun:jsc` is an internal, undocumented module; a later Bun can change it.

## Self-check

```sh
node sdk/node/index.cjs
bun sdk/node/index.cjs
```

Each prints `self-check ok`. It also runs a small app with the SDK on against an unreachable server, a broken `pg` and a failing stack capture, and checks that the app runs to the end and that its own error stacks are unchanged. A second app, sending to `127.0.0.1:<port>/` (no scheme, a trailing `/`), uses fakes shaped like `pg` (a pool's own query on its client counted once), `mysql2` (callback, promise, pool, no callback), `ioredis` (commands sent again at connect), `mongodb`, node-redis 4, drizzle-orm, Prisma 6 and 7 (a subclass of `PrismaClient`, a query awaited twice is counted once, `.catch()` and `.finally()`, both forms of `$transaction`, a query extension and a driver adapter's query not counted again, the `at async` lines of a failed call), file syncs (every form), more than 50 operations, and `PRIOBY_COUNT` on CommonJS and ES module functions, against a local server (under Bun too, without `undici` and `PRIOBY_COUNT`); it checks the callers, `operation` labels, call counts and the `other` label in what was sent. It also checks that a burst of 2,000 calls from two functions, past the stack budget, is counted exactly with both functions named, that memory is sent, that `PRIOBY_MEMORY=0` turns it off, how a TLS failure is logged, that an invalid `PRIOBY_FLUSH` falls back to 10 s, that the last batch is sent when the program ends by itself and on `SIGTERM`, that `SIGTERM` still ends a program whose own listener is gone, a busy one too, that redirected uploads arrive, the token stays with its host and a login page gets nothing, that a login in `PRIOBY_SERVER` is sent and not logged, that a server or an address that does not answer does not hold a finished program (Node), and that no sample goes out without a stack. It also names marks in files as Bun prints them. Under Bun it makes a request from each kind of function Bun gives no name, a tail call included, from the source and from a `bun build` bundle, and checks that every one is named; it replaces the app's file while the app runs and checks that no function gets a name of the new one; and it runs a busy function (also inside an `async` function and in a `Worker`) with the SDK on, in a folder with no `node_modules`, and checks that `prioby_cpu` names all three, that `prioby_memory` has the heap total, that file syncs are sent as `kind="fs"` under their caller, that no npm package is looked up, that `PRIOBY_MEMORY=0` sends no memory, and that with the SDK off the sampler started by `BUN_JSC_useSamplingProfiler=1` is stopped. CI and the release run it in `oven/bun:1.3` and `oven/bun:1`, the newest (`scripts/check.sh`).
