# tm-rust notes

Start: `docker compose -f apps/rust/compose.yml up -d --build` (host port 9106).

## Stack
- rustc 1.100.1 (`rust:1-bookworm`), release build with `debug = true` (not stripped, binary ~170 MB) and
  `RUSTFLAGS="-C force-frame-pointers=yes"`. Runtime image `debian:bookworm-slim` + `ca-certificates`.
- HTTP server: `tiny_http` 0.12.0, 16 worker threads on one shared `Server`.
- `/db` `list_products`: blocking `postgres` 0.19.15 (one connection per worker thread).
- `/net` `get_shipping_quote`: `ureq` 3.6.0 (shared `Agent`).
- `/db-async` `list_products_async`: `tokio-postgres` 0.7.19, 8 connections round-robin.
- `/net-async` `get_shipping_quote_async`: `reqwest` 0.13.5.
  Both async ones run via a shared multi-thread tokio 1.x runtime's `RT.block_on(...)` in the handler.
- Allocator: `tikv-jemallocator` 0.7.0 with `profiling`, `_rjem_malloc_conf = prof:true,prof_active:true,lg_prof_sample:19`.
  0.7 rather than the newest 0.8.0 because `jemalloc_pprof` 0.9.0 links `tikv-jemalloc-ctl` ^0.7, and only one jemalloc-sys can be linked.
- `score_orders` calibrates itself at startup to about 10 ms (logs `CPU_ITERS=...`; env `CPU_ITERS` overrides).
  Measured: ~8-10 ms alone, ~12 ms average with 14 concurrent load loops.

## Pyroscope SDK
- `pyroscope` crate **2.1.5**, features `backend-pprof-rs` (CPU) and `backend-jemalloc` (memory), upload every 10 s.
- Deviation from the spec: the separate `pyroscope_pprofrs` crate (latest 0.2.10) requires `pyroscope ^0.5.7`
  (checked on crates.io: `/api/v1/crates/pyroscope_pprofrs/0.2.10/dependencies`). In pyroscope 2.x the pprof-rs
  backend lives inside the `pyroscope` crate (`pyroscope::backend::pprof_backend`), so that is what's used.
- **A memory backend exists**: pyroscope 2.x has `backend-jemalloc` (`src/backend/jemalloc.rs` and
  `examples/jemalloc.rs` in the pyroscope 2.1.5 crate source from crates.io). It reads `jemalloc_pprof::PROF_CTL`
  and uploads the jemalloc heap dump as raw pprof. How it's added: jemalloc as global allocator with profiling on
  (above), then `jemalloc_backend()`.
- `PyroscopeAgentBuilder` takes one backend, so two agents run side by side with the same app name `tm-rust`
  (one pprof-rs, one jemalloc). Both start and upload without errors.

## Profile types Pyroscope received for `service_name="tm-rust"`
```
process_cpu:cpu:nanoseconds:cpu:nanoseconds
memory:inuse_space:bytes:space:bytes
```
No alloc (allocation-rate) type: jemalloc's profile is in-use only.

Stacks resolve with full names. CPU: `tm_rust::score_orders` ~60%, `render_catalog_rows` ~20%, plus
`list_products`, `get_shipping_quote`, `save_receipt_sync`, `list_products_async::{closure#0}`,
`get_shipping_quote_async::{closure#0}` (async fns show as `{closure#0}`, under `Runtime::block_on`).
Memory (inuse_space): `tm_rust::render_catalog_rows` ~13.5%. About 80% of in-use bytes sit under `tm_rust::main`:
that is the pyroscope pprof-rs backend's own symbol cache (`backtrace` / `addr2line::Context::from_dwarf`,
~94 MB with this debug binary), so the profiler is the biggest "memory user" in the heap profile.

## /debug/pprof
- `/debug/pprof/heap`: works. gzipped pprof from `jemalloc_pprof` 0.9.0 (`symbolize` feature, so names are resolved in-process).
  `go tool pprof` reads it (`inuse_space`). The pyroscope jemalloc agent and this endpoint share the same
  `PROF_CTL` lock; the agent uses `try_lock`, so an upload can be skipped if it collides with a scrape.
- No other pprof endpoints (`/debug/pprof/profile`, `allocs`, ...) return 404: none were asked for.

## Problems hit
- First run: `reqwest` (pulled in with rustls by pyroscope's default `rustls-tls` feature) panicked in the
  pyroscope uploader and in `/net-async`:
  `Client::new(): reqwest::Error { kind: Builder, source: General("No CA certificates were loaded from the system") }`.
  Fixed by installing `ca-certificates` in the runtime image. Worker loop also wraps each request in
  `catch_unwind` so a panicking handler doesn't kill the worker thread.

## Verified
- All endpoints answer 200, `/stats` counts calls, `/stats/reset` clears it.
- 25 s of load (2 loops per endpoint): score_orders 1520 calls, render_catalog_rows 2213, save_receipt_sync 2200,
  list_products 874 (~33 ms), list_products_async 859 (~34 ms), get_shipping_quote 556 (~63 ms),
  get_shipping_quote_async 556 (~63 ms).
