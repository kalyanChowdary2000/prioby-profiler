#!/usr/bin/env node
// Prioby UI: a small web page next to Parca. It reads Parca's HTTP query API (like tools/compare/compare.mjs,
// whose code it uses, so the numbers are the same) and the collectors' /status, and links to Parca's own page
// for flame graphs. Parca stays unmodified. Needs only Node 18 or newer: no packages.
//
// Settings (environment variables):
//   PARCA          Parca server this UI reads                      default http://localhost:7070
//   PARCA_LINK     Parca address for the links in the browser      default PARCA
//   PRIOBY_STATUS  collectors' -metrics addresses, host:port, comma-separated; a name with several addresses
//                  (a Kubernetes headless Service) means every one of them        default none
//   PRIOBY_TOKEN   bearer token for Parca                          default none
//   PORT           port of this page                               default 7171
// The page has no login, like Parca's: keep it on a private network.
import { createServer } from "node:http"
import { readFileSync } from "node:fs"
import { lookup } from "node:dns/promises"
import { pathToFileURL } from "node:url"
import { parcaClient, collect, compare, CPU, WAITS, typeQuery } from "../tools/compare/compare.mjs"

const url = (s) => (/^https?:\/\//.test(s) ? s : `http://${s}`).replace(/\/$/, "")
const PARCA = url(process.env.PARCA || "http://localhost:7070")
const LINK = url(process.env.PARCA_LINK || PARCA)
const STATUS = (process.env.PRIOBY_STATUS || "").split(",").map((s) => s.trim()).filter(Boolean)
const PORT = Number(process.env.PORT || 7171)
const p = parcaClient(PARCA)
const page = readFileSync(new URL("index.html", import.meta.url))

class Bad extends Error { constructor(m, code = 400) { super(m); this.code = code } }
const range = (q) => {
  const m = /^(\d+)([mhd])$/.exec(q.get("since") || "1h")
  if (!m) throw new Bad("since: want e.g. 15m, 6h, 2d")
  const now = Date.now()
  return [now - Number(m[1]) * { m: 6e4, h: 36e5, d: 864e5 }[m[2]], now]
}
const regex = (s) => { try { return s ? new RegExp(s) : null } catch (e) { throw new Bad(`match: ${e.message}`) } }
const exact = (s) => { if (!s) throw new Bad("container is required"); return "^" + s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "$" }
const NET = WAITS[0], FSYNC = WAITS[1]

const api = {
  async config() { return { parcaLink: LINK } },

  // Every app the agent profiles (by container and version), with its database/network and disk waits.
  async apps(q) {
    const r = range(q), by = ["container", "version"]
    const [cpu, net, netCalls, fs, fsCalls] = await Promise.all([
      p.series(CPU + "{}", r, [...by, "node"]), p.series(NET[1] + "{}", r, by), p.series(NET[2] + "{}", r, by),
      p.series(FSYNC[1] + "{}", r, by), p.series(FSYNC[2] + "{}", r, by),
    ])
    const apps = new Map(), key = (l) => `${l.container}\u0000${l.version ?? ""}`
    for (const s of cpu) {
      if (!s.labels.container) continue // processes outside containers
      const a = apps.get(key(s.labels)) ?? { container: s.labels.container, version: s.labels.version ?? "", nodes: [], cpuNs: 0, last: 0, netNs: 0, netCalls: 0, fsyncNs: 0, fsyncCalls: 0 }
      if (s.labels.node && !a.nodes.includes(s.labels.node)) a.nodes.push(s.labels.node)
      a.cpuNs += s.total; a.last = Math.max(a.last, s.last)
      apps.set(key(s.labels), a)
    }
    for (const [list, field] of [[net, "netNs"], [netCalls, "netCalls"], [fs, "fsyncNs"], [fsCalls, "fsyncCalls"]])
      for (const s of list) { const a = apps.get(key(s.labels)); if (a) a[field] += s.total }
    return { apps: [...apps.values()].sort((x, y) => x.container.localeCompare(y.container) || x.version.localeCompare(y.version)) }
  },

  // One app: per function, its waits, CPU, and SDK data, in one time range.
  async app(q) {
    const match = regex(q.get("match")), A = await collect(p, exact(q.get("container")), q.get("version") || null, range(q))
    if (!A.side.containerIds.length) throw new Bad(`no CPU profiles for ${q.get("container")} in this time range`, 404)
    const out = compare(A, A, { match, top: Number(q.get("top") || 15) })
    return { ...out, queries: A.queries }
  },

  // Two versions of one app, with the gate of compare.mjs --fail-over.
  async compare(q) {
    const r = range(q), c = exact(q.get("container")), match = regex(q.get("match")), sides = {}
    const failOver = q.get("failOver") === "" || q.get("failOver") == null ? null : Number(q.get("failOver"))
    if (failOver != null && !(failOver >= 0)) throw new Bad("failOver: want a percentage")
    for (const w of ["a", "b"]) if (!q.get(w)) throw new Bad(`${w}: pick a version`)
    for (const w of ["a", "b"]) {
      sides[w] = await collect(p, c, q.get(w), r)
      if (!sides[w].side.containerIds.length) throw new Bad(`no CPU profiles for ${q.get("container")} version ${q.get(w)} in this time range`, 404)
    }
    const out = compare(sides.a, sides.b, { match, top: Number(q.get("top") || 15), failOver })
    return { ...out, failOver, queries: { a: sides.a.queries, b: sides.b.queries } }
  },

  // Apps that send SDK data, joined to their container by the container_id the agent saw.
  async sdk(q) {
    const r = range(q)
    const types = (await p.get("/profiles/types", {}))?.types ?? []
    const by = ["container_id", "service", "sdk_version", "comm", "version"]
    const want = [
      ...types.filter((t) => t.name === "prioby_async").map((t) => [t.sampleType === "calls" ? "calls" : "wait", typeQuery(t)]),
      ...types.filter((t) => t.name === "prioby_memory").map((t) => [`memory ${t.sampleType}`, typeQuery(t)]),
    ]
    const [names, ...got] = await Promise.all([p.series(CPU + "{}", r, ["container_id", "container"]), ...want.map(([, t]) => p.series(t + "{}", r, [...by, "kind"]))])
    const container = new Map(names.map((s) => [s.labels.container_id, s.labels.container]))
    const rows = new Map()
    want.forEach(([what], i) => {
      for (const s of got[i]) {
        const l = s.labels, k = by.map((n) => l[n] ?? "").join("\u0000")
        const row = rows.get(k) ?? { ...Object.fromEntries(by.map((n) => [n, l[n] ?? ""])), container: container.get(l.container_id) ?? "", db: { calls: 0, ns: 0 }, http: { calls: 0, ns: 0 }, memory: [], last: 0 }
        if (what === "calls" || what === "wait") { const kind = row[l.kind] ?? (row[l.kind] = { calls: 0, ns: 0 }); kind[what === "calls" ? "calls" : "ns"] += s.total }
        else if (!row.memory.includes(what.slice(7))) row.memory.push(what.slice(7))
        row.last = Math.max(row.last, s.last)
        rows.set(k, row)
      }
    })
    return { senders: [...rows.values()].sort((a, b) => (a.service || a.container).localeCompare(b.service || b.container)) }
  },

  // Hosts: what each collector reports about itself (/status), and when Parca last got data from each node.
  // Works with Parca down: that is when the collectors' pending windows matter.
  async hosts(q) {
    const r = range(q), nodes = {}
    let parcaError = null
    try {
      const [agent, net, fs] = await Promise.all([CPU, NET[2], FSYNC[2]].map((t) => p.series(t + "{}", r, ["node"])))
      for (const [list, f] of [[agent, "agent"], [net, "collector"], [fs, "collector"]])
        for (const s of list) { const n = s.labels.node ?? ""; nodes[n] ??= { node: n, agent: 0, collector: 0 }; nodes[n][f] = Math.max(nodes[n][f], s.last) }
    } catch (e) { parcaError = e.message }
    const collectors = []
    for (const entry of STATUS) {
      const i = entry.lastIndexOf(":"), host = entry.slice(0, i), port = entry.slice(i + 1)
      let addrs
      try { addrs = (await lookup(host, { all: true })).map((a) => (a.family === 6 ? `[${a.address}]` : a.address)) }
      catch (e) { collectors.push({ address: entry, error: `cannot resolve ${host}: ${e.code ?? e.message}` }); continue }
      await Promise.all(addrs.map(async (a) => {
        const address = addrs.length > 1 ? `${a}:${port} (${host})` : entry
        try {
          const res = await fetch(`http://${a}:${port}/status`, { signal: AbortSignal.timeout(3000) })
          if (!res.ok) throw new Error(`HTTP ${res.status}${res.status === 404 ? " (a collector older than 0.1.0 has no /status)" : ""}`)
          collectors.push({ address, ...(await res.json()) })
        } catch (e) { collectors.push({ address, error: e.message }) }
      }))
    }
    return { configured: STATUS, collectors, nodes: Object.values(nodes).sort((a, b) => a.node.localeCompare(b.node)), parcaError }
  },
}

export const server = createServer(async (req, res) => {
  const u = new URL(req.url, "http://x")
  const send = (status, type, body) => { res.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" }); res.end(body) }
  if (req.method !== "GET") return send(405, "text/plain", "GET only")
  if (u.pathname === "/" || u.pathname === "/index.html") return send(200, "text/html; charset=utf-8", page)
  if (u.pathname === "/healthz") return send(200, "text/plain", "ok")
  const fn = u.pathname.startsWith("/api/") && Object.hasOwn(api, u.pathname.slice(5)) && api[u.pathname.slice(5)]
  if (!fn) return send(404, "text/plain", "not found")
  try {
    send(200, "application/json", JSON.stringify(await fn(u.searchParams)))
  } catch (e) {
    send(e instanceof Bad ? e.code : 502, "application/json", JSON.stringify({ error: e instanceof Bad ? e.message : `Parca: ${e.message}` }))
  }
})

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) server.listen(PORT, () => console.log(`prioby ui on :${PORT}, reading ${PARCA}${STATUS.length ? `, collectors ${STATUS.join(", ")}` : ""}`))
