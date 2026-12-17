#!/usr/bin/env node
// Data inventory for the apps of one judge run: which profile types in Parca hold data for each app, which
// labels they carry, and what each type records for each of the app's functions, next to the app's /stats.
// Answers "do we collect all the data from this app?" across every layer: stock agent (CPU, off-CPU,
// memory scrape), collector (fireweave_net, fireweave_fsync, prioby_calls), SDK (prioby_async, prioby_memory).
// usage: node inventory.mjs [results/fw-<time>.json]   (default: the newest fw-*.json)
import { readdirSync, readFileSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const here = dirname(fileURLToPath(import.meta.url))
const file = process.argv[2] ?? join(here, "results", readdirSync(join(here, "results")).filter((f) => /^fw-.*\.json$/.test(f)).sort().at(-1))
const run = JSON.parse(readFileSync(file, "utf8"))

const LAB = join(here, "..")
const require = createRequire(join(LAB, "package.json"))
const grpc = require("@grpc/grpc-js"), protoLoader = require("@grpc/proto-loader")
const def = protoLoader.loadSync("parca/query/v1alpha1/query.proto", { includeDirs: [join(LAB, "proto")], longs: String, enums: String, defaults: true, oneofs: true })
const parca = new (grpc.loadPackageDefinition(def).parca.query.v1alpha1.QueryService)("localhost:7070", grpc.credentials.createInsecure(), { "grpc.max_receive_message_length": 2e8 })
const ts = (ms) => ({ seconds: String(Math.floor(ms / 1000)), nanos: (ms % 1000) * 1e6 })
const call = (m, req) => new Promise((ok, ko) => parca[m](req, { deadline: Date.now() + 60000 }, (e, r) => (e ? ko(e) : ok(r))))
const quiet = (e) => { if (/no profiles|not found|empty/i.test(e.details ?? "")) return 0; throw e }
const total = async (query, [from, to], fn) => {
  const filter = fn ? [{ stackFilter: { criteria: { functionName: { contains: fn } } } }] : []
  return Number((await call("Query", { mode: "MODE_MERGE", merge: { query, start: ts(from), end: ts(to) }, reportType: "REPORT_TYPE_TOP", filter }).catch(quiet))?.total ?? 0)
}
const labelValues = async (query, [from, to], names) => {
  const r = await call("QueryRange", { query, start: ts(from), end: ts(to), step: { seconds: "10" }, sumBy: names }).catch(() => ({ series: [] }))
  return Object.fromEntries(names.map((n) => [n, [...new Set(r.series.flatMap((s) => s.labelset?.labels?.filter((l) => l.name === n).map((l) => l.value) ?? []))]]))
}

const types = (await call("ProfileTypes", {})).types.map((x) => `${x.name}:${x.sampleType}:${x.sampleUnit}:${x.periodType}:${x.periodUnit}${x.delta ? ":delta" : ""}`)
  .filter((t) => !/^fireweave_ping/.test(t))
const unitOf = (t) => t.split(":")[2]
const fmt = (v, t) => (unitOf(t) === "nanoseconds" ? `${(v / 1e6).toFixed(0)} ms` : unitOf(t) === "bytes" ? `${(v / 1e6).toFixed(1)} MB` : String(v))

const out = { file: file.split("/").slice(-2).join("/"), apps: [] }
const lines = []
for (const r of run.results) {
  const sels = [`container="${r.container}"`, `container_id="${r.id}"`, `job="${r.container}"`] // agent, collector/SDK, Parca scrape
  const present = []
  for (const t of types) for (const s of sels) {
    const q = `${t}{${s}}`, all = await total(q, r.window)
    if (all) present.push({ type: t, sel: s, query: q, total: all, labels: await labelValues(q, r.window, ["version", "container_id", "kind", "dport"]) })
  }
  const fns = Object.keys(r.stats)
  const rows = []
  for (const fn of fns) {
    const row = { fn, trueCalls: r.stats[fn].calls, trueMs: Math.round(r.stats[fn].totalMs ?? 0), by: {} }
    // Parca names: main.scoreOrders (Go), scoreOrders (JS); /stats keys are the plain names
    for (const p of present) { const v = await total(p.query, r.window, fn); if (v) row.by[p.type.split(":").slice(0, 2).join(":")] = fmt(v, p.type) }
    rows.push(row)
  }
  out.apps.push({ name: r.name, container: r.container, present: present.map(({ query, ...p }) => p), functions: rows })
  lines.push(`\n## ${r.name} (${r.container})`, "", "| profile type | from | total | version | other labels |", "|---|---|---|---|---|",
    ...present.map((p) => `| ${p.type} | ${p.sel.split("=")[0]} | ${fmt(p.total, p.type)} | ${p.labels.version.join(", ") || "—"} | ${["kind", "dport"].filter((n) => p.labels[n].length).map((n) => `${n}=${p.labels[n].join("/")}`).join(" ")} |`),
    "", "| function | /stats calls | /stats ms | recorded by type (value through the function) |", "|---|---|---|---|",
    ...rows.map((x) => `| ${x.fn} | ${x.trueCalls} | ${x.trueMs} | ${Object.entries(x.by).map(([t, v]) => `${t}: ${v}`).join("; ") || "**nothing**"} |`))
}
console.log(`# Data inventory, ${out.file}`)
console.log(lines.join("\n"))
const save = file.replace(/fw-/, "inventory-")
writeFileSync(save, JSON.stringify(out, null, 2))
console.log(`\nsaved ${save}`)
process.exit(0)
