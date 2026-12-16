#!/usr/bin/env node
// Compare one app across two time windows (old build vs new build), per function (plan P2):
//   CPU (stock agent):           CPU ns (Metric A), share of the app's CPU (Metric C), change in points;
//                                with the collector's -calls (prioby_calls): calls and CPU per call (Metric B2)
//   fireweave_net / _fsync:      calls, wait ns, ns per call (Metric B1)
// Run by hand after a deploy. Reads only the Parca query API the UI uses (parca.query.v1alpha1.QueryService:
// Query with REPORT_TYPE_TOP, QueryRange with sum_by), the same gRPC client as lab/tool-matrix/fw-judge.mjs.
// usage: node collector/scripts/compare.mjs --container <name> --a <from>/<to> --b <from>/<to>
//          [--fn scoreOrders,listProducts] [--top 15] [--parca localhost:7070] [--out results]
//   <from>/<to>: ISO times (2026-12-16T14:46:40Z) or epoch ms.
//   --fn: exact function names, as Parca shows them (inlined functions included); default: the --top functions.
// needs: `npm ci` in lab/ (gRPC client, protos), and the agent relabel rules in lab/parca/parca-agent.yaml that add
// container_id (joins agent profiles to collector profiles, which carry container_id only) and version (the app's build).
import { mkdirSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..")
const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d }
const time = (s) => (/^\d+$/.test(s) ? Number(s) : Date.parse(s))
const window = (s) => { const [f, t] = (s ?? "").split("/").map(time); if (!(f < t)) throw new Error(`bad window "${s}": want <from>/<to>`); return [f, t] }
const CONTAINER = arg("container"), TOP = Number(arg("top", 15)), FNS = arg("fn")?.split(",")
if (!CONTAINER) { console.error("usage: node collector/scripts/compare.mjs --container <name> --a <from>/<to> --b <from>/<to> [--fn a,b] [--top 15]"); process.exit(2) }
const WIN = { a: window(arg("a")), b: window(arg("b")) }

const LAB = join(ROOT, "lab")
const require = createRequire(join(LAB, "package.json"))
const grpc = require("@grpc/grpc-js"), protoLoader = require("@grpc/proto-loader")
const def = protoLoader.loadSync("parca/query/v1alpha1/query.proto", { includeDirs: [join(LAB, "proto")], longs: String, enums: String, defaults: true, oneofs: true })
const parca = new (grpc.loadPackageDefinition(def).parca.query.v1alpha1.QueryService)(arg("parca", "localhost:7070"), grpc.credentials.createInsecure(), { "grpc.max_receive_message_length": 2e8 })
const ts = (ms) => ({ seconds: String(Math.floor(ms / 1000)), nanos: (ms % 1000) * 1e6 })
const call = (m, req) => new Promise((ok, ko) => parca[m](req, { deadline: Date.now() + 60000 }, (e, r) => (e ? ko(e) : ok(r))))

const CPU = "parca_agent:samples:count:cpu:nanoseconds:delta"
const CALLS = "prioby_calls:calls:count:calls:count:delta"
const WAITS = {
  net: ["fireweave_net:net_wait:nanoseconds:calls:count:delta", "fireweave_net:calls:count:calls:count:delta"],
  fsync: ["fireweave_fsync:fsync_wait:nanoseconds:calls:count:delta", "fireweave_fsync:calls:count:calls:count:delta"],
}

// Function names in the window with their top-table value (used only to choose rows: Parca's top table sums every
// location of a function, so a function twice in one stack counts twice), and the profile total.
async function top(query, [from, to]) {
  try {
    const r = await call("Query", { mode: "MODE_MERGE", merge: { query, start: ts(from), end: ts(to) }, reportType: "REPORT_TYPE_TOP" })
    const fns = {}
    for (const n of r.top?.list ?? []) if (n.meta?.function?.name) fns[n.meta.function.name] = Number(n.cumulative)
    return { total: Number(r.total ?? 0), fns }
  } catch (e) { if (/no profiles|not found|empty/i.test(e.details ?? "")) return { total: 0, fns: {} }; throw e }
}
// Value of the samples whose stack holds `fn` (each sample once): the row's number.
async function through(query, [from, to], fn) {
  try {
    const filter = [{ stackFilter: { criteria: { functionName: { equal: fn } } } }]
    return Number((await call("Query", { mode: "MODE_MERGE", merge: { query, start: ts(from), end: ts(to) }, reportType: "REPORT_TYPE_TOP", filter })).total ?? 0)
  } catch (e) { if (/no profiles|not found|empty/i.test(e.details ?? "")) return 0; throw e }
}
// container_id and version label values the agent saw for the container in the window
async function ids([from, to]) {
  const r = await call("QueryRange", { query: `${CPU}{container="${CONTAINER}"}`, start: ts(from), end: ts(to), step: { seconds: "10" }, sumBy: ["container_id", "version"] })
  const get = (s, n) => s.labelset?.labels?.find((l) => l.name === n)?.value
  const set = (n) => [...new Set(r.series.map((s) => get(s, n)).filter(Boolean))]
  return { containerIds: set("container_id"), versions: set("version") }
}

// rows: the --fn names, else the TOP functions by their larger top-table value in either window. The top table names
// only a location's first function (upstream/parca/pkg/query/top.go: "TODO: Return or merge multiple lines"), so
// functions inlined into another one are missing from it; name them with --fn (the stack filter matches them).
const choose = (t, names) => FNS ?? [...names].sort((x, y) => Math.max(t.a.fns[y] ?? 0, t.b.fns[y] ?? 0) - Math.max(t.a.fns[x] ?? 0, t.b.fns[x] ?? 0)).slice(0, TOP)

const out = { container: CONTAINER, windows: {}, cpu: [], waits: {} }
for (const w of ["a", "b"]) out.windows[w] = { from: new Date(WIN[w][0]).toISOString(), to: new Date(WIN[w][1]).toISOString(), ...(await ids(WIN[w])) }

// collector profiles carry container_id only: select them by the ids the agent saw for the container
const sel = (w) => { const c = out.windows[w].containerIds; return c.length ? `{container_id=~"${c.join("|")}"}` : null }

// Metric A + C from the stock agent's CPU profile; B2 = CPU ns / calls when the collector counts the function
const cpuQ = `${CPU}{container="${CONTAINER}"}`
const cpu = { a: await top(cpuQ, WIN.a), b: await top(cpuQ, WIN.b) }
out.cpuTotalNs = { a: cpu.a.total, b: cpu.b.total }
for (const fn of choose(cpu, new Set([...Object.keys(cpu.a.fns), ...Object.keys(cpu.b.fns)]))) {
  const side = async (w) => {
    const ns = await through(cpuQ, WIN[w], fn), calls = sel(w) ? await through(CALLS + sel(w), WIN[w], fn) : 0
    return { ns, share: cpu[w].total ? ns / cpu[w].total : 0, calls, nsPerCall: calls ? ns / calls : null }
  }
  const a = await side("a"), b = await side("b")
  out.cpu.push({ fn, a, b, deltaPoints: 100 * (b.share - a.share) })
}

// Metric B1 from the collector, joined on the container_id(s) the agent saw for the container
for (const [kind, [waitT, callsT]] of Object.entries(WAITS)) {
  const wait = { a: sel("a") ? await top(waitT + sel("a"), WIN.a) : { fns: {} }, b: sel("b") ? await top(waitT + sel("b"), WIN.b) : { fns: {} } }
  const side = async (w, fn) => {
    if (!sel(w)) return { calls: 0, ns: 0, nsPerCall: null }
    const ns = await through(waitT + sel(w), WIN[w], fn), calls = await through(callsT + sel(w), WIN[w], fn)
    return { calls, ns, nsPerCall: calls ? ns / calls : null }
  }
  out.waits[kind] = []
  for (const fn of choose(wait, new Set([...Object.keys(wait.a.fns), ...Object.keys(wait.b.fns)]))) {
    const a = await side("a", fn), b = await side("b", fn)
    if (a.calls || b.calls) out.waits[kind].push({ fn, a, b }) // no row for a function with no wait of this kind
  }
}

// --- report ---
const ms = (ns) => (ns / 1e6).toFixed(1)
const pct = (x) => (100 * x).toFixed(1) + "%"
const arrow = (a, b, f) => `${f(a)} → ${f(b)}`
const md = [`# ${CONTAINER}: window A vs window B`, ""]
for (const w of ["a", "b"]) {
  const x = out.windows[w]
  md.push(`- **${w.toUpperCase()}**: ${x.from} → ${x.to}; version ${x.versions.join(", ") || "(no version label)"}; container ${x.containerIds.map((c) => c.slice(0, 12)).join(", ") || "(no container_id label)"}`)
}
const b2 = out.cpu.some((r) => r.a.calls || r.b.calls) // only functions the collector counts (-calls) have a B2 value
const perCall = (v) => (v == null ? "—" : (v / 1e3).toFixed(1))
md.push("", `## CPU per function (Metric A, C${b2 ? ", B2" : ""}), stock agent${b2 ? " + collector call counts" : ""}. App CPU: ${arrow(out.cpuTotalNs.a, out.cpuTotalNs.b, ms)} ms`, "",
  `| function | CPU ms (A → B) | share of app CPU (A → B) | change, points |${b2 ? " calls (A → B) | CPU µs per call (A → B) |" : ""}`, `|---|---|---|---|${b2 ? "---|---|" : ""}`,
  ...out.cpu.map((r) => `| ${r.fn} | ${arrow(r.a.ns, r.b.ns, ms)} | ${arrow(r.a.share, r.b.share, pct)} | ${r.deltaPoints >= 0 ? "+" : ""}${r.deltaPoints.toFixed(1)} |` +
    (b2 ? ` ${r.a.calls} → ${r.b.calls} | ${arrow(r.a.nsPerCall, r.b.nsPerCall, perCall)} |` : "")))
for (const [kind, rows] of Object.entries(out.waits)) {
  md.push("", `## ${kind} waits per function (Metric B1), collector`, "")
  if (!rows.length) { md.push("No data in either window."); continue }
  md.push("| function | calls (A → B) | wait ms (A → B) | ms per call (A → B) |", "|---|---|---|---|",
    ...rows.map((r) => `| ${r.fn} | ${r.a.calls} → ${r.b.calls} | ${arrow(r.a.ns, r.b.ns, ms)} | ${arrow(r.a.nsPerCall, r.b.nsPerCall, (v) => (v == null ? "—" : (v / 1e6).toFixed(2)))} |`))
}
const text = md.join("\n") + "\n"
console.log(text)
const dir = resolve(arg("out", "results")), base = join(dir, `compare-${CONTAINER}-${new Date().toISOString().replace(/[:.]/g, "-")}`)
mkdirSync(dir, { recursive: true })
writeFileSync(base + ".md", text)
writeFileSync(base + ".json", JSON.stringify(out, null, 2))
console.log(`saved ${base}.md and .json`)
process.exit(0)
