# tm-bun notes

- Runtime: Bun 1.4.5 (oven/bun:1), linux/arm64. `pg` 8 + `fetch`.
- **Pyroscope** (`@pyroscope/nodejs` 0.7.2): `init()` + `start()` return normally ("started"), but ~10 s later the first
  heap-profile round throws `error: Heap profiler is not enabled.` from `@datadog/pprof/out/src/heap-profiler.js:100`
  and **the whole app process exits** (exit code 1). Full log: `pyroscope-crash.log`. No profile ever reached Pyroscope.
  Bun runs JavaScriptCore, and `@datadog/pprof` needs V8's profilers.
- The app now runs without Pyroscope by default (`TRY_PYROSCOPE=0`); `TRY_PYROSCOPE=1` reproduces the crash.
