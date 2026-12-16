# Prioby SDKs (L3, opt-in)

The collector names waits from the kernel. Two things are not visible from the kernel: an **async call**, where the function returns before the wait, and **memory inside a language runtime**. An SDK reports these two things to the same Parca server, with one line added to how the app starts. It is off unless `PRIOBY_SDK_ENABLED=1`. Format and labels: [sdk-spec.md](../sdk-spec.md).

| Language | Page | Async DB / HTTP named | Memory | Cost in the lab (requests, SDK off → on) |
|---|---|---|---|---|
| Node.js | [node.md](node.md) | `pg`, `fetch` | live (V8 sampling heap profiler) | see the results page |
| Bun | [node.md](node.md#bun) | `pg`, `fetch` (the Node SDK) | none: Bun has no heap profiler for it | see the results page |
| Python | [python.md](python.md) | `asyncpg`, `aiohttp` | live (`tracemalloc`, 0.2 s of every 10 s) | see the results page |
| Ruby | [ruby.md](ruby.md) | `pg`, `Net::HTTP` | live (`ObjectSpace`, 0.2 s of every 10 s) | see the results page |
| Java | [java.md](java.md) | `HttpClient.send` | allocated (JFR) | see the results page |
| .NET | [dotnet.md](dotnet.md) | not needed: the collector names .NET async waits | allocated (EventPipe) | see the results page |

Measured results, with the cost of each SDK: [lab/tools-by-language.html](../../lab/tools-by-language.html#sdk) and [NOTES](../NOTES.md) P13–P18. Go and Rust have no SDK: their memory comes from their own pprof endpoints, which Parca scrapes.

**Status:** not published. Package names and registries are placeholders until the owner decides them (plan P20); install from this repository. Every SDK has no runtime dependency except .NET (two MIT libraries from Microsoft: `Microsoft.Diagnostics.NETCore.Client`, `Microsoft.Diagnostics.Tracing.TraceEvent`).

## Settings (all SDKs)

| Variable | Default | Meaning |
|---|---|---|
| `PRIOBY_SDK_ENABLED` | unset (off) | `1` switches the SDK on. Unset: no hooks, no threads, nothing sent |
| `PRIOBY_SERVER` | `http://parca:7070` | Parca server base URL. Its write endpoint has no authentication: private network only ([SECURITY.md](../../SECURITY.md)) |
| `PRIOBY_FLUSH` | `10` | Seconds between uploads |
| `PRIOBY_VERSION` | unset | The app's build version, sent as the `version` label |

## Find the data in Parca

Profile types: `prioby_async` (`async_wait` nanoseconds and `calls`, per `kind` = `db` or `http`) and `prioby_memory` (`inuse_space` for live bytes, `alloc_space` for allocated bytes). Each series has `comm`, `pid`, `container_id` and `version` labels, like the collector's, so you can select one container.
