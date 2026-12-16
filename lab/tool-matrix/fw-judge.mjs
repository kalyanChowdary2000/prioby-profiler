#!/usr/bin/env node
// Judge for the Prioby collector (container "prioby"; named fwcollector before plan.md D27) and stock Parca.
// Runs load on the apps started WITHOUT any profiler settings, then scores, from the same run:
//   - the collector: fireweave_net (send-side stack, send-to-last-reply time) and fireweave_fsync
//   - stock Parca: parca_agent wallclock (off-CPU) for the same container; CPU and memory (D21: ported from
//     the deleted judge.mjs, Parca rows only)
// against each app's own /stats. Raw eBPF numbers come from the latest raw-*.json (those runs used
// the perf-map settings). Thresholds: waits >= 10% of the true time = found, >= 1% = partly;
// CPU >= 10% of the app's CPU profile = found, > 0.5% = partly; memory >= 30% of a memory profile, > 2% = partly.
// The collector records waits only, so its CPU and memory cells stay empty.
// usage: node fw-judge.mjs [--seconds 45] [--targets java-plain,...] [--kinds cpu,memory,disk,db,net] [--no-restart]
// needs: the plain app services (docker compose -f apps/<lang>/compose.yml up -d <service>), lab/parca, deploy/compose.lab.yml
import { execFile } from "node:child_process"
import { readFileSync, readdirSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"

const here = dirname(fileURLToPath(import.meta.url))
const run = promisify(execFile)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d }
const SECONDS = Number(arg("seconds", 45))
const KINDS = arg("kinds", "cpu,memory,disk,db,net").split(",")

const W = { cpu: [["GET", "/cpu", 15, "cpu", "scoreOrders"]], memory: [["POST", "/memory", 15, "memory", "renderCatalogRows"]], disk: [["POST", "/disk", 15, "disk", "saveReceiptSync"]], db: [["GET", "/db", 25, "db", "listProducts"]], net: [["GET", "/net", 25, "net", "getShippingQuote"]] }
const SYNC = { db: [["GET", "/db-sync", 25, "db-sync", "listProductsSync"]], net: [["GET", "/net-sync", 25, "net-sync", "getShippingQuoteSync"]] }
const ASYNC = { db: [["GET", "/db-async", 25, "db-async", "listProductsAsync"]], net: [["GET", "/net-async", 25, "net-async", "getShippingQuoteAsync"]] }
// raw: the raw eBPF run of the same language (with perf-map settings where it needed them)
// parcaScrape: Parca scrape job of the app's own memory profile (lab/parca/parca.yaml); other apps have none in Parca
const TARGETS = {
  "java-plain": { lang: "Java", container: "tm-java-plain", case: "camel", raw: "java-fp" },
  "dotnet-plain": { lang: ".NET", container: "tm-dotnet-plain", case: "pascal", extra: SYNC, raw: "dotnet-perfmap" },
  "go-plain": { lang: "Go", container: "tm-go-plain", case: "camel", raw: "go-plain", parcaScrape: "tm-go-plain" },
  "python-plain": { lang: "Python", container: "tm-python-plain", case: "snake", extra: ASYNC, raw: "python-perf" },
  "node-noflags": { lang: "Node.js", container: "tm-node-noflags", case: "camel", raw: "node" },
  rust: { lang: "Rust", container: "tm-rust", case: "snake", extra: ASYNC, raw: "rust", parcaScrape: "tm-rust" },
  "ruby-plain": { lang: "Ruby", container: "tm-ruby-plain", case: "snake", raw: "ruby-plain" },
  bun: { lang: "Bun", container: "tm-bun", case: "camel", raw: "bun" },
  // L3: the plain app with the Prioby SDK on (sdk/<language>); sdk = the wait kinds its prioby_async covers, plus memory (P19)
  "node-sdk": { lang: "Node.js", container: "tm-node-sdk", case: "camel", raw: "node", sdk: ["db", "net"] },
  "bun-sdk": { lang: "Bun", container: "tm-bun-sdk", case: "camel", raw: "bun", sdk: ["db", "net"] },
  "dotnet-sdk": { lang: ".NET", container: "tm-dotnet-sdk", case: "pascal", extra: SYNC, raw: "dotnet-perfmap", sdk: [] },
  "java-sdk": { lang: "Java", container: "tm-java-sdk", case: "camel", raw: "java-fp", sdk: ["net"] },
  "ruby-sdk": { lang: "Ruby", container: "tm-ruby-sdk", case: "snake", raw: "ruby-plain", sdk: ["db", "net"] },
  "python-sdk": { lang: "Python", container: "tm-python-sdk", case: "snake", extra: ASYNC, raw: "python-perf", sdk: ["db-async", "net-async"] },
}
// default: the 8 SDK-off apps. More targets in one run overflow the lab Parca store (4 GiB active memory) and older data is dropped.
const SELECTED = arg("targets", Object.keys(TARGETS).filter((t) => !TARGETS[t].sdk).join(",")).split(",")
for (const t of SELECTED) if (!TARGETS[t]) throw new Error(`unknown target ${t}`)

const norm = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, "")
const spell = (name, style) => style === "snake" ? name.replace(/[A-Z]/g, (c) => "_" + c.toLowerCase()) : style === "pascal" ? name[0].toUpperCase() + name.slice(1) : name

// Parca query client (same setup as judge.mjs)
const UI = join(here, "..") // lab/: package.json (gRPC client) and proto/
const require = createRequire(join(UI, "package.json"))
const grpc = require("@grpc/grpc-js"), protoLoader = require("@grpc/proto-loader")
const def = protoLoader.loadSync("parca/query/v1alpha1/query.proto", { includeDirs: [join(UI, "proto")], longs: String, enums: String, defaults: true, oneofs: true })
const parca = new (grpc.loadPackageDefinition(def).parca.query.v1alpha1.QueryService)("localhost:7070", grpc.credentials.createInsecure(), { "grpc.max_receive_message_length": 2e8 })
const ts = (ms) => ({ seconds: String(Math.floor(ms / 1000)), nanos: (ms % 1000) * 1e6 })
const call = (m, req) => new Promise((ok, ko) => parca[m](req, { deadline: Date.now() + 30000 }, (e, r) => (e ? ko(e) : ok(r))))
async function total(query, [from, to], contains) {
  const filter = contains ? [{ stackFilter: { criteria: { functionName: { contains } } } }] : []
  try {
    const r = await call("Query", { mode: "MODE_MERGE", merge: { query, start: ts(from), end: ts(to) }, reportType: "REPORT_TYPE_TOP", filter })
    return Number(r.total ?? 0)
  } catch (e) { if (/no profiles|not found|empty/i.test(e.details ?? "")) return 0; throw e }
}
// Value through `fn`, minus names that contain it ("listProducts" also matches "listProductsSync").
async function through(query, win, fn, all) {
  let v = await total(query, win, fn)
  for (const o of all) if (o !== fn && o.includes(fn)) v -= await total(query, win, o)
  return Math.max(0, v)
}

const NET = "fireweave_net:net_wait:nanoseconds:calls:count:delta"
const NETN = "fireweave_net:calls:count:calls:count:delta"
const FS = "fireweave_fsync:fsync_wait:nanoseconds:calls:count:delta"
const FSN = "fireweave_fsync:calls:count:calls:count:delta"
const WALL = "parca_agent:wallclock:nanoseconds:samples:count:delta"
const CPU = "parca_agent:samples:count:cpu:nanoseconds:delta"
const ASYNC_T = "prioby_async:async_wait:nanoseconds:calls:count:delta"
const verdict = (ratio) => (ratio >= 0.1 ? "y" : ratio >= 0.01 ? "p" : "n")
const shareVerdict = (s, found, partly) => (s >= found ? "y" : s > partly ? "p" : "n")
console.assert(shareVerdict(0.1, 0.1, 0.005) === "y" && shareVerdict(0.006, 0.1, 0.005) === "p" && shareVerdict(0.29, 0.3, 0.02) === "p" && shareVerdict(0.02, 0.3, 0.02) === "n", "share self-check")
let profTypes // Parca profile types as query strings, fetched once
const typesMatching = async (re) => (profTypes ??= (await call("ProfileTypes", {})).types.map((x) => `${x.name}:${x.sampleType}:${x.sampleUnit}:${x.periodType}:${x.periodUnit}${x.delta ? ":delta" : ""}`)).filter((x) => re.test(x))
// Share of a profile through `fn`: the best of several profile types (judge.mjs rule). null if no type has data.
async function bestShare(queries, win, f, fns) {
  let best = null
  for (const query of queries) {
    const all = await total(query, win)
    if (!all) continue
    const share = (await through(query, win, f, fns)) / all
    if (!best || share > best.share) best = { share, type: query }
  }
  return best
}

// latest raw eBPF verdicts (results/raw-*.json), by run name
const rawFile = readdirSync(join(here, "results")).filter((f) => /^raw-.*\.json$/.test(f)).sort()
const RAW = {}
for (const f of rawFile) for (const r of JSON.parse(readFileSync(join(here, "results", f), "utf8")).results ?? []) RAW[r.name] = r

// Both agents must start after the apps: the Parca agent stops naming interpreted code in containers
// started after it, and the collector uses the same tracer.
if (!process.argv.includes("--no-restart")) {
  await run("docker", ["restart", "parca-lab-parca-agent-1", "prioby"])
  console.log("restarted the Parca agent and the collector; waiting 30 s for them to load")
  await sleep(30000)
}

// --- load ---
const runs = []
for (const name of SELECTED) {
  const t = TARGETS[name]
  const endpoints = KINDS.flatMap((k) => [...(W[k] ?? []), ...(t.extra?.[k] ?? [])])
  const id = (await run("docker", ["inspect", "-f", "{{.Id}}", t.container])).stdout.trim()
  process.stdout.write(`${name}: ${SECONDS} s of load on ${endpoints.map((e) => e[1]).join(" ")}… `)
  const { stdout } = await run("docker", ["run", "--rm", "--network", "toolmatrix", "-v", `${here}:/lg:ro`, "node:24-slim",
    "node", "/lg/loadgen.mjs", `http://${t.container}:8080`, String(SECONDS), "8", JSON.stringify(endpoints.map(([m, p, w]) => [m, p, w]))], { maxBuffer: 1 << 24 })
  const r = JSON.parse(stdout.trim().split("\n").at(-1))
  console.log(`${Object.values(r.counts).reduce((a, b) => a + b, 0)} calls, ${Object.values(r.errors).reduce((a, b) => a + b, 0)} errors`)
  runs.push({ name, ...t, id, endpoints, ...r })
  await sleep(2000)
}
console.log("waiting 30 s for the collector (10 s flush) and the Parca agent to upload…")
await sleep(30000)

// --- score ---
const results = []
for (const r of runs) {
  // Flushes are stamped with the START of their 10 s interval, so open the window one interval early;
  // every query filters by container, so earlier data of other apps cannot leak in.
  const win = [r.startedAt - 11000, r.endedAt + 12000]
  const fns = r.endpoints.map((e) => spell(e[4], r.case))
  const fw = `container_id="${r.id}"`, pa = `container="${r.container}"`
  const cells = {}
  for (const [, , , kind, fn] of r.endpoints) {
    const key = Object.keys(r.stats).find((k) => norm(k) === norm(fn))
    const tm = key ? r.stats[key] : null
    const f = spell(fn, r.case)
    const cell = { fn, truth: tm }
    if (kind === "cpu" || kind === "memory") { // share of the app's own profile; no answer key needed, no collector cell
      let queries = [`${CPU}{${pa}}`], found = 0.1, partly = 0.005
      if (kind === "memory") {
        queries = r.parcaScrape ? (await typesMatching(/^memory:/)).map((x) => `${x}{job="${r.parcaScrape}"}`) : []
        found = 0.3; partly = 0.02
      }
      // judge.mjs window: the agent needs no early start (only the collector stamps flushes with the interval start),
      // and extra idle time before the load would dilute a memory gauge.
      const b = await bestShare(queries, [r.startedAt - 1000, r.endedAt + 12000], f, fns)
      cell.parca = b ? { verdict: shareVerdict(b.share, found, partly), share: b.share, evidence: `${Math.round(100 * b.share)}% of ${b.type}` }
        : { verdict: "n", evidence: `no ${kind} profile` }
      cell.note = "— (waits only)"
      if (r.sdk && kind === "memory") { // SDK (L3): the runtime's own heap profile, same share rule as Parca memory
        const s = await bestShare((await typesMatching(/^prioby_memory:/)).map((x) => `${x}{${fw}}`), [r.startedAt - 1000, r.endedAt + 12000], f, fns)
        cell.sdk = s ? { verdict: shareVerdict(s.share, found, partly), share: s.share, evidence: `${Math.round(100 * s.share)}% of ${s.type.split("{")[0]}` } : { verdict: "n", evidence: "no prioby_memory profile" }
      }
      const raw = RAW[r.raw]?.cells?.[kind]?.raw
      if (raw) cell.raw = { verdict: raw.verdict, share: raw.share, evidence: `${raw.evidence} [run ${r.raw}]` }
      cells[kind] = cell
      continue
    }
    if (!tm?.totalMs) { cells[kind] = { ...cell, note: "no answer key (/stats)" }; continue }
    const port = kind.startsWith("db") ? "5432" : kind.startsWith("net") ? "8080" : null
    // the collector (cell key "fw" kept for the saved results)
    if (kind === "disk") {
      const ns = await through(`${FS}{${fw}}`, win, f, fns)
      const ratio = ns / 1e6 / tm.totalMs
      const n = await through(`${FSN}{${fw}}`, win, f, fns), appCalls = await total(`${FSN}{${fw}}`, win)
      cell.fw = { verdict: verdict(ratio), ratio, evidence: `${Math.round(100 * ratio)}% of the true ${Math.round(tm.totalMs)} ms (fsync timing)`, calls: n, appCalls, trueCalls: tm.calls }
    } else {
      const sel = `${fw},dport="${port}"`
      const ns = await through(`${NET}{${sel}}`, win, f, fns)
      const ratio = ns / 1e6 / tm.totalMs
      cell.fw = { verdict: verdict(ratio), ratio, evidence: `${Math.round(100 * ratio)}% of the true ${Math.round(tm.totalMs)} ms (send-to-reply timing)` }
      if (cell.fw.verdict === "n") {
        const all = await total(`${NET}{${sel}}`, win), n = await total(`${NETN}{${sel}}`, win)
        if (n) Object.assign(cell.fw, { verdict: "p", evidence: `per app only: ${n} calls to port ${port} timed, ${Math.round(all / 1e6)} ms in all (no function)` })
      }
    }
    // SDK (L3): the function that started the async call, from prioby_async
    if (r.sdk?.includes(kind)) {
      const sns = await through(`${ASYNC_T}{${fw}}`, win, f, fns), sr = sns / 1e6 / tm.totalMs
      cell.sdk = { verdict: verdict(sr), ratio: sr, evidence: `${Math.round(100 * sr)}% of the true ${Math.round(tm.totalMs)} ms (SDK async timing)` }
    }
    // stock Parca, same run
    const pns = await through(`${WALL}{${pa}}`, win, f, fns)
    const pr = pns / 1e6 / tm.totalMs
    cell.parca = { verdict: verdict(pr), ratio: pr, evidence: `${Math.round(100 * pr)}% of the true ${Math.round(tm.totalMs)} ms (off-CPU)` }
    const raw = RAW[r.raw]?.cells?.[kind]?.raw
    if (raw) cell.raw = { verdict: raw.verdict, ratio: raw.ratio, evidence: `${raw.evidence} [run ${r.raw}]` }
    cells[kind] = cell
  }
  results.push({ name: r.name, lang: r.lang, container: r.container, id: r.id, window: win, counts: r.counts, errors: r.errors, stats: r.stats, cells })
}

const M = { y: "✓", p: "!", n: "✕" }
for (const res of results) {
  console.log(`\n${res.name} (${res.lang})`)
  console.table(Object.fromEntries(Object.entries(res.cells).map(([k, c]) => [`${k} (${c.fn})`, {
    "prioby collector": c.fw ? `${M[c.fw.verdict]} ${c.fw.evidence}`.slice(0, 64) : c.note,
    "stock Parca": c.parca ? `${M[c.parca.verdict]} ${c.parca.evidence}`.slice(0, 48) : "",
    ...(c.sdk ? { "prioby SDK": `${M[c.sdk.verdict]} ${c.sdk.evidence}`.slice(0, 48) } : {}),
    "raw eBPF": c.raw ? `${M[c.raw.verdict]} ${c.raw.evidence}`.slice(0, 48) : "",
    ...(c.fw?.trueCalls ? { "fsync calls (fn / app / true)": `${c.fw.calls} / ${c.fw.appCalls} / ${c.fw.trueCalls}` } : {}),
  }])))
}
const out = join(here, "results", `fw-${new Date().toISOString().replace(/[:.]/g, "-")}.json`)
writeFileSync(out, JSON.stringify({ seconds: SECONDS, kinds: KINDS, results }, null, 2))
console.log(`\nsaved ${out}`)
process.exit(0)
