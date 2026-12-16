// OBI judge: OpenTelemetry eBPF Instrumentation gives trace spans, not profiles, so only the database and network
// problems are tested. For each app: load its db/net endpoints, then link every client span (SQL to :5432, HTTP to
// tm-shipping) to the server span of the same trace, and compare with the app's own /stats.
// usage: node obi-judge.mjs [--targets go,java] [--seconds 45]   needs: lab base + apps running, Docker.
import { execFile } from "node:child_process"
import { mkdirSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import assert from "node:assert"

const here = dirname(fileURLToPath(import.meta.url))
const run = promisify(execFile)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d }
const SECONDS = Number(arg("seconds", 45))
const norm = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, "")

const BASE = [["/db", "db", "listProducts"], ["/net", "net", "getShippingQuote"]]
const SYNC = [["/db-sync", "db-sync", "listProductsSync"], ["/net-sync", "net-sync", "getShippingQuoteSync"]]
const ASYNC = [["/db-async", "db-async", "listProductsAsync"], ["/net-async", "net-async", "getShippingQuoteAsync"]]
const TARGETS = { java: BASE, dotnet: [...BASE, ...SYNC], go: BASE, python: [...BASE, ...ASYNC], node: BASE, rust: [...BASE, ...ASYNC], ruby: BASE, bun: BASE }
const SELECTED = arg("targets", Object.keys(TARGETS).join(",")).split(",")

// The JSON trace printer writes one JSON array of spans per line; other lines are logs.
const parseSpans = (text) => text.split("\n").filter((l) => l.startsWith("[{")).flatMap((l) => JSON.parse(l))
assert.equal(parseSpans('time=x\n[{"type":"HTTP","traceID":"a"}]\n').length, 1)

await run("docker", ["rm", "-f", "obi"]).catch(() => {})
await run("docker", ["run", "-d", "--name", "obi", "--privileged", "--pid=host", "-e", "OTEL_EBPF_OPEN_PORT=8080",
  "-e", "OTEL_EBPF_TRACE_PRINTER=json", "otel/ebpf-instrument:v1.0.1"])
// Java needs OBI's agent injected into the JVM first; 30 s was not enough in the first run.
console.log("OBI started; waiting 60 s for it to find the apps")
await sleep(60000)

const runs = []
for (const name of SELECTED) {
  const eps = TARGETS[name]
  process.stdout.write(`${name}: ${SECONDS} s of load… `)
  const { stdout } = await run("docker", ["run", "--rm", "--network", "toolmatrix", "-v", `${here}:/lg:ro`, "node:24-slim", "node", "/lg/loadgen.mjs",
    `http://tm-${name}:8080`, String(SECONDS), "8", JSON.stringify(eps.map(([p]) => ["GET", p, 1]))], { maxBuffer: 1 << 24 })
  const r = JSON.parse(stdout.trim().split("\n").at(-1))
  console.log(`${Object.values(r.counts).reduce((a, b) => a + b, 0)} calls, ${Object.values(r.errors).reduce((a, b) => a + b, 0)} errors`)
  runs.push({ name, eps, ...r })
}
await sleep(10000) // spans are printed with a short delay
const { stdout: logs } = await run("docker", ["logs", "obi"], { maxBuffer: 1 << 30 })
const spans = parseSpans(logs)
await run("docker", ["rm", "-f", "obi"])

const results = runs.map((r) => {
  const t0 = r.startedAt * 1000, t1 = r.endedAt * 1000 // span times are microseconds since 1970
  const inWin = spans.filter((s) => +s.start >= t0 && +s.start <= t1)
  // Match on the URL path: some runtimes (Java) report the route as "/*".
  const pathOf = (s) => (s.attributes.url || s.attributes.route || "").split("?")[0]
  const routeOf = new Map(inWin.filter((s) => s.type === "HTTP" && s.attributes.serverPort === "8080" && pathOf(s) !== "/quote").map((s) => [s.traceID, pathOf(s)]))
  const client = {
    db: inWin.filter((s) => s.type === "SQLClient" && s.attributes.serverPort === "5432"),
    net: inWin.filter((s) => s.type === "HTTPClient" && s.attributes.url === "/quote"),
  }
  const cells = {}
  for (const [path, kind, fn] of r.eps) {
    const key = Object.keys(r.stats).find((k) => norm(k) === norm(fn)), truth = key ? r.stats[key] : null
    const all = client[kind.startsWith("db") ? "db" : "net"], linked = all.filter((s) => routeOf.get(s.traceID) === path)
    const ms = (list) => list.reduce((a, s) => a + Number(s.durationUSec) / 1000, 0)
    const ratio = truth?.totalMs ? ms(linked) / truth.totalMs : 0
    // OBI never names the function; the best it can do is the endpoint. Endpoint = "partly found" in this lab's rules.
    const verdict = ratio >= 0.1 ? "p" : all.length ? "p" : "n"
    const evidence = ratio >= 0.1 ? `per endpoint: ${linked.length} calls linked to ${path}, ${Math.round(100 * ratio)}% of the true ${Math.round(truth.totalMs)} ms`
      : all.length ? `per service only: ${all.length} calls seen, ${Math.round(ms(all))} ms in all, not linked to ${path}` : "no spans"
    cells[kind] = { fn, path, truth, verdict, evidence, linked: { n: linked.length, ms: ms(linked) }, all: { n: all.length, ms: ms(all) },
      statement: all[0]?.attributes.statement?.slice(0, 80) ?? null }
  }
  return { name: r.name, window: [r.startedAt, r.endedAt], counts: r.counts, errors: r.errors, stats: r.stats, servers: routeOf.size, cells }
})

for (const r of results) {
  console.log(`\n${r.name} (${r.servers} server spans)`)
  for (const [k, c] of Object.entries(r.cells)) console.log(`  ${k.padEnd(9)} ${c.verdict} ${c.evidence}`)
}
mkdirSync(join(here, "results"), { recursive: true })
const out = join(here, "results", `obi-${new Date().toISOString().replace(/[:.]/g, "-")}.json`)
writeFileSync(out, JSON.stringify({ seconds: SECONDS, obi: "otel/ebpf-instrument:v1.0.1", results }, null, 1))
console.log(`saved ${out}`)
