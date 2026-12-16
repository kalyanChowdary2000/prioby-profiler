// tm-node: the five planted problems (see ../../SPEC.md), TypeScript run directly by Node 24.
import Pyroscope from "@pyroscope/nodejs"
Pyroscope.init({ appName: process.env.PYROSCOPE_APPLICATION_NAME ?? "tm-node", serverAddress: "http://tm-pyroscope:4040", flushIntervalMs: 10000, wall: { collectCpuTime: true, samplingDurationMs: 10000 } })
Pyroscope.start()

import http from "node:http"
import { closeSync, fsyncSync, openSync, writeSync } from "node:fs"
import pg from "pg"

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
  "GET /stats": () => stats,
  "POST /stats/reset": () => { for (const k of Object.keys(stats)) delete stats[k]; return {} },
  "GET /health": () => "ok",
}

http.createServer(async (req, res) => {
  const route = ROUTES[`${req.method} ${new URL(req.url ?? "/", "http://x").pathname}`]
  if (!route) { res.writeHead(404); return res.end("not found") }
  try {
    const body = await route()
    res.writeHead(200, { "content-type": "application/json" })
    res.end(JSON.stringify(body ?? null))
  } catch (err) {
    console.error(err)
    res.writeHead(500); res.end("error")
  }
}).listen(8080, () => console.log("tm-node on :8080"))
