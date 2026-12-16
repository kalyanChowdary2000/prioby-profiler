# Tool-matrix lab: app spec

> **Status (2026-12-16, plan.md D21/D25):** the Pyroscope server and `judge.mjs` are removed; Pyroscope results stay in `results/judge-*.json`. The Pyroscope code below stays in the apps: the `plain` services switch it off, except in Node and Rust, which have no switch (their agents run and their uploads fail, as in the saved baseline). The judge is `fw-judge.mjs`; it runs the `plain` services in `apps/<lang>/compose.yml`.

Every language gets one small HTTP app with the **same five planted problems**, each in its own named function, so a judge script can check whether Pyroscope, Parca and Coroot name the right function for each problem.

## Shared base (already running: `docker compose up -d` in this folder)

| Service | Address inside the `toolmatrix` network | Notes |
|---|---|---|
| Postgres 16 | `tm-db:5432`, db `shop`, user `postgres`, password `shop` | table `products(id, name, price_cents, stock, description)`, 2000 rows |
| Shipping service | `http://tm-shipping:8080/quote?items=3` | answers JSON after ~60 ms |
| Pyroscope server | `http://tm-pyroscope:4040` (host: `localhost:4040`) | |

## Each app

- Folder `apps/<lang>/`, with a `Dockerfile` and a `compose.yml` holding one service whose `container_name` is `tm-<lang>`. It joins the external network: `networks: { toolmatrix: { external: true } }`.
- Listens on port 8080 in the container, published on the host port from the table below.
- Pyroscope `application_name` / service name: `tm-<lang>`. Pyroscope server: `http://tm-pyroscope:4040`. Upload interval: 10 s where configurable.
- **No inlining hints** (`noinline`, `#[inline(never)]`, `MethodImplOptions.NoInlining`): we test what customers get by default.
- Use the language's idiomatic, commonly used libraries.

| lang | host port |
|---|---|
| java | 9101 |
| dotnet | 9102 |
| go | 9103 |
| python | 9104 |
| node | 9105 |
| rust | 9106 |
| ruby | 9107 |
| bun | 9108 |

## Endpoints and functions

Function names are exact. Use camelCase for Java, Go, Node and Bun, PascalCase for .NET, and snake_case for Python, Rust and Ruby. Each endpoint's handler calls the function, and the function does the work itself (not in a helper).

| Endpoint | Function | Work |
|---|---|---|
| `GET /cpu` | `scoreOrders` | Pure CPU, about **10 ms** per call (calibrate). Example: for i in 0..N: s += sqrt(i * 7.3) % 3, then return s. |
| `POST /memory` | `renderCatalogRows` | Builds a list of 10,000 strings like `"<i>,Product <i>,variant-<v>,<price>,A sturdy everyday item."` (~1 MB), appends the list to a **global cache that keeps the last 60 lists** (so memory stays held), and returns the count. |
| `POST /disk` | `saveReceiptSync` | On the calling thread: open `/tmp/receipts.log` for append, write one line, **fsync**, close. |
| `GET /db` | `listProducts` | `SELECT p.id, p.name, p.price_cents, p.stock, p.description FROM products p, (SELECT pg_sleep(0.03)) s ORDER BY p.id LIMIT 200`, with ~30 ms of database-side wait. Use the language's default driver style (see below). Return the row count. |
| `GET /net` | `getShippingQuote` | HTTP GET `http://tm-shipping:8080/quote?items=3` (~60 ms), parse the JSON, return it. |
| `GET /stats` | none | JSON: `{"<functionName>": {"calls": n, "totalMs": x}, ...}`, the wall time spent inside each problem function, measured in-app around the call. This is the answer key. |
| `POST /stats/reset` | none | Zeroes `/stats`. |
| `GET /health` | none | `ok` |

Extra endpoints only where named here, to test sync-vs-async claims:

| lang | default `/db` + `/net` style | extra endpoints |
|---|---|---|
| java | blocking JDBC + blocking `java.net.http.HttpClient.send` | none |
| dotnet | `async/await` (Npgsql async, HttpClient async) | `GET /db-sync` → `ListProductsSync` (Npgsql sync), `GET /net-sync` → `GetShippingQuoteSync` (`HttpClient.Send`) |
| go | `database/sql` + pgx stdlib, `net/http` client | none |
| python | blocking `psycopg` (v3) + `urllib.request` | `GET /db-async` → `list_products_async` (asyncpg, run with `asyncio.run` inside the handler), `GET /net-async` → `get_shipping_quote_async` (aiohttp, same way) |
| rust | blocking `postgres` crate + `ureq` | `GET /db-async` → `list_products_async` (tokio-postgres), `GET /net-async` → `get_shipping_quote_async` (reqwest), each run with a shared tokio runtime's `block_on` inside the handler |
| ruby | `pg` gem + `Net::HTTP` | none |
| node / bun | async `pg` + `fetch` | none |

The server must handle concurrent requests (thread pool or async), at least 8 at a time.

## Pyroscope add-on per language (turn on everything it offers)

- **java**: Pyroscope Java agent jar (`-javaagent:`), env `PYROSCOPE_FORMAT=jfr`, `PYROSCOPE_PROFILER_ALLOC=512k`, `PYROSCOPE_PROFILER_LOCK=1ms`. `PYROSCOPE_PROFILER_EVENT` comes from compose env `${JAVA_EVENT:-itimer}`, so the judge can rerun with `wall`.
- **dotnet**: Pyroscope .NET profiler (CLR profiler env vars and native libs), with CPU, wall time, allocation, lock, exceptions and heap all enabled.
- **go**: `github.com/grafana/pyroscope-go` with every profile type (CPU, alloc/inuse objects and space, goroutines, mutex, block). Set `runtime.SetMutexProfileFraction(5)` and `runtime.SetBlockProfileRate(5)`. Also mount `net/http/pprof` on `/debug/pprof/` so Parca can scrape it.
- **python**: `pyroscope-io`, with `oncpu` from env `${PY_ONCPU:-true}` so the judge can rerun in wall mode. Turn memory profiling on if the SDK offers it.
- **rust**: `pyroscope` crate + `pyroscope_pprofrs` backend (CPU). If a memory backend exists (for example via jemalloc), add it and say how. Also expose a jemalloc heap profile on `/debug/pprof/heap` (`jemalloc_pprof` crate) if feasible, so Parca can scrape it.
- **ruby**: `pyroscope` gem.
- **node**: `@pyroscope/nodejs` with `collectCpuTime`.
- **bun**: try `@pyroscope/nodejs` under Bun. If it fails, record the exact error, and run the app without it.

## Done when

- `docker compose -f apps/<lang>/compose.yml up -d --build` starts `tm-<lang>`.
- Every endpoint answers 200 and `/stats` counts calls.
- After ~20 s of traffic, Pyroscope's `ProfileTypes` and `LabelValues(service_name)` show `tm-<lang>` with its profile types (check with `curl -s -XPOST localhost:4040/querier.v1.QuerierService/LabelValues -H 'content-type: application/json' -d '{"name":"service_name"}'`).
- `apps/<lang>/NOTES.md` lists: the SDK and version, the profile types it actually sent (IDs), and anything that didn't work, with the exact error.
