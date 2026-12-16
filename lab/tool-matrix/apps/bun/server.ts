// tm-bun: the five planted problems (see ../../SPEC.md) on Bun. Tries the Pyroscope Node SDK and records why it fails.
import { closeSync, fsyncSync, openSync, writeSync } from "node:fs"
import pg from "pg"

let pyroscope = "not tried"
// Under Bun the SDK starts, then crashes the process ~10 s later ("Heap profiler is not enabled"), see pyroscope-crash.log.
// TRY_PYROSCOPE=0 runs the app without it so Parca and Coroot can still be tested.
if (process.env.TRY_PYROSCOPE !== "0") try {
  const Pyroscope = (await import("@pyroscope/nodejs")).default
  Pyroscope.init({ appName: "tm-bun", serverAddress: "http://tm-pyroscope:4040", flushIntervalMs: 10000, wall: { collectCpuTime: true, samplingDurationMs: 10000 } })
  Pyroscope.start()
  pyroscope = "started"
} catch (err) {
  pyroscope = `failed: ${err instanceof Error ? err.message : String(err)}`
}
console.log("pyroscope:", pyroscope)

const pool = new pg.Pool({ connectionString: "postgres://postgres:shop@tm-db:5432/shop", max: 10 })
const stats: Record<string, { calls: number; totalMs: number }> = {}
const SQL = "SELECT p.id, p.name, p.price_cents, p.stock, p.description FROM products p, (SELECT pg_sleep(0.03)) s ORDER BY p.id LIMIT 200"

function scoreOrders(): number {
  let s = 0
  for (let i = 0; i < 1_500_000; i++) s += Math.sqrt(i * 7.3) % 3
  return s
}

const cache: string[][] = []
function renderCatalogRows(): number {
  const rows: string[] = []
  for (let i = 0; i < 10_000; i++) rows.push(`${i},Product ${i},variant-${i % 20},${100 + i},A sturdy everyday item.`)
  cache.push(rows)
  if (cache.length > 60) cache.shift()
  return rows.length
}

function saveReceiptSync(): void {
  const fd = openSync("/tmp/receipts.log", "a")
  try { writeSync(fd, `receipt ${Date.now()}\n`); fsyncSync(fd) } finally { closeSync(fd) }
}

async function listProducts(): Promise<number> {
  const { rows } = await pool.query(SQL)
  return rows.length
}

async function getShippingQuote(): Promise<unknown> {
  const r = await fetch("http://tm-shipping:8080/quote?items=3")
  if (!r.ok) throw new Error(`shipping ${r.status}`)
  return r.json()
}

async function timed(name: string, fn: () => unknown) {
  const t0 = performance.now()
  try { return await fn() } finally {
    const s = (stats[name] ??= { calls: 0, totalMs: 0 })
    s.calls++; s.totalMs += performance.now() - t0
  }
}

const ROUTES: Record<string, () => unknown> = {
  "GET /cpu": () => timed("scoreOrders", scoreOrders),
  "POST /memory": () => timed("renderCatalogRows", renderCatalogRows),
  "POST /disk": () => timed("saveReceiptSync", saveReceiptSync),
  "GET /db": () => timed("listProducts", listProducts),
  "GET /net": () => timed("getShippingQuote", getShippingQuote),
  "GET /stats": () => ({ ...stats, _pyroscope: pyroscope }),
  "POST /stats/reset": () => { for (const k of Object.keys(stats)) delete stats[k]; return {} },
  "GET /health": () => "ok",
}

Bun.serve({
  port: 8080,
  async fetch(req) {
    const route = ROUTES[`${req.method} ${new URL(req.url).pathname}`]
    if (!route) return new Response("not found", { status: 404 })
    try { return Response.json((await route()) ?? null) } catch (err) { console.error(err); return new Response("error", { status: 500 }) }
  },
})
console.log("tm-bun on :8080")
