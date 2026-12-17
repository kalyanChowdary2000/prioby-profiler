#!/usr/bin/env node
// Compare one app before and after a change (two builds, or two time windows), per function:
//   CPU (stock agent): CPU time, share of the app's CPU; with the collector's -calls (prioby_calls) also calls and
//                      CPU per call
//   waits (collector): database and other services (fireweave_net), disk flushes (fireweave_fsync): calls, time,
//                      time per call
//   SDKs:              async database and HTTP waits (prioby_async), memory (prioby_memory), when an app sends them
// Needs only Node 18 or newer: no packages. Reads Parca's HTTP query API (the one its web page uses).
//
// usage: node compare.mjs --container <name> --a <side> --b <side> [options]
//   <side>        version=<v>      the app's build, by its version label (searched in the last --since)
//                 <from>/<to>      a time window: ISO times (2026-12-16T14:46:40Z) or epoch ms
//   --container   the app's container name as Parca's container label shows it; a regular expression
//                 matches several (replicas: "shop-.*")
//   --since       how far back version sides look (default 1h; s, m, h, d)
//   --fn a,b      exact function names to show, as Parca shows them
//   --match re    show only functions whose name matches this regular expression, e.g. '^main\.' (Go),
//                 'shop' (a package or class name); without --fn or --match the rows are the functions with the most
//                 time, which includes runtime and kernel frames
//   --top         rows per table (default 15)
//   --parca       Parca server (default http://localhost:7070); env PRIOBY_TOKEN is sent as a bearer token
//   --out         folder for the markdown and JSON reports (default results)
//   --fail-over N exit 1 if a function's time per call, or its share of the app's CPU, rose by more than N%
//                 (for a CI/CD gate; rows with fewer than 10 calls on a side are not judged)
// Needs the agent's relabel rules (deploy/parca-agent.yaml) that add container, container_id and version.
import { mkdirSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { gunzipSync } from "node:zlib"
import { pathToFileURL } from "node:url"

// --- pprof (the format Parca returns), decoded with no library ---
function varint(b, i) { let x = 0, m = 1, c; do { c = b[i++]; x += (c & 0x7f) * m; m *= 128 } while (c & 0x80); return [x, i] }
function fields(b) {
  const out = []
  for (let i = 0; i < b.length;) {
    let k, v; [k, i] = varint(b, i)
    const w = k & 7
    if (w === 0) [v, i] = varint(b, i)
    else if (w === 2) { let n; [n, i] = varint(b, i); v = b.subarray(i, i + n); i += n }
    else if (w === 1) { v = null; i += 8 } else if (w === 5) { v = null; i += 4 } else throw new Error(`pprof: wire type ${w}`)
    out.push([Math.floor(k / 8), w, v])
  }
  return out
}
const ints = (w, v) => { if (w === 0) return [v]; const r = []; for (let i = 0; i < v.length;) { let x; [x, i] = varint(v, i); r.push(x) } return r }

// Per function: the value of the samples whose stack holds it, each sample once (inlined functions included: every
// line of a location counts). Also the profile total.
export function fnTotals(gz) {
  const b = gz[0] === 0x1f && gz[1] === 0x8b ? gunzipSync(gz) : gz
  const strings = [], funcs = new Map(), locs = new Map(), samples = []
  for (const [f, w, v] of fields(b)) {
    if (f === 2) { // Sample: 1 location_id, 2 value
      const s = { locs: [], value: 0 }
      for (const [sf, sw, sv] of fields(v)) { if (sf === 1) s.locs.push(...ints(sw, sv)); else if (sf === 2 && !s.set) { s.value = ints(sw, sv)[0]; s.set = true } }
      samples.push(s)
    } else if (f === 4) { // Location: 1 id, 4 line (1 function_id)
      let id = 0; const fns = []
      for (const [lf, , lv] of fields(v)) { if (lf === 1) id = lv; else if (lf === 4) for (const [nf, , nv] of fields(lv)) if (nf === 1) fns.push(nv) }
      locs.set(id, fns)
    } else if (f === 5) { // Function: 1 id, 2 name
      let id = 0, name = 0, file = 0
      for (const [ff, , fv] of fields(v)) { if (ff === 1) id = fv; else if (ff === 2) name = fv; else if (ff === 4) file = fv }
      funcs.set(id, [name, file])
    } else if (f === 6) strings.push(Buffer.from(v).toString())
  }
  const fns = {}, files = {}
  let total = 0
  for (const s of samples) {
    total += s.value
    const names = new Set()
    for (const l of s.locs) for (const fid of locs.get(l) ?? []) {
      const [n, f] = funcs.get(fid) ?? [0, 0]
      if (strings[n]) { names.add(strings[n]); if (strings[f]) files[strings[n]] = strings[f] }
    }
    for (const n of names) fns[n] = (fns[n] ?? 0) + s.value
  }
  return { total, fns, files }
}

// --- Parca HTTP query API ---
const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d }
const PARCA = (/^https?:\/\//.test(arg("parca", "")) ? arg("parca") : `http://${arg("parca", "localhost:7070")}`).replace(/\/$/, "")
async function get(path, params) {
  const q = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) for (const x of [v].flat()) q.append(k, x)
  const headers = process.env.PRIOBY_TOKEN ? { Authorization: `Bearer ${process.env.PRIOBY_TOKEN}` } : {}
  const r = await fetch(`${PARCA}/api${path}?${q}`, { headers, signal: AbortSignal.timeout(120000) })
  const body = await r.json().catch(() => ({}))
  if (r.ok) return body
  if (/no data found|no profiles|not found/i.test(body.message ?? "")) return null
  throw new Error(`${path}: ${r.status} ${body.message ?? ""}`)
}
const iso = (ms) => new Date(ms).toISOString()
async function profile(query, [from, to]) {
  const r = await get("/profiles/query", { mode: "MODE_MERGE", "merge.query": query, "merge.start": iso(from), "merge.end": iso(to), reportType: "REPORT_TYPE_PPROF" })
  return r?.pprof ? fnTotals(Buffer.from(r.pprof, "base64")) : { total: 0, fns: {} }
}
async function labelValues(query, [from, to], names) {
  const r = await get("/profiles/query_range", { query, start: iso(from), end: iso(to), step: "10s", sumBy: names })
  const out = Object.fromEntries(names.map((n) => [n, new Set()]))
  for (const s of r?.series ?? []) for (const l of s.labelset?.labels ?? []) out[l.name]?.add(l.value)
  return Object.fromEntries(names.map((n) => [n, [...out[n]].sort()]))
}

// --- the comparison ---
const CPU = "parca_agent:samples:count:cpu:nanoseconds:delta"
const CALLS = "prioby_calls:calls:count:calls:count:delta"
const WAITS = [ // title, wait type, calls type, extra matcher
  ["Waits on the database and other services (network)", "fireweave_net:net_wait:nanoseconds:calls:count:delta", "fireweave_net:calls:count:calls:count:delta", ""],
  ["Disk flushes (fsync)", "fireweave_fsync:fsync_wait:nanoseconds:calls:count:delta", "fireweave_fsync:calls:count:calls:count:delta", ""],
  ["Async database calls (SDK)", "prioby_async:async_wait:nanoseconds:calls:count:delta", "prioby_async:calls:count:calls:count:delta", ',kind="db"'],
  ["Async HTTP calls (SDK)", "prioby_async:async_wait:nanoseconds:calls:count:delta", "prioby_async:calls:count:calls:count:delta", ',kind="http"'],
]

async function main() {
  const CONTAINER = arg("container"), TOP = Number(arg("top", 15)), FNS = arg("fn")?.split(",").map((s) => s.trim()).filter(Boolean)
  const MATCH = arg("match") ? new RegExp(arg("match")) : null
  const usage = "usage: node compare.mjs --container <name> --a version=<v>|<from>/<to> --b version=<v>|<from>/<to> [--since 1h] [--fn a,b | --match <regex>] [--top 15] [--parca http://localhost:7070] [--out results] [--fail-over 20]"
  if (!CONTAINER || !arg("a") || !arg("b")) { console.error(usage); process.exit(2) }
  const since = /^(\d+)([smhd])$/.exec(arg("since", "1h"))
  if (!since) { console.error(`--since ${arg("since")}: want e.g. 30m, 6h, 2d`); process.exit(2) }
  const now = Date.now(), back = Number(since[1]) * { s: 1e3, m: 6e4, h: 36e5, d: 864e5 }[since[2]]
  const time = (s) => (/^\d+$/.test(s) ? Number(s) : Date.parse(s))
  const side = (s) => {
    if (s.startsWith("version=")) return { version: s.slice(8), range: [now - back, now] }
    const [f, t] = s.split("/").map(time)
    if (!(f < t)) { console.error(`bad side "${s}": want version=<v> or <from>/<to>`); process.exit(2) }
    return { range: [f, t] }
  }
  const S = { a: side(arg("a")), b: side(arg("b")) }
  const failOver = arg("fail-over") == null ? null : Number(arg("fail-over"))
  const esc = (v) => v.replace(/["\\]/g, "\\$&")
  const agentSel = (w) => `{container=~"${esc(CONTAINER)}"${S[w].version != null ? `,version="${esc(S[w].version)}"` : ""}}`

  const out = { container: CONTAINER, sides: {}, cpu: [], waits: {}, memory: {} }
  for (const w of ["a", "b"]) {
    const l = await labelValues(CPU + agentSel(w), S[w].range, ["container_id", "version", "container"])
    out.sides[w] = { from: iso(S[w].range[0]), to: iso(S[w].range[1]), version: S[w].version ?? null, versions: l.version, containers: l.container, containerIds: l.container_id }
  }
  for (const w of ["a", "b"]) if (!out.sides[w].containerIds.length) {
    console.error(`side ${w.toUpperCase()}: no CPU profiles for container=~"${CONTAINER}"${S[w].version != null ? ` version="${S[w].version}"` : ""} between ${out.sides[w].from} and ${out.sides[w].to}. Check the name and version in Parca (labels container, version), or widen --since.`)
    process.exit(2)
  }
  if (S.a.version == null && S.b.version == null && S.a.range[1] + 10e3 > S.b.range[0] && S.b.range[1] + 10e3 > S.a.range[0])
    console.error("note: the two windows are less than 10 s apart; prioby writes every 10 s, so one window may count the other's calls")
  // collector and SDK series carry container_id: select them by the ids the agent saw for each side
  const idSel = (w, extra = "") => `{container_id=~"${out.sides[w].containerIds.join("|")}"${extra}}`
  const choose = (a, b) => FNS ?? [...new Set([...Object.keys(a.fns), ...Object.keys(b.fns)])].filter((f) => !MATCH || MATCH.test(f)).sort((x, y) => Math.max(a.fns[y] ?? 0, b.fns[y] ?? 0) - Math.max(a.fns[x] ?? 0, b.fns[x] ?? 0)).slice(0, TOP)

  const cpu = { a: await profile(CPU + agentSel("a"), S.a.range), b: await profile(CPU + agentSel("b"), S.b.range) }
  const calls = { a: await profile(CALLS + idSel("a"), S.a.range), b: await profile(CALLS + idSel("b"), S.b.range) }
  out.cpuTotalNs = { a: cpu.a.total, b: cpu.b.total }
  for (const fn of choose(cpu.a, cpu.b)) {
    const one = (w) => { const ns = cpu[w].fns[fn] ?? 0, n = calls[w].fns[fn] ?? 0; return { ns, share: cpu[w].total ? ns / cpu[w].total : 0, calls: n, nsPerCall: n ? ns / n : null } }
    const a = one("a"), b = one("b")
    out.cpu.push({ fn, a, b, deltaPoints: 100 * (b.share - a.share) })
  }
  for (const [title, waitT, callsT, extra] of WAITS) {
    const wait = { a: await profile(waitT + idSel("a", extra), S.a.range), b: await profile(waitT + idSel("b", extra), S.b.range) }
    const n = { a: await profile(callsT + idSel("a", extra), S.a.range), b: await profile(callsT + idSel("b", extra), S.b.range) }
    const rows = []
    for (const fn of choose(wait.a, wait.b)) {
      const one = (w) => { const ns = wait[w].fns[fn] ?? 0, c = n[w].fns[fn] ?? 0; return { calls: c, ns, nsPerCall: c ? ns / c : null } }
      const a = one("a"), b = one("b")
      if (a.calls || b.calls) rows.push({ fn, a, b })
    }
    out.waits[title] = rows
  }
  const types = (await get("/profiles/types", {}))?.types ?? []
  for (const t of types.filter((t) => t.name === "prioby_memory")) {
    const q = `${t.name}:${t.sampleType}:${t.sampleUnit}:${t.periodType}:${t.periodUnit}${t.delta ? ":delta" : ""}`
    const m = { a: await profile(q + idSel("a"), S.a.range), b: await profile(q + idSel("b"), S.b.range) }
    // live memory (not a delta) is a series of snapshots: their sum over a window has no meaning, their shares do
    if (m.a.total || m.b.total) out.memory[t.sampleType] = { live: !t.delta, rows: choose(m.a, m.b).map((fn) => ({ fn, a: m.a.fns[fn] ?? 0, b: m.b.fns[fn] ?? 0, shareA: m.a.total ? (m.a.fns[fn] ?? 0) / m.a.total : 0, shareB: m.b.total ? (m.b.fns[fn] ?? 0) / m.b.total : 0 })) }
  }

  // --- gate ---
  const rose = (a, b) => a > 0 && b > a * (1 + failOver / 100)
  out.regressions = []
  if (failOver != null) {
    for (const r of out.cpu) {
      if (r.a.calls >= 10 && r.b.calls >= 10 && rose(r.a.nsPerCall, r.b.nsPerCall)) out.regressions.push(`${r.fn}: CPU per call ${(r.a.nsPerCall / 1e3).toFixed(1)} → ${(r.b.nsPerCall / 1e3).toFixed(1)} µs`)
      else if (!(r.a.calls && r.b.calls) && r.a.share >= 0.01 && rose(r.a.share, r.b.share)) out.regressions.push(`${r.fn}: share of the app's CPU ${(100 * r.a.share).toFixed(1)}% → ${(100 * r.b.share).toFixed(1)}%`)
    }
    for (const [title, rows] of Object.entries(out.waits)) for (const r of rows)
      if (r.a.calls >= 10 && r.b.calls >= 10 && rose(r.a.nsPerCall, r.b.nsPerCall)) out.regressions.push(`${r.fn}: ${title.toLowerCase()} ${(r.a.nsPerCall / 1e6).toFixed(2)} → ${(r.b.nsPerCall / 1e6).toFixed(2)} ms per call`)
  }

  // --- report ---
  const ms = (ns) => (ns / 1e6).toFixed(1)
  const pct = (x) => (100 * x).toFixed(1) + "%"
  const arrow = (a, b, f) => `${f(a)} → ${f(b)}`
  const md = [`# ${CONTAINER}: A vs B`, ""]
  for (const w of ["a", "b"]) {
    const x = out.sides[w]
    md.push(`- **${w.toUpperCase()}**: ${x.version != null ? `version ${x.version}, ` : `versions ${x.versions.join(", ") || "(no version label)"}, `}${x.from} → ${x.to}; containers ${x.containers.join(", ") || "?"} (${x.containerIds.map((c) => c.slice(0, 12)).join(", ")})`)
  }
  const counted = out.cpu.some((r) => r.a.calls || r.b.calls)
  const perCall = (v) => (v == null ? "—" : (v / 1e3).toFixed(1))
  md.push("", `## CPU per function (stock agent${counted ? "; calls from prioby -calls" : ""}). App CPU: ${arrow(out.cpuTotalNs.a, out.cpuTotalNs.b, ms)} ms`, "",
    `| function | CPU ms (A → B) | share of app CPU (A → B) | change, points |${counted ? " calls (A → B) | CPU µs per call (A → B) |" : ""}`, `|---|---|---|---|${counted ? "---|---|" : ""}`,
    ...out.cpu.map((r) => `| ${r.fn} | ${arrow(r.a.ns, r.b.ns, ms)} | ${arrow(r.a.share, r.b.share, pct)} | ${r.deltaPoints >= 0 ? "+" : ""}${r.deltaPoints.toFixed(1)} |` +
      (counted ? ` ${r.a.calls} → ${r.b.calls} | ${arrow(r.a.nsPerCall, r.b.nsPerCall, perCall)} |` : "")))
  for (const [title, rows] of Object.entries(out.waits)) {
    if (!rows.length) continue
    md.push("", `## ${title}`, "", "| function | calls (A → B) | wait ms (A → B) | ms per call (A → B) |", "|---|---|---|---|",
      ...rows.map((r) => `| ${r.fn} | ${r.a.calls} → ${r.b.calls} | ${arrow(r.a.ns, r.b.ns, ms)} | ${arrow(r.a.nsPerCall, r.b.nsPerCall, (v) => (v == null ? "—" : (v / 1e6).toFixed(2)))} |`))
  }
  const empty = Object.entries(out.waits).filter(([, r]) => !r.length).map(([t]) => t.toLowerCase())
  if (empty.length) md.push("", `No data in either side: ${empty.join("; ")}.`)
  for (const [type, { live, rows }] of Object.entries(out.memory))
    md.push("", live ? "## Live memory (SDK), share per function" : `## Memory allocated (SDK, ${type})`, "",
      live ? "| function | share of live memory (A → B) |" : "| function | MiB allocated (A → B) | share (A → B) |", live ? "|---|---|" : "|---|---|---|",
      ...rows.map((r) => live ? `| ${r.fn} | ${arrow(r.shareA, r.shareB, pct)} |` : `| ${r.fn} | ${arrow(r.a, r.b, (v) => (v / 2 ** 20).toFixed(1))} | ${arrow(r.shareA, r.shareB, pct)} |`))
  if (failOver != null) md.push("", `## Gate: more than ${failOver}% worse`, "", out.regressions.length ? out.regressions.map((r) => `- ${r}`).join("\n") : "Nothing rose by more than that.")
  if (!FNS && !MATCH) md.push("", "Rows are the functions with the most time, runtime and kernel frames included. Show only your own code with --match (e.g. --match '^main\\.') or name functions with --fn.")
  const text = md.join("\n") + "\n"
  console.log(text)
  const dir = resolve(arg("out", "results")), base = join(dir, `compare-${CONTAINER.replace(/[^\w.-]+/g, "_")}-${new Date().toISOString().replace(/[:.]/g, "-")}`)
  mkdirSync(dir, { recursive: true })
  writeFileSync(base + ".md", text)
  writeFileSync(base + ".json", JSON.stringify(out, null, 2))
  console.log(`saved ${base}.md and .json`)
  process.exit(out.regressions.length ? 1 : 0)
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) main().catch((e) => { console.error(e.message); process.exit(2) })
