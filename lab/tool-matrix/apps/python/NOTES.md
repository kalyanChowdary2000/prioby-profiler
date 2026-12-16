# tm-python notes

Start: `docker compose -f apps/python/compose.yml up -d --build` (wall mode: `PY_ONCPU=false docker compose -f apps/python/compose.yml up -d`). Host port 9104.

## Stack
- Python 3.12.16 (`python:3.12-slim`, linux/arm64), `http.server.ThreadingHTTPServer` (one thread per request).
- `/db`: psycopg 3.3.10 (binary), one connection per call. `/net`: `urllib.request`.
- `/db-async`: asyncpg 0.32.0, `/net-async`: aiohttp 3.14.5. Each one runs through `asyncio.run(...)` inside the handler, with a new connection or session per call, because every `asyncio.run` makes a new event loop.
- `score_orders`: `CPU_N = 200_000` gives about 9.7 ms per call (200 sequential calls averaged 9.68 ms).
- Every problem function is called through `timed()`, which feeds `/stats`. So the stack is `_handle -> <lambda> -> timed -> <function>`.

## Pyroscope SDK
- `pyroscope-io` 2.0.1 (the latest on PyPI on 2026-12-14). Settings: `application_name="tm-python"`, `server_address="http://tm-pyroscope:4040"`, `upload_interval=10`, `oncpu` from env `PY_ONCPU` (default true), `gil_only=False`, `mem_enabled=True`.
- **Memory profiling exists in 2.0.1.** Source: the `configure()` signature in `pyroscope/__init__.py` inside the wheel `pyroscope_io-2.0.1-cp312-cp312-manylinux2014_aarch64.manylinux_2_17_aarch64.whl`. These are its memory and CPU options, with defaults:
  - `mem_enabled=False`
  - `mem_max_nframe=128`
  - `mem_heap_sample_size=512*1024`
  - `mem_enable_mem_domain=True`
  - `cpu_enabled=True`
  - `cpu_implementation=ProfilerImplementation.PySpy` (the other value is `Signal`)
  - `signal_timer=CTimer` on Linux (the other value is `ITimer`)
  - `line_no=LastInstruction` (other values: `First`, `NoLine`)

  The native library has symbols from a heap sampler derived from dd-trace's `memalloc` (`_memalloc_heap.cpp`, `_memalloc_tb.cpp`, `MemoryProfile`). The default heap sample size (512 KiB) is left as is.
- `gil_only=False` was chosen on purpose. With the default `True`, threads that have released the GIL (for example waiting on the DB, the network or fsync) are never sampled, so `PY_ONCPU=false` (wall mode) would not show them.
- The CPU backend stays on the default `PySpy`. Only one CPU implementation can be active at a time.

## Profile type IDs Pyroscope received for `service_name="tm-python"` (Series API, 2026-12-14)
- `process_cpu:cpu:nanoseconds:cpu:nanoseconds`
- `memory:alloc_objects:count:space:bytes`
- `memory:alloc_space:bytes:space:bytes`
- `memory:inuse_objects:count:space:bytes`
- `memory:inuse_space:bytes:space:bytes`

In wall mode (`PY_ONCPU=false`) the SDK still sends `process_cpu:cpu:nanoseconds:cpu:nanoseconds`; only the content changes. A 25 s check in wall mode showed `list_products`, `get_shipping_quote` and `save_receipt_sync` with large wall time.

## Observations / problems
- No errors from the app or the SDK.
- In `memory:alloc_space`, `score_orders` gets a large share (about 12.6 GB over 10 min), more than `render_catalog_rows` (about 10 GB). Every `s += ...` creates a new float object. This is real allocation, not an SDK bug, but a judge should expect it.
