// Runs inside the toolmatrix network (the judged apps publish no ports). Prints one JSON line with the run window,
// per-endpoint call counts and the app's own /stats (the answer key).
// usage: node loadgen.mjs <baseUrl> <seconds> <concurrency> '<json [[method, path, weight], ...]>' [ms after which a request is given up, as an error]
const [base, seconds, concurrency, endpointsJson, limit = 10_000] = process.argv.slice(2)
const endpoints = JSON.parse(endpointsJson)
const total = endpoints.reduce((t, e) => t + e[2], 0)
const pick = () => { let r = Math.random() * total; return endpoints.find((e) => (r -= e[2]) < 0) ?? endpoints[0] }

await fetch(`${base}/stats/reset`, { method: "POST" })
const counts = {}, errors = {}, ms = [] // ms: each request's time, for the latency percentiles (overhead.mjs)
const startedAt = Date.now(), stopAt = startedAt + Number(seconds) * 1000
await Promise.all(Array.from({ length: Number(concurrency) }, async () => {
  while (Date.now() < stopAt) {
    const [method, path] = pick()
    const key = `${method} ${path}`
    const t0 = performance.now()
    try {
      const r = await fetch(base + path, { method, signal: AbortSignal.timeout(Number(limit)) })
      await r.arrayBuffer()
      if (!r.ok) errors[key] = (errors[key] ?? 0) + 1
    } catch { errors[key] = (errors[key] ?? 0) + 1 }
    ms.push(performance.now() - t0)
    counts[key] = (counts[key] ?? 0) + 1
  }
}))
const endedAt = Date.now()
const stats = await (await fetch(`${base}/stats`)).json()
ms.sort((a, b) => a - b)
const q = (f) => ms.length ? +ms[Math.min(ms.length - 1, Math.floor(f * ms.length))].toFixed(2) : null
console.log(JSON.stringify({ base, startedAt, endedAt, counts, errors, stats, latencyMs: { p50: q(0.5), p95: q(0.95), p99: q(0.99) } }))
