# Prioby SDK spec (L3, plan.md P12, D20)

Status: **draft for review** (2026-12-16). SDKs for Node, Python, Ruby, Java and .NET were built against this draft (Bun uses the Node SDK); what they do and what they measured: [docs/sdk/](sdk/README.md), NOTES P13–P18. Where the build changed the draft, §6 says so.

## 1. Purpose and scope

The eBPF collector (L1) names the function behind a wait when the waiting thread's stack holds that function. It cannot name the function when:

- an **async call** returns before the wait (Node, Bun, Python asyncio callers, Java `CompletableFuture`, .NET `async`), or
- the data lives **inside the runtime**: heap memory (Java, .NET, Python, Node, Ruby), or call counts of JIT-compiled functions (Metric B2).

An SDK is an opt-in library, loaded with one line, that reports exactly these three things. Nothing else.

**Must not duplicate the eBPF-only signals** (plan §3.3): fsync timing and counts, wait cause from the kernel stack, DB/network time per port (`fireweave_net`), CPU names for native code. An SDK never times a socket or a disk write itself.

## 2. Activation

- Off unless `PRIOBY_SDK_ENABLED=1`. With the variable unset, loading the SDK does nothing (no threads, no hooks, no memory).
- One activation line per runtime:

| Runtime | Line |
|---|---|
| Node | `node --require @prioby/sdk app.js` |
| Python | `import prioby` in `sitecustomize`, `python -m prioby app.py`, or `python -m prioby -m <module>` (`prioby-run`) |
| Ruby | `ruby -rprioby app.rb` |
| Java | `-javaagent:prioby.jar` |
| .NET | `DOTNET_STARTUP_HOOKS=/path/Prioby.dll` |
| Bun | `bun --preload @prioby/sdk app.ts` |

Package names are placeholders; names and registries are decided in P20.

- Configuration (environment only): `PRIOBY_SERVER` (Parca base URL, default `http://parca:7070`), `PRIOBY_FLUSH` (seconds, default 10), `PRIOBY_VERSION` (the app's build version, see §5), `PRIOBY_SERVICE` (the `service` label), `PRIOBY_TOKEN` (sent as `Authorization: Bearer <token>`).
- **Never stops the app.** Every failure of the SDK (start, a hook on an unexpected library version, stack capture, upload) is caught and logged to stderr; the app keeps running. Uploads time out after 10 s and are not retried; a finished program waits at most 10 s for the last one.
- **One startup line** on stderr, naming the server, the hooks that attached and whether memory is on, e.g. `prioby: sdk 0.1.0 on, sending to http://parca:7070; hooks: pg, fetch, http, https; memory: on`.
- **Forking servers** (gunicorn, Puma cluster): each child process starts its own upload thread (Python `os.register_at_fork`, Ruby `Process._fork`).

## 3. Wire format

The collector's format (`collector/writer.go`), so one server path serves both:

- `POST {PRIOBY_SERVER}/api/profiles/writeraw`, `Content-Type: application/json`.
- Body: `{"series": [{"labels": {"labels": [{"name": …, "value": …}, …]}, "samples": [{"rawProfile": "<base64 of gzip pprof>"}]}]}`.
- One pprof per series per flush; `__name__` label = the profile type (§4). Labels sorted by name.
- The Parca endpoint has **no authentication** (SECURITY.md). The SDK sends no secrets; it must not send request data, arguments or payloads.
- On error: drop the batch, log once per minute, never block or slow the app. Memory bound: at most one pending batch.

Parca v0.30.1 offers only `WriteRaw`, `Write`, `WriteArrow` and pull scraping (`parca.yaml` `scrape_configs`). It has **no Pyroscope-compatible `/ingest` endpoint** (checked in `upstream/parca/proto/parca/profilestore/v1alpha1/profilestore.proto`), so Pyroscope SDKs cannot be pointed at Parca as they are.

## 4. Profile types

All new types use `prioby_*` (plan §0). Sample types follow the collector: a value type plus `calls/count`.

| `__name__` | Sample types | Stack | Value |
|---|---|---|---|
| `prioby_async` | `async_wait/nanoseconds`, `calls/count` | the **initiating** function's stack, captured when the async call starts | time from start of the call to its completion |
| `prioby_memory` | per runtime: `alloc_space/bytes` and/or `inuse_space/bytes` | allocation stack | bytes |
| `prioby_calls` | `calls/count` | the function's stack | number of calls (only for functions the user lists, §6) |

## 5. Labels

| Label | Value |
|---|---|
| `__name__` | the profile type |
| `comm` | process name, as the kernel reports it (`/proc/self/comm`) so SDK and collector series join |
| `pid` | process id |
| `container_id` | from `/proc/self/cgroup`, same parsing as the collector; empty outside containers |
| `version` | `PRIOBY_VERSION` if set; the clean source for comparing builds (plan §5.4) |
| `kind` | `prioby_async` only: `db` or `http` (from the hooked client library) |
| `service` | `PRIOBY_SERVICE` if set |
| `sdk_version` | the SDK's own version (0.1.0) |

No user-supplied free-form labels in v1 (cardinality).

## 6. What each SDK hooks

- **Async attribution** (the libraries hooked as built, with tested versions: [docs/sdk/README.md](sdk/README.md)): wrap the runtime's DB and HTTP client entry points (e.g. Node `pg`, `fetch`/`http`; Python `asyncpg`, `aiohttp`/`httpx`; Java `HttpClient.sendAsync`, JDBC; .NET `HttpClient`, Npgsql; Ruby `pg`, `Net::HTTP`). At call start, capture the stack (the initiating function); at completion, record the duration against that stack. The runtime's context mechanism carries the start record across awaits: Node/Bun `AsyncLocalStorage`, Python `contextvars`, Ruby fiber-locals, Java context propagation, .NET `AsyncLocal<T>`. If a runtime cannot attribute the wait to the initiating function, the SDK says so and the language stays a gap (P13–P18 prompt).
- **Memory:** the runtime's own heap profiler; no allocation hooks of our own. As built (NOTES P13–P18):

| Runtime | Source | Value | Limit found |
|---|---|---|---|
| Node | V8 sampling heap profiler (`node:inspector`) | `inuse_space` | inlined functions are reported under their caller |
| Bun | none | — | `HeapProfiler.startSampling` missing; memory off |
| Python | `tracemalloc`, 0.2 s of every 10 s | `inuse_space` of objects allocated in the window | always on: 10–17× slower allocation, so duty-cycled |
| Ruby | `ObjectSpace.trace_object_allocations`, 0.2 s of every 10 s | `inuse_space`, one frame (the owning method) | no stack, only the allocation line |
| Java | JFR `jdk.ObjectAllocationSample` | `alloc_space` (delta) | allocation rate, not live bytes |
| .NET | EventPipe GC `AllocationTick` via TraceEvent `TraceLog` | `alloc_space` (delta) | needs two MIT dependencies; no line numbers |

- **What async each SDK hooks, as built:** Node/Bun `pg`, `fetch`; Python `asyncpg`, `aiohttp`; Ruby `pg`, `Net::HTTP`; Java `HttpClient.send` (from JFR `jdk.ThreadPark`, no wrapping); .NET none (the collector names .NET async waits).
- **Call counts:** opt-in list of function names (`PRIOBY_COUNT=fn1,fn2`); counted by wrapping those functions. Off by default. **Not built (2026-12-16):** wrapping a function by name needs a way into the module that defines it, which the lab apps do not give (functions private to a Node ES module or to the running `__main__` module), and Java and .NET would need bytecode changes. Open for the owner: drop from v1.0, or design it per runtime.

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
| Call counts | none | — | **Build** |
| Transport | Pyroscope SDKs push to Pyroscope's own ingest API, which Parca does not have (§3) | — | **Build** (small: §3) |

**Proposed B12 decision:** build the SDKs; reuse only each runtime's heap profiler for memory. Record as a decision in plan §7 after review. The SDKs were built this way; `@datadog/pprof` was not needed (Node's own `node:inspector` heap sampling was enough).

## 8. Tests (per SDK, P13–P18 gate)

- With `PRIOBY_SDK_ENABLED=1` on the language's lab app: the async DB and HTTP functions are named in Parca (`prioby_async`), memory where planned (`prioby_memory`).
- `fireweave_net` / `fireweave_fsync` verdicts unchanged (judge, SDK off vs on).
- Request rate SDK off vs on, same load.
- `PRIOBY_SDK_ENABLED` unset: no new threads, no series written.
- Scored by `fw-judge.mjs` as their own rows (P19).
