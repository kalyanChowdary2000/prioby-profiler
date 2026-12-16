# tm-go notes

Start: `docker compose -f apps/go/compose.yml up -d --build` (host port 9103).

## Stack
- Go toolchain: `golang:1` image (go1.27.5 linux/arm64), `CGO_ENABLED=0`, default build flags: frame pointers on, symbols not stripped (no `-ldflags "-s -w"`).
- HTTP: `net/http` server (one goroutine per request) and `net/http` client.
- DB: `database/sql` + `github.com/jackc/pgx/v5/stdlib` v5.13.0 (pool max 32).
- Pyroscope SDK: `github.com/grafana/pyroscope-go` v1.5.0 (`godeltaprof` v0.1.12), upload every 10 s, all 10 profile types turned on:
  CPU, alloc objects/space, inuse objects/space, goroutines, mutex count/duration, block count/duration.
  `runtime.SetMutexProfileFraction(5)` and `runtime.SetBlockProfileRate(5)` are set in `main`.
- `scoreOrders` calibrates itself at startup to about 10 ms (logs `cpuIters=...`; env `CPU_ITERS` overrides).
  Measured: ~7.5-9 ms alone, ~10.7 ms average with 10 concurrent load loops.

## Profile types Pyroscope received for `service_name="tm-go"`
Checked with `LabelValues(__profile_type__)` filtered to `{service_name="tm-go"}`:
```
block:contentions:count:contentions:count
block:delay:nanoseconds:contentions:count
goroutine:goroutine:count:goroutine:count
memory:alloc_objects:count:space:bytes
memory:alloc_space:bytes:space:bytes
memory:inuse_objects:count:space:bytes
memory:inuse_space:bytes:space:bytes
mutex:contentions:count:contentions:count
mutex:delay:nanoseconds:contentions:count
process_cpu:cpu:nanoseconds:cpu:nanoseconds
process_cpu:samples:count:cpu:nanoseconds
```
CPU flamegraph contains `main.scoreOrders`, `main.renderCatalogRows`, `main.saveReceiptSync`, `main.listProducts`;
alloc_space contains `main.renderCatalogRows`, `main.getShippingQuote`, `main.listProducts`.
Handlers show up as `main.main.func1..N` (anonymous closures).

## /debug/pprof (net/http/pprof on DefaultServeMux)
Work (200): `/debug/pprof/`, `heap`, `allocs`, `goroutine`, `block`, `mutex`, `threadcreate`, `cmdline`, `trace?seconds=N`.

Does not work: `/debug/pprof/profile` returns HTTP 500 with
`Could not enable CPU profiling: cpu profiling already in use`.
The Go runtime allows one CPU profiler at a time and pyroscope-go's CPU profiler holds it, so a Parca
`process_cpu` scrape of this endpoint fails while Pyroscope CPU is on. The Parca eBPF agent is not affected.

## Verified
- All endpoints answer 200, `/stats` counts calls, `/stats/reset` clears it.
- 25 s of load (2 loops per endpoint): scoreOrders 2308 calls, renderCatalogRows 3802, saveReceiptSync 3716,
  listProducts 1163 (~31 ms each), getShippingQuote 678 (~61 ms each).
