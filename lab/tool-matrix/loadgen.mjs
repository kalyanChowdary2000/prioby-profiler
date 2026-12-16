// Runs inside the toolmatrix network (the judged apps publish no ports). Prints one JSON line with the run window,
// per-endpoint call counts and the app's own /stats (the answer key).
// usage: node loadgen.mjs <baseUrl> <seconds> <concurrency> '<json [[method, path, weight], ...]>'
const [base, seconds, concurrency, endpointsJson] = process.argv.slice(2)
const endpoints = JSON.parse(endpointsJson)
const total = endpoints.reduce((t, e) => t + e[2], 0)
const pick = () => { let r = Math.random() * total; return endpoints.find((e) => (r -= e[2]) < 0) ?? endpoints[0] }

await fetch(`${base}/stats/reset`, { method: "POST" })
const counts = {}, errors = {}
const startedAt = Date.now(), stopAt = startedAt + Number(seconds) * 1000
await Promise.all(Array.from({ length: Number(concurrency) }, async () => {
  while (Date.now() < stopAt) {
    const [method, path] = pick()
    const key = `${method} ${path}`
    try {
      const r = await fetch(base + path, { method })
      await r.arrayBuffer()
      if (!r.ok) errors[key] = (errors[key] ?? 0) + 1
    } catch { errors[key] = (errors[key] ?? 0) + 1 }
    counts[key] = (counts[key] ?? 0) + 1
  }
}))
const endedAt = Date.now()
const stats = await (await fetch(`${base}/stats`)).json()
console.log(JSON.stringify({ base, startedAt, endedAt, counts, errors, stats }))
