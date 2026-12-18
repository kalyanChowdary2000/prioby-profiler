# The Prioby page's HTTP API

Everything the Prioby page shows comes from these endpoints of `ui/server.mjs`, so scripts can use them too. All are `GET`; anything else is `405`. Responses are JSON unless noted, with `Cache-Control: no-store`.

- **Login:** with `UI_USER`/`UI_PASSWORD` or `UI_TOKEN` set ([ui.md](ui.md#login)), every path except `/healthz` needs `Authorization: Basic …` or `Authorization: Bearer <UI_TOKEN>`; without it the answer is `401`.
- **Errors:** `{"error": "<message>"}` with `400` (bad parameter), `404` (no data for that app or query) or `502` (Parca failed; the message starts with `Parca:`).
- **Time range** (every endpoint that reads profiles): `from` and `to` in epoch milliseconds, or `since` (`15m`, `6h`, `2d`; default `1h`) ending now.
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
| `/api/flame` | `query`, `min` (share under which boxes are merged, default 0.001), `fn` (only stacks through this function), `invert=1` (bottom-up: from where the time is spent to its callers), `hide` (a regular expression: frames left out), time range | `{unit, delta, sampleType, tree}`; a node is `{n: name, v: value, s: self, f: file, l: [[line, value]], c: [children], other?}` |
| `/api/pprof` | `query`, time range | the merged profile as a gzipped pprof file: `Content-Type: application/vnd.google.protobuf`, `Content-Disposition: attachment; filename="<type>-<sampleType>-<from>.pb.gz"`. Open it with `go tool pprof`, speedscope or any pprof reader |

Download a profile for `go tool pprof`:

```sh
curl -fo net.pb.gz 'http://localhost:7171/api/pprof?since=1h&query=prioby_net:net_wait:nanoseconds:calls:count:delta%7Bcontainer%3D%22shop%22%7D'
go tool pprof -top net.pb.gz
```

## Apps and functions

| Endpoint | Parameters | Response |
|---|---|---|
| `/api/apps` | time range | `{from, to, buckets, apps: [{container, version, nodes, cpuNs, last, netNs, netCalls, fsyncNs, fsyncCalls, memBytes, spark}]}`: every container the agent profiles, per version. `spark.<field>` is that field in `buckets` (40) slices of the range. `memBytes`: latest live memory from an SDK, or null |
| `/api/app` | `container` (required), `version`, `match` (`auto`: the app's own code; a regular expression; empty: all functions), `top` (default 15), time range | the compare output of one side against itself (below), plus `queries` (the Parca queries behind each table), `match` (the pattern `auto` picked, or null), `roots` (`[{root, pattern}]`: code namespaces seen, most time first) and `hot` (`[{kind, fn, ns, calls}]`: the 5 functions of the app's own code with the most wait, each wait charged to the deepest one on its stack), `self` (`{<cpu or wait title>: {<fn>: value}}`: each function's own time, charged to it as the deepest frame matching `match`) and, in `queries`, `slow` (the app's `prioby_slow` query). `404` when the app has no CPU profiles in the range |
| `/api/function` | `query`, `calls`, `fn` (required), `slices` (4 to 30, default 20), time range | `{fn, unit, delta, total, calls, file, lines: [[line, value]], callers: [{fn, v, calls}], callees: [{fn, v, calls}], width, points}` |
| `/api/steps` | `fn` (required), `query` (1 to 16, repeated), `calls` (repeated, same order; empty for none), time range | `{fn, parts: [{unit, total, calls, file, steps: [{fn, v, calls}], callers: [{fn, v}]}]}`: per query, what the function spent its time in (`(itself)`: its own code) |
| `/api/dests` | `query`, `calls`, `fn` (required), `label` (`dport`, the default; `operation`: the SDK's db calls per query; `reply`: failed calls per what happened), time range | `{dests: [{value, port, ns, calls}]}`: the function's waits per value of the label (`dport`: Go gRPC calls carry none, `""`), at most 8, most wait first; `port` is `value`, kept for old scripts |
| `/api/latency` | `query`, `calls` (required; a `prioby_net` pair), `fn` (required), time range | `{fn, calls, buckets: [{le, calls, ns}], p50, p95, p99}`: the function's calls per latency bucket (`le`: the collector's power-of-two bound in nanoseconds, `null` for longer than 69 s; a bucket holds the calls between `le/2` and `le`), and the percentiles as the bound of the bucket each falls in |
| `/api/slow` | `query` (a `prioby_slow` query), `fn` (only calls through it), `match` (the function named is the deepest matching frame), time range | `{calls: [{start (ms), ns, dport, phase, proto, reply, fn}]}`: the 10 slowest single calls, slowest first |
| `/api/config` | none | `{sourceUrl, sourceStrip}`: the page's `SOURCE_URL` and `SOURCE_STRIP` |
| `/api/fnseries` | `query`, `calls`, `fn` (repeated, up to 100), `slices` (4 to 30, default 12), time range | `{unit, from, width, fns: {<fn>: [[value, calls]]}}`: one pair per slice for each function |
| `/api/compare` | `container`, `a`, `b` (versions; required), `match`, `top`, `failOver` (percent; empty: no gate), time range | `{sides: {a, b}, cpu: [{fn, a, b, deltaPoints}], waits: {<title>: [{fn, a: {calls, ns, nsPerCall}, b}]}, memory, cpuTotalNs: {a, b}, regressions: [text], failOver, queries: {a, b}, match}`: the same as [`compare.mjs`](compare.md) `--fail-over`. CPU rows' sides are `{ns, share, calls, nsPerCall}` |

## SDKs and hosts

| Endpoint | Parameters | Response |
|---|---|---|
| `/api/sdk` | time range | `{senders: [{container_id, service, sdk_version, comm, version, container, db: {calls, ns}, http: {calls, ns}, <kind>: {calls, ns}, memory: [sampleType], last}]}`: apps that send SDK data, joined to their container |
| `/api/hosts` | time range | `{configured: [address], collectors: [{address, version, node, checks: [{name, status, detail?}], traces, netUnjoined, seriesWritten, writeErrors, windowsDropped, pendingWindows, lastWrite} or {address, error}], nodes: [{node, agent, collector}], parcaError}`: each collector's `/status` (from `PRIOBY_STATUS`), and per node the last time (ms) Parca got CPU (`agent`) and waits (`collector`). Works with Parca down (`parcaError`) |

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
| `prioby_app_wait_seconds` | `container`, `version`, `kind` (`network`: database and other services; `fsync`: disk flushes) | seconds the app waited |
| `prioby_app_calls` | same | calls |
| `prioby_function_wait_seconds` | `container`, `version`, `kind` (`network`, `fsync`, `db`, `http`, `grpc` from SDKs, then `connect`, `dns`, `failed`, `stream`), `function` | seconds waited, charged to the deepest function of the app's own code; the app page's top 5 (`hot` of `/api/app`) |
| `prioby_function_calls` | same | calls of that function |

Cardinality is bounded: at most 50 apps (most wait first), 2 series per app and kind, 5 functions per app. The numbers are rebuilt at most once a minute, in the background after the first scrape (each app costs about 15 Parca queries; 20 apps took 12 s in the lab). Numbers older than 5 minutes are never served: then the scrape waits for fresh ones, and fails (`502`) if Parca does. `prioby_function_*` lists only apps whose own code the page can tell (Go's `main`, or a namespace named like the container).

Scrape it with Prometheus (with `UI_TOKEN` set, add `authorization: { credentials: <token> }`):

```yaml
scrape_configs:
  - job_name: prioby
    scrape_interval: 1m
    static_configs: [{ targets: ["prioby-ui:7171"] }]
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
