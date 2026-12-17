# Prioby SDK: Node.js and Bun

Names the function that started each database query and HTTP request (`prioby_async`), and reports live memory by allocation stack (`prioby_memory`, Node only). One file, no dependencies: [`sdk/node/index.cjs`](../../sdk/node/index.cjs). Node 20 or newer. Settings, memory and cost for all languages: [README](README.md).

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
| global `fetch` (undici) | `fetch` | `http` | Node 20, 24 |
| `node:http`, `node:https` | `request`, `get` (also `import { request } from "node:http"`) | `http` | axios 1.22.0 and node-fetch 3.3.2: caller named; plain `http.get`: caller named |
| `@grpc/grpc-js` | the unary methods of clients made by `loadPackageDefinition` and `makeClientConstructor` (`makeGenericClientConstructor`); time until the callback | `grpc` | 1.14.7: caller named |

- The stack is taken when the call starts, so it holds the function that made the call even though that function returns before the wait.
- `http`/`https`: the time runs until the response has been read to the end. A response the app never reads is not counted.
- `got` (16.3.2 tested): its requests are counted, but under got's own functions (`flush`, `_makeRequest`), not the app function: got starts the request later, from its own queue.
- A call made inside another hooked call (fetch inside a library that uses `http`) is counted once.
- Uploads run one at a time and do not keep a finished program running, except for an upload already under way: if the server does not answer, a program that ends waits up to 10 s for it.
- Not hooked: `mysql2`, `ioredis`, `mongodb`, Prisma, `undici.request` used directly, gRPC streams.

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

It also runs a small app with the SDK on against an unreachable server, a broken `pg` and a failing stack capture, and checks that the app runs to the end and that its own error stacks are unchanged.
