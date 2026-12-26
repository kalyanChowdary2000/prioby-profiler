# The Prioby page's HTTP API

Everything the Prioby page shows comes from these endpoints of `ui/server.mjs`, so scripts can use them too. All are `GET`; a question too long for an address (an app of many containers: its query names each one) can go to `/api/…` as a form in a `POST`. Anything else is `405`. Responses are JSON unless noted, with `Cache-Control: no-store`.

- **Login:** with `UI_USER`/`UI_PASSWORD`, `UI_USERS` or `UI_TOKEN` set ([ui.md](ui.md#login)), every path except `/healthz` needs `Authorization: Basic …` (any of the logins) or `Authorization: Bearer <UI_TOKEN>`; without it the answer is `401`. Every login sees every app (no scope per app or namespace); for single sign-on, put an SSO proxy (oauth2-proxy) in front.
- **Logs:** the server prints one line per request answered with an error (4xx, 5xx, with its message) or slower than 5 s.
- **Load on Parca:** Parca serves the page with the same CPU that takes in the data, so the page asks as little as it can. At most 8 Parca queries run at a time. Within one request each merge runs once (`/api/app` merges each of its about 38 queries once: CPU, calls, the slowest calls, each wait kind's time and calls, memory, off-CPU; `/api/compare` asks 100 to 300, by how many kinds of waits the app has, because it reads each side in ten parts). The answers of all endpoints that work on many profiles (`/api/app`, `/api/apps`, `/api/compare`, `/api/function`, `/api/steps`, `/api/dests`, `/api/latency`, `/api/sdk`, `/api/fnseries` and `/api/slow`) are shared by URL: one still running serves every reader who asks for it, and it is kept 10 s after it arrives (a second reader, a reload or Live mode costs nothing more). The queries of other endpoints stop when the browser goes away. The profile types are kept a minute (never an empty or failed answer). Counted for an app with most kinds of waits: its page asks 136 queries (the app, its load lines, its slowest calls), and the page of one of its functions 130 to 190.
- **Time limit:** a request that Parca has not answered in 60 s stops with `504` and says so: pick a shorter time range, or try again when Parca is less busy.
- **Errors:** `{"error": "<message>"}` with `400` (bad parameter), `404` (no data for that app or query), `413` (a profile too large for the page's memory: [ui.md](ui.md#reading-the-flame-graph)), `502` (Parca failed or cannot be reached; the message says which, and what to check) or `504` (Parca took longer than 60 s).
- **Time range** (every endpoint that reads profiles): `from` and `to` in epoch milliseconds, or `since` (`15m`, `6h`, `2d`; default `1h`) ending now. At most 7 days (`400` beyond).
- **Patterns** (`match`, `hide`): a regular expression of at most 200 characters, with no `+`, `*` or `{…}` after a group (`(a+)+`), back-reference, look-around (`(?=…)`) or count above 9 (`.{0,80}`), that takes at most 2 s for all names together (`400` otherwise); or, for `match`, a name: `own-files`: functions in the app's own source files (JavaScript, TypeScript, Python, Ruby), not `node_modules`, `site-packages`, gems, the runtime (`node:`, `bun:`, `[native code]`) or the standard library; `own-code` and `own-native`: what `/api/app` picks for `auto`.
- **Function names:** a generic name (`<anonymous>`, `<lambda>`, `execute`, `then`, `run`, `call`, `map`…, and under Bun a callback such as `router.get("/", ...)`, `inside withRequestId`, `(module)`, `GET` or a handler named `fetch`) with a source file is keyed with the last three parts of its file's path, `<anonymous> (src/http/request-id.ts)`, so unrelated functions do not merge.
- **Query** (`query`, `calls`): a Parca query, `<profile type>{<label matchers>}`, for example `prioby_net:net_wait:nanoseconds:calls:count:delta{container="shop"}`. The profile type must be one `/api/types` lists. `calls` is the matching calls type (`prioby_net:calls:count:calls:count:delta{…}`), optional.
- **Units:** `unit` is the profile type's sample unit; waits and CPU are `nanoseconds` (agent CPU samples are stored as count × period).
- **Ranges of slices:** `points` are `[sliceStartMs, value, calls]`; `width` is a slice's length in ms. Slices are whole 10 s windows, the last ending on the last whole window.

## Profiles and labels

| Endpoint | Parameters | Response |
|---|---|---|
| `/api/types` | none | `{types: [{id, unit, name, sampleType, sampleUnit, periodType, periodUnit, delta}]}`: every profile type in Parca; `id` is the type part of a query |
| `/api/labels` | time range | `{labels: [name]}` |
| `/api/values` | `type` (a type `id`), `label`, time range | `{values: [[value, total]]}`, largest total first |
| `/api/chart` | `query`, `calls`, `by` (label names, comma-separated), time range | `{step, unit, delta, series: [{labels, total, points: [[ms, value, calls?]]}]}`: one series per value of the `by` labels, about 150 points, largest first |
| `/api/flame` | `query`, `min` (share under which boxes are merged, default 0.001), `fn` (only stacks through this function), `invert=1` (bottom-up: from where the time is spent to its callers), `hide` (a regular expression: frames left out), time range | `{unit, delta, sampleType, tree}`; a node is `{n: name, v: value, s: self, f: file, l: [[line, value]], c: [children], other?}`. With `delta: false` (snapshots, such as memory in use) the values of all snapshots in the range add up: compare shares |
| `/api/pprof` | `query`, time range | the merged profile as a gzipped pprof file: `Content-Type: application/vnd.google.protobuf`, `Content-Disposition: attachment; filename="<type>-<sampleType>-<from>.pb.gz"`. Open it with `go tool pprof`, speedscope or any pprof reader |

Download a profile for `go tool pprof`:

```sh
curl -fo net.pb.gz 'http://localhost:7171/api/pprof?since=1h&query=prioby_net:net_wait:nanoseconds:calls:count:delta%7Bcontainer%3D%22shop%22%7D'
go tool pprof -top net.pb.gz
```

## Apps and functions

| Endpoint | Parameters | Response |
|---|---|---|
| `/api/apps` | time range | `{from, to, dataFrom, buckets, apps: [{container, version, namespace, unit, nodes, cpuNs, last, collector, netNs, netCalls, fsyncNs, fsyncCalls, memBytes, memKind, allocBytes, runtime, sdk, spark}]}`: every app with CPU samples, per version and Kubernetes `namespace` (`""` outside Kubernetes). `container` is the app's name, which the other endpoints take: the container's, or in Kubernetes `<workload>/<container>` where the two differ (`orders/app`). `unit`: `container` is a systemd unit (`shop.service`), a program outside containers. `spark.<field>` is that field in `buckets` (at most 40) slices of the range. `dataFrom`: the first CPU data in the range (ms; Parca keeps no older), or null. `collector`: a Prioby collector wrote a call of the app's (any kind: DNS and connects too), or wrote from its hosts, in the range; when false the wait fields are `null` (not measured), not 0. The collector's series are joined by `container_id`, so the waits are there even when the collector has no Docker socket (no `container` label of its own). `memBytes`: the latest memory snapshot from an SDK, or null; `memKind` says what it is: `live` (Node.js `inuse_space`, a sampled live heap), `heap` (Bun `inuse_space`: the JS heap's total size, one `[JS heap]` frame, not per function) or `window` (Python and Ruby `window_inuse_space`, with `PRIOBY_MEMORY=1`: the objects allocated during 0.2 s of every 10 s still alive, not the process's memory) or `go` (a Go app's own live heap: the latest `inuse_space` of Parca's scrape of its `net/http/pprof`, type `memory`, joined by its `container` label, on the app's most recent build only). `sdk` is not set by the collector's `-ruby-cpu` (`prioby_cpu` without `sdk_version`). `allocBytes`: bytes allocated over the range (Java, .NET `alloc_space`), or null. `runtime`: the SDK's process name (`node`, `python`, `bun`…), or null. `sdk`: the app sends SDK data |
| `/api/app` | `container` (required), `version`, `namespace`, `match` (`auto`: the app's own code; `own-files`: its JavaScript, TypeScript, Python and Ruby files; a regular expression; empty: all functions), `top` (default 15), time range | the compare output of one side against itself (below), plus `queries` (the Parca queries behind each table), `match` (what `auto` picked: `own-code`, by the rule of [compare.mjs](compare.md); `own-native` for C, C++ and Rust with source files; the pattern of a crate for Rust without; or null), `blind` (`Bun`, `Deno` or `PyPy` when the app runs on it and none of its own functions are in the data, else null), `roots` (`[{root, pattern, share, lang}]`: code namespaces seen (`lang`: `go`, `java`, `rust`, or null), most time first; `your code` first when it applies), `hot` (`[{kind, fn, ns, calls}]`: the 5 functions of the app's own code with the most wait, each wait charged to the deepest one on its stack; incoming requests, GC pauses, gRPC stream and channel waits are not waits of the code and are left out), `self` (`{<cpu or wait title>: {<fn>: value}}`: each function's own time, charged to it as the deepest frame matching `match`, with no `match` the deepest with a source file), `offCpu` (`{threshold, query, rows: [{fn, ns, calls}]}`: time off the CPU per function in scope: the collector's (`-off-cpu`: timed, with `calls`, without `threshold`), or a Parca agent's samples ÷ `OFF_CPU` (its `--off-cpu-threshold`, default 0.1): an estimate, without `calls`; null without that data) and, in `queries`, `slow` (the app's `prioby_slow` query). `404` when the app has no CPU profiles in the range |
| `/api/function` | `query`, `calls`, `fn` (required), `slices` (4 to 30, default 20), time range | `{fn, unit, delta, total, calls, file, lines: [[line, value]], callers: [{fn, v, calls}], callees: [{fn, v, calls}], width, points}` |
| `/api/steps` | `fn` (required), `query` (1 to 16, repeated), `calls` (repeated, same order; empty for none), time range | `{fn, parts: [{unit, total, calls, file, steps: [{fn, v, calls}], callers: [{fn, v}]}]}`: per query, what the function spent its time in (`(itself)`: its own code) |
| `/api/dests` | `query`, `calls`, `fn` (required), `label` (`dport`, the default; `operation`: the SDK's db calls per query; `reply`: failed calls per what happened; `op`: file I/O per `read` or `write`), time range | `{dests: [{value, port, ns, calls}]}`: the function's waits per value of the label (`dport`: Go gRPC calls carry none, `""`), at most 8, most wait first; `port` is `value`, kept for old scripts |
| `/api/latency` | `query`, `calls` (required; a `prioby_net` pair), `fn` (required), time range | `{fn, calls, buckets: [{le, calls, ns}], p50, p95, p99}`: the function's calls per latency bucket (`le`: the collector's power-of-two bound in nanoseconds, `null` for longer than 69 s; a bucket holds the calls between `le/2` and `le`), and the percentiles as the bound of the bucket each falls in |
| `/api/routes` | `query`, `calls` (a `prioby_in` pair), time range | `{routes: [{route, ns, requests, errors, p50, p95, p99}]}`: incoming requests per route (collector `-in`), the 30 with the most time; `errors`: 5xx answers; percentiles as for `/api/latency` |
| `/api/slow` | `query` (a `prioby_slow` query), `fn` (only calls through it), `match` (the function named is the deepest matching frame), time range | `{calls: [{start (ms), ns, dport, phase, proto, reply, fn}]}`: the 10 slowest single calls, slowest first |
| `/api/config` | none | `{sourceUrl, sourceStrip, traceUrl}`: the page's `SOURCE_URL`, `SOURCE_STRIP` and `TRACE_URL` |
| `/api/fnseries` | `query`, `calls`, `fn` (repeated, up to 100), `slices` (4 to 30, default 12), time range | `{unit, from, width, fns: {<fn>: [[value, calls]]}}`: one pair per slice for each function |
| `/api/starts` | time range | `{recorded, starts: [{container, namespace, version, at}]}`: when each app's own program started (`at`: Unix ms, to 10 seconds), oldest first; `recorded`: false when no collector writes starts (before v1.5.0) |
| `/api/compare` | `container`; per side (`a`, `b`) a version, or a time window `aFrom`/`aTo`, `bFrom`/`bTo` (Unix ms, from before to, at most 7 days; a version with a window narrows it to that build); `namespace`, `match` (a regular expression, `own-files`, or `auto`: judge the whole app and show its own code; none: judge the whole app and show every function), `top`, `failOver` (percent, default 25), time range (for version sides) | `{sides: {a, b}, gate: {result, why: [text], slower: [{fn, text, at, by, kind, how, ratio, parts: [n, of], next}], functions, routes, rose, notes: [text]}, regressions: [text], cpu: [{fn, a, b, ratio, gate, how, why}], waits: {<title>: [{fn, a: {calls, ns, nsPerCall}, b, ratio, gate, how, why}]}, memory, cpuTotalNs: {a, b}, unnamed, failOver, queries: {a, b}}`: the same as [`compare.mjs`](compare.md) `--fail-over`; windows are its `--a <from>/<to>`. `gate.result`: `pass`, `slower`, or `unknown` (could not compare; `why` says the reason). `gate.slower`: one entry per cause, the worst first: the function, what changed (`text`), its file and line (`at`), its caller (`by`), `how` (`time`, `calls`, `cpu`, `lock`, `failed`, `new`), B over A (`ratio`), in how many parts of B it was seen, and what to look at next. `functions`, `routes`: how many were judged (all of them, not only the `top` rows); `rose`: how many of them did more for the same work, which other traffic may explain. `notes`: B's traffic against A's, the functions new in B, what other traffic may explain, and next to something slower also what could not be judged. `regressions`: the same causes as `fn: text`. A row's `ratio` is B over A per call, or for the same work; `gate: "slower"` marks a row that got slower, by `how`; `why` says why a row was not judged or was let pass. Without `match`, the rows of "Incoming requests" are routes, not functions (`route: true`). A side without data: 404, with what there is instead. CPU rows' sides are `{ns, share, calls, nsPerCall}`. `sides.<a or b>`: `from`, `to`: the time that was compared, from its first to its last data; `cut`: true when that is less than the range because the app's pods ran another build in the rest of it (a StatefulSet with an SDK); `jsCpu`: CPU per function is `prioby_cpu`, not the agent's; `cpuFrom` says whose: `bun-sdk` (the Bun SDK's JS CPU: its series carry `sdk_version`) or `ruby-collector` (the collector's `-ruby-cpu`). Rows leave out the collector's `[not unwound]` and `[counted elsewhere]` placeholders and libc's frames (`getaddrinfo`, `epoll_wait`, `pthread_*`, with no line information); `unnamed: {cpu or <title>: {a: {total, unnamed, runtime, notUnwound}, b}}` has, per kind, the time the rows cannot show: in stacks with no named frame (JIT code, a binary with no symbols), named only by libc (`runtime`), and in those placeholders |

## SDKs and hosts

| Endpoint | Parameters | Response |
|---|---|---|
| `/api/sdk` | time range | `{senders: [{container_id, service, sdk_version, comm, version, container, db: {calls, ns}, http: {calls, ns}, grpc: {calls, ns}, <kind>: {calls, ns}, jsCpuNs, memory: [sampleType], last}]}`: apps that send SDK data, joined to their container. `jsCpuNs`: the Bun SDK's JS CPU (`prioby_cpu` with `sdk_version`; the collector's `-ruby-cpu` series are not SDK data and are left out) |
| `/api/hosts` | time range (only its last hour is read, at 10 s steps) | `{configured: [address], collectors: [{address, version, node, checks: [{name, status, detail?}], cpu, untimed: [{comm, containerId, container?, workload?, namespace?, pid, port, why, connections}], traces, netUnjoined, seriesWritten, writeErrors, windowsDropped, pendingWindows, lastWrite} or {address, error}], nodes: [{node, agent, collector}], parcaError}`: each collector's `/status` (from `PRIOBY_STATUS`), and per node the last time (ms) Parca got CPU samples (`agent`, whoever took them) and waits (`collector`). `cpu`: who samples it: `prioby`, `parca-agent` or `off`. `untimed`: connections whose calls are not timed, `why` one of `http2`, `opened-before`, `messages`, `overlap`, `one-way`. Works with Parca down (`parcaError`) |

## Other paths

| Path | Response |
|---|---|
| `/healthz` | `ok` (text). Never needs a login: for readiness probes |
| `/metrics` | Prometheus text format, for alerts ([below](#metrics)) |
| `/`, `/app.js`, `/views.js` | the page itself |

## Metrics

`/metrics` has four gauges, each over the **last 5 minutes**:

| Metric | Labels | Value |
|---|---|---|
| `prioby_app_wait_seconds` | `container`, `workload` (on Kubernetes, where its name differs from the container's), `version`, `namespace` (on Kubernetes), `kind` (`network`: database and other services; `fsync`: disk flushes) | seconds the app waited |
| `prioby_app_calls` | same | calls |
| `prioby_function_wait_seconds` | the same, and `function`; `kind` (`network`, `fsync`, `db`, `http`, `grpc`, `fs` from SDKs, then `connect`, `dns`, `failed`, `lock`, `fileio`, `runq`) | seconds waited, charged to the deepest function of the app's own code; the app page's top 5 (`hot` of `/api/app`). Incoming requests (`in`), GC pauses (`gc`) and the idle-inclusive `stream` and `chan` waits are not listed |
| `prioby_function_calls` | same | calls of that function |

Cardinality is bounded: at most 50 apps (most wait first), 2 series per app and kind, 5 functions per app. The numbers are built only when scraped, at most once a minute, in the background (a page with no Prometheus costs Parca nothing for them). Each app costs what its app page's `/api/app` does, about 38 merges, 6 apps at a time: 50 apps are about 1,900 merges a minute on Parca, so scrape it only if you alert on it. A first build can take longer than Prometheus' 10 s scrape timeout; it carries on, and the next scrape gets it. Apps on a host with no collector have no `prioby_app_*` series. Numbers older than 5 minutes are never served: then the scrape waits for fresh ones, and fails (`502`) if Parca does. `prioby_function_*` lists only apps whose own code the page can tell (`match` of `/api/app` above).

Scrape it with Prometheus (with `UI_TOKEN` set, add `authorization: { credentials: <token> }`):

```yaml
scrape_configs:
  - job_name: prioby
    scrape_interval: 1m
    static_configs: [{ targets: ["prioby-ui:7171"] }] # installed with compose.yml: ui:7171, on the network prioby_default
```

An alert when a function of your own code waits more than 200 ms per call, for 5 minutes, with at least 10 calls:

```yaml
groups:
  - name: prioby
    rules:
      - alert: PriobySlowFunction
        expr: |
          prioby_function_wait_seconds / prioby_function_calls > 0.2
          and prioby_function_calls >= 10
        for: 5m
        labels: { severity: warning }
        annotations:
          summary: "{{ $labels.container }} {{ $labels.function }}: {{ $value | humanizeDuration }} per call ({{ $labels.kind }})"
```

The same for a whole app: `prioby_app_wait_seconds / prioby_app_calls > 0.2 and prioby_app_calls >= 10`.
