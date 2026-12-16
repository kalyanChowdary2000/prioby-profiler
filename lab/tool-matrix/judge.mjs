// Judge: for each test app, run load from inside the lab network, then ask Pyroscope, Parca and Coroot
// which function caused each planted problem, and score every cell against the app's own /stats.
// usage: node judge.mjs [--targets java,go,...] [--seconds 45]
// needs: tool-matrix base + apps running, parca-lab (agent with --off-cpu-threshold), lab/coroot, lab/node_modules (npm ci in lab/).
import { execFile } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"

const here = dirname(fileURLToPath(import.meta.url))
const run = promisify(execFile)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d }
const SECONDS = Number(arg("seconds", 45))

// --- what to test ---
const BASE = [["GET", "/cpu", 15, "cpu", "scoreOrders"], ["POST", "/memory", 15, "memory", "renderCatalogRows"], ["POST", "/disk", 15, "disk", "saveReceiptSync"],
  ["GET", "/db", 25, "db", "listProducts"], ["GET", "/net", 25, "net", "getShippingQuote"]]
const SYNC = [["GET", "/db-sync", 25, "db-sync", "listProductsSync"], ["GET", "/net-sync", 25, "net-sync", "getShippingQuoteSync"]]
const ASYNC = [["GET", "/db-async", 25, "db-async", "listProductsAsync"], ["GET", "/net-async", 25, "net-async", "getShippingQuoteAsync"]]
// case: the spelling of function names in that language, needed for Parca's substring stack filter
const TARGETS = {
  java: { container: "tm-java", lang: "java", endpoints: BASE, case: "camel" },
  "java-wall": { container: "tm-java-wall", lang: "java", endpoints: BASE, case: "camel" },
  dotnet: { container: "tm-dotnet", lang: "dotnet", endpoints: [...BASE, ...SYNC], case: "pascal" },
  go: { container: "tm-go", lang: "go", endpoints: BASE, case: "camel", parcaScrape: "tm-go" },
  python: { container: "tm-python", lang: "python", endpoints: [...BASE, ...ASYNC], case: "snake" },
  // pyroscope-io in wall mode (oncpu=false) still labels its profile process_cpu; it holds wall time.
  "python-wall": { container: "tm-python-wall", lang: "python", endpoints: [...BASE, ...ASYNC], case: "snake", pyroCpuIsWall: true },
  node: { container: "tm-node", lang: "node", endpoints: BASE, case: "camel" },
  "node-noflags": { container: "tm-node-noflags", lang: "node", endpoints: BASE, case: "camel" },
  rust: { container: "tm-rust", lang: "rust", endpoints: [...BASE, ...ASYNC], case: "snake", parcaScrape: "tm-rust" },
  ruby: { container: "tm-ruby", lang: "ruby", endpoints: BASE, case: "snake" },
  bun: { container: "tm-bun", lang: "bun", endpoints: BASE, case: "camel" },
  // Same apps with Pyroscope switched off: Pyroscope's Java agent makes Coroot skip its own Java profiler, for example.
  "java-plain": { container: "tm-java-plain", lang: "java", endpoints: BASE, case: "camel" },
  "dotnet-plain": { container: "tm-dotnet-plain", lang: "dotnet", endpoints: [...BASE, ...SYNC], case: "pascal" },
  "dotnet-perfmap": { container: "tm-dotnet-perfmap", lang: "dotnet", endpoints: [...BASE, ...SYNC], case: "pascal" }, // + DOTNET_PerfMapEnabled=1
  "java-fp": { container: "tm-java-fp", lang: "java", endpoints: BASE, case: "camel" }, // no Pyroscope, -XX:+PreserveFramePointer
  "python-perf": { container: "tm-python-perf", lang: "python", endpoints: [...BASE, ...ASYNC], case: "snake" }, // no Pyroscope, PYTHONPERFSUPPORT=1
  "go-plain": { container: "tm-go-plain", lang: "go", endpoints: BASE, case: "camel" },
  "python-plain": { container: "tm-python-plain", lang: "python", endpoints: [...BASE, ...ASYNC], case: "snake" },
  "ruby-plain": { container: "tm-ruby-plain", lang: "ruby", endpoints: BASE, case: "snake" },
}
const SELECTED = arg("targets", Object.keys(TARGETS).join(",")).split(",")
for (const t of SELECTED) if (!TARGETS[t]) throw new Error(`unknown target ${t}`)

const norm = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, "")
const spell = (name, style) => style === "snake" ? name.replace(/[A-Z]/g, (c) => "_" + c.toLowerCase()) : style === "pascal" ? name[0].toUpperCase() + name.slice(1) : name
// A frame names a function if one of its identifier tokens is that function's name in any spelling.
// bpftrace prints Rust v0 names undecoded (_R...12score_orders...): try every length-prefixed identifier in them.
const rustIds = (tok) => [...tok.matchAll(/(?<!\d)(\d+)_?/g)].map((m) => tok.substr(m.index + m[0].length, +m[1]))
const matches = (frame, target) => frame.split(/[^A-Za-z0-9_]+/).some((t) => t && (norm(t) === target || (t.startsWith("_R") && rustIds(t).some((x) => norm(x) === target))))
console.assert(matches("./src/server.ts:scoreOrders:14", "scoreorders") && matches("tm_rust::score_orders::h12ab", "scoreorders")
  && matches("TmDotnet!Program.ScoreOrders(...)", "scoreorders") && !matches("Main.listProductsSync", "listproducts")
  && spell("listProductsAsync", "snake") === "list_products_async" && spell("scoreOrders", "pascal") === "ScoreOrders", "name self-check")

// --- tools ---
const PYRO = "http://localhost:4040", CH = "http://127.0.0.1:18123/"
const pyro = async (method, body) => {
  const r = await fetch(`${PYRO}/querier.v1.QuerierService/${method}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
  if (!r.ok) throw new Error(`pyroscope ${method} ${r.status}: ${await r.text()}`)
  return r.json()
}
const ch = async (sql) => {
  const r = await fetch(CH, { method: "POST", body: `${sql} FORMAT JSON` })
  if (!r.ok) throw new Error(`ClickHouse: ${await r.text()}`)
  return (await r.json()).data
}
const chTime = (ms) => `fromUnixTimestamp64Milli(toInt64(${Math.round(ms)}))`

const UI = join(here, "..") // lab/: package.json (gRPC client) and proto/
const require = createRequire(join(UI, "package.json"))
const grpc = require("@grpc/grpc-js"), protoLoader = require("@grpc/proto-loader")
const def = protoLoader.loadSync("parca/query/v1alpha1/query.proto", { includeDirs: [join(UI, "proto")], longs: String, enums: String, defaults: true, oneofs: true })
const parca = new (grpc.loadPackageDefinition(def).parca.query.v1alpha1.QueryService)("localhost:7070", grpc.credentials.createInsecure(), { "grpc.max_receive_message_length": 2e8 })
const ts = (ms) => ({ seconds: String(Math.floor(ms / 1000)), nanos: (ms % 1000) * 1e6 })
const parcaCall = (method, req) => new Promise((resolve, reject) => parca[method](req, { deadline: Date.now() + 30000 }, (e, r) => (e ? reject(e) : resolve(r))))
// Total value of the stacks that pass through a frame containing `contains` (0 if none).
async function parcaTotal(query, [from, to], contains) {
  const filter = contains ? [{ stackFilter: { criteria: { functionName: { contains } } } }] : []
  try {
    const r = await parcaCall("Query", { mode: "MODE_MERGE", merge: { query, start: ts(from), end: ts(to) }, reportType: "REPORT_TYPE_TOP", filter })
    return Number(r.total ?? 0)
  } catch (e) { if (/no profiles|not found|empty/i.test(e.details ?? "")) return 0; throw e }
}

// Pyroscope flame graph → per target, the value of stacks through that function (counted once per stack).
function pyroTree(fg, targets) {
  const out = Object.fromEntries(targets.map((t) => [t, 0])), levels = []
  for (const [d, level] of (fg?.levels ?? []).entries()) {
    const v = level.values.map(Number), bars = []
    let x = 0
    for (let i = 0; i < v.length; i += 4) {
      const start = x + v[i], bar = { start, end: start + v[i + 1], total: v[i + 1], name: fg.names[v[i + 3]], parent: d ? levels[d - 1].find((p) => p.start <= start && start < p.end) ?? null : null }
      x = bar.end
      bars.push(bar)
      for (const t of targets) {
        if (!matches(bar.name, t)) continue
        let a = bar.parent, nested = false
        while (a) { if (matches(a.name, t)) { nested = true; break } a = a.parent }
        if (!nested) out[t] += bar.total
      }
    }
    levels.push(bars)
  }
  return { total: Number(fg?.total ?? 0), byTarget: out, top: topFrames(levels) }
}
// The app frames that carry the most value at the deepest level they appear (for "what did it name instead?").
function topFrames(levels) {
  const self = new Map()
  for (const bars of levels) for (const b of bars) self.set(b.name, (self.get(b.name) ?? 0) + b.total)
  return [...self].filter(([n]) => n !== "total").sort((a, b) => b[1] - a[1]).slice(0, 3).map(([n]) => n.slice(0, 80))
}
console.assert(pyroTree({ total: "10", names: ["total", "main.handler", "main.scoreOrders"], levels: [{ values: ["0", "10", "0", "0"] }, { values: ["0", "10", "2", "1"] }, { values: ["0", "8", "8", "2"] }] }, ["scoreorders"]).byTarget.scoreorders === 8, "tree self-check")

// Profile type → which problem kinds it can show.
function kindOf(type) {
  if (/memory|alloc|inuse|heap/i.test(type)) return "memory"
  if (/^wall:wall|wallclock|offcpu|off_cpu|block:delay|mutex:delay|lock|contention|disk|io/i.test(type)) return "wait"
  if (/cpu/i.test(type)) return "cpu"
  return "other"
}

// The Parca agent stops naming interpreted code (Java, Python) in containers started after it, so restart it first.
if (!process.argv.includes("--no-agent-restart")) {
  await run("docker", ["restart", "parca-lab-parca-agent-1"])
  console.log("restarted the Parca agent; waiting 30 s for it to load")
  await sleep(30000)
}

// --- raw eBPF (--raw): our own bpftrace probes (rawebpf/probes.bt), attached only while the load runs ---
const RAW = process.argv.includes("--raw")
const rawOut = (name) => join(here, "rawebpf", `out-${name}.json`)
async function rawStart(name, container) {
  const pid = (await run("docker", ["inspect", "-f", "{{.State.Pid}}", container])).stdout.trim()
  await run("docker", ["rm", "-f", `raw-${name}`]).catch(() => {})
  try { unlinkSync(rawOut(name)) } catch {}
  await run("docker", ["run", "-d", "--name", `raw-${name}`, "--privileged", "--pid=host", "-v", "/sys/kernel/debug:/sys/kernel/debug:ro",
    "-v", `${join(here, "rawebpf")}:/bt`, "tm-rawebpf", "-f", "json", "-o", `/bt/out-${name}.json`, "/bt/probes.bt", pid])
  for (let i = 0; i < 60; i++) { if (existsSync(rawOut(name)) && readFileSync(rawOut(name), "utf8").includes("attached_probes")) return; await sleep(500) }
  throw new Error(`raw eBPF probes did not attach for ${name}`)
}
// Stack keys are "frame\\nframe…" (a literal backslash-n from bpftrace); two-part keys (off-CPU: user,kernel; calls: port,user) are joined by ",".
const stackHas = (stack, t) => stack.split("\\n").some((f) => matches(f, t))
function waitReason(k) {
  if (/fsync|ext4|jbd2|io_schedule|folio_wait|blk_|filemap/.test(k)) return "disk"
  if (/tcp|sock|inet|ep_poll|epoll|do_sys_poll|do_select|unix_stream/.test(k)) return "network"
  if (/futex/.test(k)) return "lock or thread wait"
  if (/nanosleep/.test(k)) return "sleep"
  return "other (for example, preempted)"
}
async function rawStop(name, t, targets) {
  // Java publishes JIT function names only on request (JDK 17+); the JRE image has no jcmd, so use a JDK image.
  if (t.lang === "java") await run("docker", ["run", "--rm", `--pid=container:${t.container}`, "maven:3.9-eclipse-temurin-21", "jcmd", "1", "Compiler.perfmap"]).catch(() => {})
  await run("docker", ["kill", "-s", "INT", `raw-${name}`])
  await run("docker", ["wait", `raw-${name}`], { timeout: 300000 })
  await run("docker", ["rm", "-f", `raw-${name}`]).catch(() => {})
  const maps = {}
  for (const line of readFileSync(rawOut(name), "utf8").split("\n")) {
    if (!line.startsWith('{"type": "map"')) continue
    Object.assign(maps, JSON.parse(line).data)
  }
  unlinkSync(rawOut(name)) // tens of MB; the summary below is kept
  const sum = (m, pick = (k) => k) => {
    const out = { total: 0, by: Object.fromEntries(targets.map((x) => [x, 0])) }
    for (const [k, v] of Object.entries(maps[m] ?? {})) { out.total += v; for (const x of targets) if (stackHas(pick(k), x)) out.by[x] += v }
    return out
  }
  const off = sum("@off", (k) => k.split("\\n,")[0])
  off.reasons = Object.fromEntries(targets.map((x) => [x, {}]))
  for (const [k, v] of Object.entries(maps["@off"] ?? {})) {
    const [u, kern = ""] = k.split("\\n,")
    for (const x of targets) if (stackHas(u, x)) off.reasons[x][waitReason(kern)] = (off.reasons[x][waitReason(kern)] ?? 0) + v
  }
  const call = {}
  for (const [k, v] of Object.entries(maps["@call"] ?? {})) {
    const port = k.slice(0, k.indexOf(",")), stack = k.slice(k.indexOf(",") + 1)
    call[port] ??= { total: 0, by: Object.fromEntries(targets.map((x) => [x, 0])) }
    call[port].total += v
    for (const x of targets) if (stackHas(stack, x)) call[port].by[x] += v
  }
  const short = (fr) => fr.replace(/^\\t/, "").trim().replace(/^[0-9a-f]+ /, "").replace(/\+\d+ \(.*$/, "").replace(/ \(.*$/, "").slice(0, 90)
  const top = (m, n = 6) => Object.entries(maps[m] ?? {}).sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, v]) => ({ v, frames: k.split("\\n").slice(0, 6).map(short).filter(Boolean) }))
  return { top: { cpu: top("@cpu"), faults: top("@faults"), disk: top("@disk", 3) }, cpu: sum("@cpu"), faults: sum("@faults"), off, disk: sum("@disk"), call, calls: maps["@calls"] ?? {}, diskCalls: maps["@diskcalls"] ?? 0 }
}

// --- 1. load ---
const runs = []
for (const name of SELECTED) {
  const t = TARGETS[name]
  const endpoints = t.endpoints.map(([m, p, w]) => [m, p, w])
  process.stdout.write(`${name}: ${SECONDS} s of load${RAW ? " (raw eBPF probes on)" : ""}… `)
  if (RAW) await rawStart(name, t.container)
  const { stdout } = await run("docker", ["run", "--rm", "--network", "toolmatrix", "-v", `${here}:/lg:ro`, "node:24-slim",
    "node", "/lg/loadgen.mjs", `http://${t.container}:8080`, String(SECONDS), "8", JSON.stringify(endpoints)], { maxBuffer: 1 << 24 })
  const r = JSON.parse(stdout.trim().split("\n").at(-1))
  const calls = Object.values(r.counts).reduce((a, b) => a + b, 0), errs = Object.values(r.errors).reduce((a, b) => a + b, 0)
  console.log(`${calls} calls, ${errs} errors`)
  const targetsNorm = t.endpoints.map(([, , , , fn]) => norm(fn))
  const rawData = RAW ? await rawStop(name, t, targetsNorm) : null
  runs.push({ name, ...t, ...r, rawData })
  await sleep(2000)
}
console.log("waiting 80 s: Coroot uploads profiles once a minute, Pyroscope and Parca every ~10 s…")
await sleep(80000)

// --- 2. score ---
const results = []
for (const r of runs) {
  const win = [r.startedAt - 1000, r.endedAt + 12000]
  const problems = r.endpoints.map(([, path, , kind, fn]) => ({ path, kind, fn, target: norm(fn) }))
  const truth = Object.fromEntries(problems.map((p) => {
    const key = Object.keys(r.stats).find((k) => norm(k) === p.target)
    return [p.kind, key ? r.stats[key] : null]
  }))
  const targets = problems.map((p) => p.target)

  // Pyroscope
  const pyroTypes = (await pyro("LabelValues", { name: "__profile_type__", matchers: [`{service_name="${r.container}"}`], start: String(win[0]), end: String(win[1]) })).names ?? []
  const pyroProfiles = []
  for (const type of pyroTypes) {
    const res = await pyro("SelectMergeStacktraces", { profileTypeID: type, labelSelector: `{service_name="${r.container}"}`, start: String(win[0]), end: String(win[1]), maxNodes: 65536 })
    const kind = r.pyroCpuIsWall && kindOf(type) === "cpu" ? "wait" : kindOf(type)
    pyroProfiles.push({ type, kind, ...pyroTree(res.flamegraph, targets) })
  }

  // Parca: agent on-CPU and off-CPU per container, plus memory scraped from the app itself (Go, Rust)
  const parcaProfiles = []
  const others = (fn) => problems.map((p) => spell(p.fn, r.case)).filter((n) => n !== spell(fn, r.case) && n.includes(spell(fn, r.case)))
  const parcaQueries = [["parca_agent:samples:count:cpu:nanoseconds:delta", "cpu", `container="${r.container}"`], ["parca_agent:wallclock:nanoseconds:samples:count:delta", "wait", `container="${r.container}"`]]
  if (r.parcaScrape) {
    const types = (await parcaCall("ProfileTypes", {})).types.map((x) => `${x.name}:${x.sampleType}:${x.sampleUnit}:${x.periodType}:${x.periodUnit}${x.delta ? ":delta" : ""}`)
    for (const type of types.filter((x) => /^memory:/.test(x))) parcaQueries.push([type, "memory", `job="${r.parcaScrape}"`])
  }
  for (const [type, kind, sel] of parcaQueries) {
    const query = `${type}{${sel}}`, total = await parcaTotal(query, win)
    if (!total) continue
    const byTarget = {}
    for (const p of problems) {
      const own = await parcaTotal(query, win, spell(p.fn, r.case))
      let minus = 0
      for (const o of others(p.fn)) minus += await parcaTotal(query, win, o) // "listProducts" also matches "listProductsSync"
      byTarget[p.target] = Math.max(0, own - minus)
    }
    parcaProfiles.push({ type: query, kind, total, byTarget })
  }

  // Coroot: profiles in ClickHouse (stacks innermost-first) and eBPF traces of outgoing calls
  const svc = `/docker/${r.container}`
  const corootTypes = (await ch(`SELECT DISTINCT Type FROM profiling_samples WHERE ServiceName='${svc}' AND End > ${chTime(win[0])} AND Start < ${chTime(win[1])}`)).map((x) => x.Type)
  const corootProfiles = []
  for (const type of corootTypes) {
    const rows = await ch(`SELECT st.Stack AS stack, s.v AS v FROM
      (SELECT StackHash, sum(Value) v FROM profiling_samples WHERE ServiceName='${svc}' AND Type='${type}' AND End > ${chTime(win[0])} AND Start < ${chTime(win[1])} GROUP BY StackHash) s
      JOIN (SELECT Hash, any(Stack) Stack FROM profiling_stacks WHERE ServiceName='${svc}' GROUP BY Hash) st ON st.Hash = s.StackHash`)
    const byTarget = Object.fromEntries(targets.map((t) => [t, 0]))
    let total = 0
    for (const { stack, v } of rows) {
      total += Number(v)
      // whole frame: .NET perf-map names have spaces ("float64 [TmDotnet] Shop::ScoreOrders()[OptimizedTier1] :0")
      for (const t of targets) if (stack.some((f) => matches(f, t))) byTarget[t] += Number(v)
    }
    const top = rows.sort((x, y) => Number(y.v) - Number(x.v)).slice(0, 3).map((x) => x.stack.slice(0, 3).map((f) => f.replace(/ :\d+$/, "").slice(0, 70)).join(" <- ").slice(0, 200))
    corootProfiles.push({ type, kind: kindOf(type), total, byTarget, top })
  }
  const spans = await ch(`SELECT SpanName AS name, SpanKind AS kind, count() AS n, avg(Duration) / 1e6 AS avgMs, any(SpanAttributes) AS attrs FROM otel_traces
    WHERE ServiceName='${svc}' AND Timestamp BETWEEN ${chTime(win[0])} AND ${chTime(win[1])} GROUP BY SpanName, SpanKind ORDER BY n DESC LIMIT 20`)

  // cells
  const cells = {}
  const judgeRaw = (d, p, tm) => {
    const share = (m) => (m.total ? m.by[p.target] / m.total : 0)
    if (p.kind === "cpu") { const s = share(d.cpu); return { verdict: s >= 0.1 ? "y" : s > 0.005 ? "p" : "n", evidence: `${Math.round(100 * s)}% of the app's CPU (raw: processor samples)`, share: s } }
    if (p.kind === "memory") { const s = share(d.faults); return { verdict: s >= 0.3 ? "y" : s > 0.02 ? "p" : "n", evidence: `${Math.round(100 * s)}% of memory:page faults (raw)`, share: s } }
    if (!tm?.totalMs) return { verdict: "n", evidence: "no answer key (/stats)" }
    const port = p.kind.startsWith("db") ? "5432" : p.kind.startsWith("net") ? "8080" : null
    const cands = [["off-CPU wait", d.off.by[p.target]]]
    if (p.kind === "disk") cands.push(["fsync timing", d.disk.by[p.target]])
    if (port && d.call[port]) cands.push(["send-to-reply timing", d.call[port].by[p.target]])
    const [src, ns] = cands.sort((a, b) => b[1] - a[1])[0]
    const ratio = ns / 1e6 / tm.totalMs
    const res = { verdict: ratio >= 0.1 ? "y" : ratio >= 0.01 ? "p" : "n", evidence: `${Math.round(100 * ratio)}% of the true ${Math.round(tm.totalMs)} ms (raw: ${src})`, ratio, reasons: d.off.reasons[p.target] }
    if (res.verdict === "n" && port && d.calls[port]) Object.assign(res, { verdict: "p", evidence: `per service only: ${d.calls[port]} calls to port ${port} timed, ${Math.round(d.call[port].total / 1e6)} ms in all (no function)` })
    return res
  }
  for (const p of problems) {
    const tm = truth[p.kind]
    const judge = (profiles, tool) => {
      const want = p.kind === "cpu" ? "cpu" : p.kind === "memory" ? "memory" : "wait"
      const cands = profiles.filter((x) => x.kind === want)
      if (!cands.length) return { verdict: "n", evidence: `no ${want} profile` }
      if (want === "memory") {
        const best = cands.map((x) => ({ type: x.type, share: x.total ? x.byTarget[p.target] / x.total : 0, top: x.top })).sort((a, b) => b.share - a.share)[0]
        return { verdict: best.share >= 0.3 ? "y" : best.share > 0.02 ? "p" : "n", evidence: `${Math.round(100 * best.share)}% of ${best.type}${best.share < 0.3 && best.top ? `; top: ${best.top.join(" | ")}` : ""}`, share: best.share }
      }
      if (want === "cpu") {
        // Tools sample CPU at different rates, so judge the function's share of that tool's own CPU profile.
        // scoreOrders is built to be the app's main CPU user (25-35% of all CPU in Pyroscope's view).
        const best = cands.map((x) => ({ type: x.type, share: x.total ? x.byTarget[p.target] / x.total : 0, top: x.top })).sort((a, b) => b.share - a.share)[0]
        return { verdict: best.share >= 0.1 ? "y" : best.share > 0.005 ? "p" : "n", evidence: `${Math.round(100 * best.share)}% of the app's CPU (${best.type})`, share: best.share }
      }
      if (!tm?.totalMs) return { verdict: "n", evidence: "no answer key (/stats)" }
      // Waiting: wall / off-CPU nanoseconds attributed to the function, against the true time spent in it.
      // Off-CPU recording is sampled (Parca keeps ~20-30% of events), so 10% of the true time counts as named.
      const best = cands.map((x) => ({ type: x.type, ratio: x.byTarget[p.target] / 1e6 / tm.totalMs })).sort((a, b) => b.ratio - a.ratio)[0]
      return { verdict: best.ratio >= 0.1 ? "y" : best.ratio >= 0.01 ? "p" : "n", evidence: `${Math.round(100 * best.ratio)}% of the true ${Math.round(tm.totalMs)} ms (${best.type})`, ratio: best.ratio }
    }
    const coroot = judge(corootProfiles, "coroot")
    if (["db", "net", "db-sync", "net-sync", "db-async", "net-async"].includes(p.kind) && coroot.verdict === "n") {
      const want = p.kind.startsWith("db") ? (s) => /postgres|query|select/i.test(s.name + JSON.stringify(s.attrs)) : (s) => /tm-shipping|quote|GET/i.test(s.name + JSON.stringify(s.attrs)) && !/postgres/i.test(s.name)
      const s = spans.find(want)
      if (s) Object.assign(coroot, { verdict: "p", evidence: `per service only: ${s.n} "${s.name}" calls traced, avg ${Number(s.avgMs).toFixed(1)} ms (no function)` })
    }
    cells[p.kind] = { fn: p.fn, truth: tm, pyroscope: judge(pyroProfiles, "pyroscope"), parca: judge(parcaProfiles, "parca"), coroot }
    if (r.rawData) cells[p.kind].raw = judgeRaw(r.rawData, p, tm)
  }
  for (const [tool, list] of [["Pyroscope", pyroProfiles], ["Parca", parcaProfiles], ["Coroot", corootProfiles]])
    if (!list.length) console.warn(`WARNING ${r.name}: ${tool} returned no data at all for ${r.container}`)
  results.push({ name: r.name, container: r.container, lang: r.lang, window: win, counts: r.counts, errors: r.errors, stats: r.stats,
    types: { pyroscope: pyroTypes, parca: parcaProfiles.map((x) => x.type), coroot: corootTypes }, spans, cells,
    raw: { pyroscope: pyroProfiles, parca: parcaProfiles, coroot: corootProfiles }, rawebpf: r.rawData })
}

// --- 3. print + save ---
const M = { y: "✓", p: "!", n: "✕" }
for (const res of results) {
  console.log(`\n${res.name}  (types: pyroscope ${res.types.pyroscope.length}, parca ${res.types.parca.length}, coroot ${res.types.coroot.join(",") || "none"})`)
  console.table(Object.fromEntries(Object.entries(res.cells).map(([k, c]) => [`${k} (${c.fn})`, {
    Pyroscope: `${M[c.pyroscope.verdict]} ${c.pyroscope.evidence}`.slice(0, 70),
    Parca: `${M[c.parca.verdict]} ${c.parca.evidence}`.slice(0, 70),
    Coroot: `${M[c.coroot.verdict]} ${c.coroot.evidence}`.slice(0, 70),
    ...(c.raw ? { "Raw eBPF": `${M[c.raw.verdict]} ${c.raw.evidence}`.slice(0, 70) } : {}),
  }])))
}
mkdirSync(join(here, "results"), { recursive: true })
const out = join(here, "results", `judge-${new Date().toISOString().replace(/[:.]/g, "-")}.json`)
writeFileSync(out, JSON.stringify({ seconds: SECONDS, results }, null, 2))
console.log(`\nsaved ${out}`)
process.exit(0)
