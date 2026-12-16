# tm-dotnet notes

Start: `docker compose -f apps/dotnet/compose.yml up -d --build` (from the lab folder). Host port 9102.

## Stack and versions
- .NET 10: SDK image `mcr.microsoft.com/dotnet/sdk:10.0`, runtime `mcr.microsoft.com/dotnet/aspnet:10.0` (Microsoft.NETCore.App / AspNetCore.App 10.0.16, Debian glibc, linux/arm64).
- ASP.NET Core minimal API on Kestrel.
- Npgsql 11.0.0 through a shared `NpgsqlDataSource` (pooled). Static shared `HttpClient`. JSON: System.Text.Json.
- Pyroscope .NET profiler **1.6.3**, `pyroscope.1.6.3-glibc-aarch64.tar.gz`, extracted to `/dotnet`.
  - Set in the Dockerfile: `CORECLR_ENABLE_PROFILING=1`, `CORECLR_PROFILER={BD1A650D-AC5D-4896-B64F-D6FA25D6B26A}`, `CORECLR_PROFILER_PATH=/dotnet/Pyroscope.Profiler.Native.so`, `LD_PRELOAD=/dotnet/Pyroscope.Linux.ApiWrapper.x64.so`, `LD_LIBRARY_PATH=/dotnet`. The aarch64 tarball also names its wrapper `...x64.so`, and it loads fine on arm64.
  - Set in compose: `PYROSCOPE_PROFILING_ENABLED=1` and `PYROSCOPE_PROFILING_{CPU,WALLTIME,ALLOCATION,LOCK,CONTENTION,EXCEPTION,HEAP}_ENABLED=true`. `CONTENTION` is the older name for lock; the 1.6.3 native lib still references it.
  - Upload interval: Grafana's docs list no setting for it. I set `PYROSCOPE_PROFILING_UPLOAD_PERIOD=10`, inferred from `DD_PROFILING_UPLOAD_PERIOD` in the native lib (which maps `DD_` names to `PYROSCOPE_`). I did not verify that it takes effect.
  - `Logging__LogLevel__Microsoft.AspNetCore=Warning`, matching the stock ASP.NET template's appsettings, so per-request info logs don't add noise.

## Functions (PascalCase, static class `Shop`)
`ScoreOrders` (/cpu), `RenderCatalogRows` (/memory), `SaveReceiptSync` (/disk, `FileStream.Flush(true)` = fsync), `ListProducts` (/db, Npgsql async), `GetShippingQuote` (/net, `HttpClient.GetStringAsync`).
Extra: `ListProductsSync` (/db-sync, Npgsql sync) and `GetShippingQuoteSync` (/net-sync, `HttpClient.Send`).
`ScoreOrders` runs 4,400,000 iterations. That measured about 9 to 9.5 ms per call (fastest /cpu latency minus about 1 ms of HTTP overhead). The host was busy (load average about 12 on 15 CPUs), so `/stats` averages under concurrent load come out higher.

## Profile types Pyroscope received for `tm-dotnet`
Queried with `LabelValues(__profile_type__)` and matcher `{service_name="tm-dotnet"}`:
- `process_cpu:cpu:nanoseconds:cpu:nanoseconds`
- `process_cpu:cpu_samples:count:cpu:nanoseconds`
- `wall:wall:nanoseconds:cpu:nanoseconds`
- `memory:alloc_samples:count:space:bytes`
- `memory:alloc_size:bytes:space:bytes`
- `memory:inuse_objects:count:space:bytes`
- `memory:inuse_space:bytes:space:bytes`
- `lock:lock_count:count:cpu:nanoseconds`
- `lock:lock_time:nanoseconds:cpu:nanoseconds`
- `exception:exception:count:cpu:nanoseconds`
- `gc:cpu:nanoseconds:cpu:nanoseconds`
- `gc:cpu_samples:count:cpu:nanoseconds`

Spot check (self time):
- CPU: `Shop.ScoreOrders` is the top frame.
- alloc_size: dominated by `Shop.RenderCatalogRows`.
- Wall: `Shop.ListProductsSync`, `Shop.GetShippingQuoteSync` and `Shop.SaveReceiptSync` carry large wall time. The async `Shop.ListProducts` and `Shop.GetShippingQuote` carry almost none, as expected, because the thread is released while awaiting.

## Problems / deviations
- On the first DB call, Npgsql logs `Cannot load library libgssapi_krb5.so.2` / `Error: libgssapi_krb5.so.2: cannot open shared object file: No such file or directory`. The aspnet image has no Kerberos library. Harmless, since password auth is used.
- Profiler warnings at startup, harmless: `The RuntimeID store service couldn't load the native proxy.` and `Managed configuration will be skipped to enable/disable the profiler: reading local configuration instead`.
- The profiler's default for wall time is to sample only 5 threads per tick (`Wall time sampled threads = 5` in its log). I left it unchanged.
