# Prioby SDK: Node.js and Bun

Names the function that started each `pg` query and `fetch` call (`prioby_async`), and reports live memory by allocation stack (`prioby_memory`, Node only). One file, no dependencies: [`sdk/node/index.cjs`](../../sdk/node/index.cjs).

## Node.js

```sh
PRIOBY_SDK_ENABLED=1 PRIOBY_SERVER=http://parca:7070 node --require /path/to/sdk/node/index.cjs app.js
```

- Async: wraps `pg` `Pool.prototype.query` and `Client.prototype.query` (the app's own copy, resolved from the working folder) and global `fetch`. The stack is taken when the call starts, so it holds the calling function even though the function returns before the wait.
- Memory: V8's sampling heap profiler in-process (`node:inspector`, one sample per ~32 KiB, live objects only).
- Limit: when V8 inlines a hot function into its caller, its memory is reported under the caller. Starting Node with `--no-turbo-inlining --no-maglev-inlining` keeps the names, at a measured cost of 2–8.5% requests in the lab (NOTES "P13").
- Not covered: other clients (`mysql2`, `http.request`, `undici` used directly).

## Bun

The same file, with `--preload`:

```sh
PRIOBY_SDK_ENABLED=1 PRIOBY_SERVER=http://parca:7070 bun --preload /path/to/sdk/node/index.cjs server.ts
```

Async DB and HTTP functions are named as in Node. Memory is off: Bun's inspector has no `HeapProfiler.startSampling`, and the SDK logs `prioby: memory off: …` once.

## Self-check

```sh
node sdk/node/index.cjs   # prints "self-check ok"
```
