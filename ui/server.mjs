#!/usr/bin/env node
// Prioby UI: the page to read Prioby's data. Parca is its store: it reads Parca's HTTP query API (with the
// code of tools/compare/compare.mjs, so the numbers are the same) and the collectors' /status, and draws the
// tables, charts and flame graphs itself. Parca stays unmodified. Needs only Node 20.3 or newer (AbortSignal.any): no packages.
//
// Settings (environment variables):
//   PARCA          Parca server this UI reads                      default http://localhost:7070
//   PRIOBY_STATUS  collectors' -metrics addresses, host:port, comma-separated; a name with several addresses
//                  (a Kubernetes headless Service) means every one of them        default none
//   PRIOBY_TOKEN   bearer token for Parca                          default none
//   PORT           port of this page                               default 7171
//   UI_USER, UI_PASSWORD  a login for the page (HTTP basic auth: the browser asks)  default none
//   UI_USERS       more logins: user:password pairs, comma-separated (one per person, so one can be removed)  default none
//   UI_TOKEN       a token for scripts and Prometheus (Authorization: Bearer <token>)  default none
//   OFF_CPU        beside a stock Parca agent: its --off-cpu-threshold, to scale its off-CPU samples back to real time  default 0.1
// Without UI_USER, UI_USERS or UI_TOKEN the page has no login, like Parca's: keep it on a private network. Every login
// sees every app (no scope per app or namespace); SSO needs a proxy in front (oauth2-proxy).
// Logs: one line per request answered with an error or slower than 5 s.
import { createServer } from "node:http"
import { createHash, timingSafeEqual } from "node:crypto"
import { readFileSync } from "node:fs"
import v8 from "node:v8"
import { lookup } from "node:dns/promises"
import { gzipSync } from "node:zlib"
import { AsyncLocalStorage } from "node:async_hooks"
import { parcaClient, collect, compare, compareApp, fnTotals, parseProfile, flameTree, neighbours, stepOf, CPU, JS_CPU, CALLS, SLOW, WAITS, IDLE, MARKER, OWN_FILES, SRC, OWN, NATIVE, appName, matcher, typeQuery, esc, isMain } from "../tools/compare/compare.mjs"

// A pattern that backtracks a lot on one name goes on in V8's linear-time engine, which finds the same matches: `.*.*x`
// held the only thread for 40 s over 2,000 names, now for 0.7 s. The rest of the bounds: regex() below.
for (const f of ["--enable-experimental-regexp-engine-on-excessive-backtracks", "--regexp-backtracks-before-fallback=1000"]) v8.setFlagsFromString(f)

const url = (s) => (/^https?:\/\//.test(s) ? s : `http://${s}`).replace(/\/$/, "")
const PARCA = url(process.env.PARCA || "http://localhost:7070")
const STATUS = (process.env.PRIOBY_STATUS || "").split(",").map((s) => s.trim()).filter(Boolean)
const PORT = Number(process.env.PORT || 7171)
const OFF_CPU = Number(process.env.OFF_CPU || 0.1)
// the request being answered: { signal, memo }. signal: its Parca queries stop when the browser goes away or after
// DEADLINE; memo: each merge it asks for, so one asked twice in a request (collect() and hotOf() both merge every wait)
// costs Parca one query
const request = new AsyncLocalStorage()
const DEADLINE = 60e3
// at most 8 queries at a time: Parca serves the page with the same CPU that takes in the data
const p = parcaClient(PARCA, undefined, { max: 8, signal: () => request.getStore()?.signal, later: () => request.getStore()?.later })
const merge = p.pprof
p.pprof = (query, r, by = []) => {
  const memo = request.getStore()?.memo, k = [query, ...r, ...by].join("\u0000")
  const merged = async () => {
    const b = await merge(query, r, by)
    if (b?.[0] === 0x1f && b.readUInt32LE(b.length - 4) > BIG) throw new Bad("This profile is too large for the memory of this page. Pick a shorter time range, filter it to one app, or give the page more memory.", 413) // gzip ends with the size
    return b
  }
  if (!memo) return merged()
  if (!memo.has(k)) memo.set(k, merged())
  return memo.get(k)
}
// the page's files, read once: a fixed list, so no path from a request reaches the file system
const FILES = Object.fromEntries([["index.html", "text/html; charset=utf-8"], ["app.js", "text/javascript"], ["views.js", "text/javascript"]]
  .map(([f, type]) => [f, { type, body: readFileSync(new URL(f, import.meta.url)) }]))
// Only these scripts run and nothing is loaded from elsewhere, whatever text Parca holds; no other site may frame the page.
const CSP = `default-src 'none'; script-src 'self' 'sha256-${createHash("sha256").update(/<script>([^]*?)<\/script>/.exec(FILES["index.html"].body)[1]).digest("base64")}'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`

// the Authorization headers that let a request in; none: the page is open. Read per request, so tests can switch it.
const users = (e = process.env) => (e.UI_USERS ?? "").split(",").map((s) => s.trim()).filter(Boolean)
const logins = (e = process.env) => [
  e.UI_USER && e.UI_PASSWORD && `${e.UI_USER}:${e.UI_PASSWORD}`, ...users(e),
].filter(Boolean).map((up) => `Basic ${Buffer.from(up).toString("base64")}`).concat(e.UI_TOKEN ? [`Bearer ${e.UI_TOKEN}`] : [])
// constant time: both sides hashed to the same length first
const same = (a, b) => timingSafeEqual(createHash("sha256").update(a).digest(), createHash("sha256").update(b).digest())
// a response that is not JSON: a download, or Prometheus text
class Raw { constructor(type, body, headers = {}) { Object.assign(this, { type, body, headers }) } }
// The largest profile read, in bytes once unpacked; past the heap's limit the process ends. In a container of 512 MiB (a heap of 259)
// four requests at once were fine with profiles of 7.4 MB, and an app page with three of 13 MB ended it. Above a
// --max-old-space-size, the limit V8 gives has up to 192 MiB for short-lived objects only.
const OLD = /max[-_]old[-_]space[-_]size=(\d+)/.exec([process.env.NODE_OPTIONS, ...process.execArgv].join(" "))?.[1] * 2 ** 20
const BIG = (OLD || v8.getHeapStatistics().heap_size_limit) / 50
class Bad extends Error { constructor(m, code = 400) { super(m); this.code = code } }
// the time range: from/to (epoch ms, a range picked on a chart), else the last `since`; at most 7 days, the page's
// longest, so one request cannot ask Parca for months
const MAX_RANGE = 7 * 864e5
const range = (q) => {
  let r
  if (q.get("from") || q.get("to")) {
    r = [Number(q.get("from")), Number(q.get("to"))]
    if (!(r[0] > 0 && r[0] < r[1])) throw new Bad("from, to: want epoch milliseconds, from before to")
  } else {
    const m = /^(\d+)([mhd])$/.exec(q.get("since") || "1h")
    if (!m) throw new Bad("since: want e.g. 15m, 6h, 2d")
    const now = Date.now()
    r = [now - Number(m[1]) * { m: 6e4, h: 36e5, d: 864e5 }[m[2]], now]
  }
  if (r[1] - r[0] > MAX_RANGE) throw new Bad("time range: at most 7 days")
  return r
}
// the unit of a type's values: Parca stores a sample count with a period in nanoseconds (the agent's CPU
// samples) as count × period, so its values are nanoseconds (one CPU sample reads 1e9/19 at the agent's 19 Hz)
const unitOf = (t) => t.sampleUnit === "count" && t.sampleType === "samples" && t.periodUnit === "nanoseconds" ? "nanoseconds" : t.sampleUnit
// profile types (kept by the Parca client: a minute, never a failed or partial answer); fresh: ask Parca again
const types = async (fresh = false) => (await p.types(fresh)).map((t) => ({ id: typeQuery(t), unit: unitOf(t), ...t }))
// a Parca query from the page: one known profile type and a label selector
async function expr(q, name = "query", optional = false) {
  const s = q.get(name)
  if (!s && optional) return null
  const m = /^([A-Za-z0-9_:]+)\{([^\n]*)\}$/.exec(s ?? "")
  if (!m || s.length > 2e5) throw new Bad(`${name}: want <profile type>{<labels>}`) // 65 characters a container of the app
  const t = (await types()).find((x) => x.id === m[1]) ?? (await types(true)).find((x) => x.id === m[1]) // a type new since the last look
  if (!t) throw new Bad(`${name}: unknown profile type ${m[1]}`)
  return { query: s, type: t }
}
// run tasks with at most n at a time
async function pool(tasks, n = 6) {
  const out = new Array(tasks.length)
  let i = 0
  await Promise.all(Array.from({ length: Math.min(n, tasks.length) }, async () => { while (i < tasks.length) { const k = i++; out[k] = await tasks[k]() } }))
  return out
}
// n slices of the range, snapped to the collector's 10 s windows: each a whole number of windows (at least one), the
// last ending on the last whole window, so no slice is still filling and none splits a window. Each slice's end is
// 1 ms short, so a window stamped on a boundary falls in one slice only.
const WIN = 10e3
// the small charts of /api/apps: n slices, each of the same whole number of query steps (with 22.5 s of 10 s windows a
// steady load looks like a saw), at most 40, and of 30 s or more: the page leaves the last one out, it is still filling
export function sparkSlices([from, to]) {
  const span = (to - from) / 1e3, step = Math.max(10, Math.round(span / 1440) * 10)
  return { step, n: Math.max(2, Math.floor(span / (Math.ceil(Math.max(span / 40, 30) / step) * step))) }
}
function slicesOf([from, to], n) {
  const end = Math.floor(to / WIN) * WIN, width = Math.max(WIN, Math.ceil((end - from) / n / WIN) * WIN)
  const k = Math.max(1, Math.min(n, Math.round((end - from) / width)))
  return { width, slices: Array.from({ length: k }, (_, i) => [end - (k - i) * width, end - (k - i - 1) * width - 1]) }
}
// a query with one more label matcher: prioby_net:...{container_id=~"a"} + dport="5432"
const withLabel = (query, name, value) => { const m = /^([^{]+)\{(.*)\}$/.exec(query); return `${m[1]}{${[m[2], `${name}="${value}"`].filter(Boolean).join(",")}}` }
const samplesOf = async (query, r, by) => { const b = await p.pprof(query, r, by); return b ? parseProfile(b) : [] }
// rootOf: a function's namespace, with the pattern that matches its functions and its language. Go: the package path
// (net/http, main); Java as the agent names it ("void com.shop.Cart.add(int)"): the package, the first two parts for
// com/org/io/net/dev; Rust (and C++): the crate, the first path segment (restate_worker in restate_worker::x::y or
// <restate_worker::A as core::fmt::Debug>::fmt); other dotted names: the first part; none for names without one
// (kernel, C, Python, JavaScript: orders.get("/", ...) starts with a variable, not a package).
const reEsc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
const dotted = (f) => (/^(?:com|org|io|net|dev)\.\w+/.exec(f) ?? /^\w+/.exec(f))[0]
const rootOf = (f) => {
  const java = /^[\w.$[\]]+ ([A-Za-z_][\w$]*(?:\.[\w$<>]+)+)\(/.exec(f)
  if (java) { const root = dotted(java[1]); return { root, lang: "java", pattern: `^(?:\\S+ )?${reEsc(root)}\\.` } }
  const crate = /^<?(?:&(?:mut )?)?([a-z_][a-z0-9_]*)::/.exec(f)
  if (crate) return { root: crate[1], lang: "rust", pattern: `^<?(?:&(?:mut )?)?${crate[1]}::` }
  const go = /^(?:[\w.~-]+\/)+[a-z0-9_-]+(?=\.)/.exec(f) // a .NET nested type (A.B/<C>d__1) has no lowercase last part
  const root = go ? go[0] : /^[A-Za-z_]\w*\./.test(f) && !/\.(constprop|isra|part|cold|llvm)\./.test(f) ? dotted(f) : null // not kernel, C, Python, JavaScript names (C compiler clones: x.isra.0), [markers], 0x addresses
  return root && { root, lang: go ? "go" : null, pattern: `^${reEsc(root)}[./]` }
}
// Rust's runtime and common libraries: never the app's own code
const RUST_LIBS = /^(?:std|core|alloc|tokio\w*|hyper\w*|h2|http\w*|tower\w*|tonic\w*|axum\w*|futures\w*|mio|tracing\w*|serde\w*|bytes|rustls\w*|ring|parking_lot\w*|crossbeam\w*|rayon\w*|reqwest|prost\w*|sqlx\w*|backtrace|libc|async_trait|pin_project\w*|regex\w*|hashbrown|indexmap|anyhow|log|opentelemetry\w*|rocksdb|librocksdb_sys|datafusion\w*|arrow\w*|gimli|addr2line|object|miniz_oxide|memchr|aho_corasick|once_cell|dashmap|metrics\w*|quinn\w*|socket2|want|flume|async_\w+|event_listener\w*|smallvec|chrono|uuid|rand\w*|sha2|base64|prometheus\w*|\w*jemalloc\w*|mimalloc|zstd\w*|lz4\w*|snap|crc32fast|tikv_\w+)$/
function rootsOf(totals) {
  const by = new Map()
  for (const t of totals) for (const [f, v] of Object.entries(t.fns)) {
    const r = SRC.test(t.files?.[f] ?? "") ? null : rootOf(f), share = t.total ? v / t.total : 0
    if (r && !(by.get(r.root)?.share >= share)) by.set(r.root, { ...r, share })
  }
  return [...by.values()].sort((x, y) => y.share - x.share)
}
// Which functions a page lists: match=auto picks the app's own code, by the rule the gate names a cause with (compare.mjs, OWN and
// NATIVE: by a function's file, or its Java name). A Rust or C++ program without line tables has no files: there it is the crate
// or namespace named like the app, else the crate with the most time that is no common library. With neither, every function;
// any other match is a regular expression, or own-files (the app's JavaScript, TypeScript, Python and Ruby files).
const OWN_CODE = { "own-code": OWN, "own-native": NATIVE, "own-files": OWN_FILES }
export function scopeOf(q, sides) {
  const totals = sides.flatMap((A) => [A.cpu, ...Object.values(A.waits).map((w) => w.wait)])
  const auto = q.get("match") === "auto", roots = rootsOf(totals)
  const share = (code) => { let top = 0; for (const t of totals) for (const [f, v] of Object.entries(t.fns)) if (v > top * t.total && code.test(f, t.files?.[f])) top = v / t.total; return top }
  // JavaScript, TypeScript, Python, Ruby: any at all, for most of an idle app's time is waiting for work. Else 1%: a health check may be in Go
  const least = share(OWN_FILES) > 0 ? 0 : 0.01
  const mine = ["own-code", "own-native"].map((pattern) => ({ root: "your code", pattern, share: share(OWN_CODE[pattern]) })).find((x) => x.share > 0 && x.share >= least)
  const words = q.get("container").toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 4)
  const found = mine ?? roots.find((r) => words.includes(r.root.toLowerCase())) ?? roots.find((r) => r.lang === "rust" && r.share >= 0.01 && !RUST_LIBS.test(r.root)) ?? null, own = auto ? found : null
  return { found, own, roots: [...(mine ? [mine] : []), ...roots], match: own ? regex(own.pattern) : auto ? null : regex(q.get("match")) }
}
// the frames a wait can be charged to: named, not the kernel's, and not one of the collector's placeholders
const named = (fr) => !fr.address && fr.file !== "vmlinux" && !MARKER.test(fr.fn)
// the function a stack is charged to: the deepest frame in scope (re); with none, the deepest with a source file (not
// libc's), else the deepest named one
const ownFrame = (s, re) => re ? s.frames.find((fr) => named(fr) && re.test(fr.fn, fr.file)) : s.frames.find((fr) => named(fr) && fr.file && fr.file !== "?") ?? s.frames.find(named)
// the process of a series: Node.js 24 calls its own "MainThread"
const commOf = (labels) => labels.comm === "MainThread" ? "node" : labels.comm ?? ""
// kinds that are not waits of the app's code: a request's whole time, GC pauses, and waits that include idle time
const CALL_TIME = "prioby_calls:call_time:nanoseconds:calls:count:delta" // the SDK's PRIOBY_COUNT
const NOT_WAITS = new Set([...IDLE, "Incoming requests", "GC pauses (Go)"])
// Where the app really waits: each wait charged to the deepest function of the app's own code on its stack (re), not
// to every caller above it, so a handler or a logging middleware does not outrank the query it made.
// and self: per signal (cpu, then each wait title), each function's own time: what is charged to it as the deepest
// matching frame, not to a function of the app's it calls (with no pattern, the deepest named frame)
async function hotOf(queries, re, r) {
  const by = new Map(), self = {}, own = (s) => ownFrame(s, re)
  await Promise.all([["cpu", queries.cpu, null], ...WAITS.map(([title]) => [title, queries[title], queries[title + " calls"]])].map(async ([title, q, cq]) => {
    if (!q) return
    const [w, c] = await Promise.all([samplesOf(q, r), cq ? samplesOf(cq, r) : []])
    const mine = self[title] = Object.create(null)
    for (const s of w) { const f = own(s); if (f) mine[f.fn] = (mine[f.fn] ?? 0) + s.value }
    if (title === "cpu" || !re || NOT_WAITS.has(title)) return
    for (const [list, field] of [[w, "ns"], [c, "calls"]]) for (const s of list) {
      const f = own(s)
      if (!f) continue
      const k = `${title}\u0000${f.fn}`, h = by.get(k) ?? { kind: title, fn: f.fn, ns: 0, calls: 0 }
      h[field] += s.value; by.set(k, h)
    }
  }))
  return { hot: [...by.values()].sort((a, b) => b.ns - a.ns).slice(0, 5), self }
}
// A pattern from the page (match, hide): one of OWN_CODE, or a regular expression of at most 200 characters with no
// quantifier on a group ((a+)+, ((.+))+x), back-reference, look-around or large count: the server has one thread, and
// such a pattern can hold it for minutes (the linear-time engine does not take the last three). A function-name filter
// has no need for them; `(a|b)?` is allowed. All names of a request together: MATCHING.
const MATCHING = 2e3 // ms
const regex = (s, name = "match") => {
  if (!s) return null
  if (Object.hasOwn(OWN_CODE, s)) return { source: s, test: OWN_CODE[s].test }
  if (s.length > 200 || /\)[+*{]|\\[1-9]|\(\?<?[=!]|\{[\d,]*\d\d/.test(s)) throw new Bad(`${name}: want a pattern of at most 200 characters, with no quantifier on a group ((a+)+), look-around, count above 9 or back-reference`)
  let m, spent = 0
  try { m = matcher(s) } catch (e) { throw new Bad(`${name}: ${e.message}`) }
  return { source: s, test: (fn) => {
    const t = performance.now(), hit = m.test(fn)
    if ((spent += performance.now() - t) > MATCHING) throw new Bad(`${name}: this pattern takes too long; use fewer wildcards (.*)`)
    return hit
  } }
}
const exact = (s) => { if (!s) throw new Bad("container is required"); return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") }
// What belongs to a container: by its id, or for an SDK in a Kubernetes pod that cannot see its own (cgroup v2) by the pod and
// container it sends, and the namespace when it could read that
function joiner() {
  const by = new Map(), key = (l, ns = l.namespace ?? "") => `${ns}\u0000${l.pod}\u0000${l.container}`
  // a pod's containers one after the other (a restart, a new build) are one app; its name in two namespaces: whose it is, nobody knows
  const set = (k, v) => { const had = by.get(k); by.set(k, by.has(k) && (had?.container !== v.container || had.namespace !== v.namespace) ? null : v) }
  return { set(l, v) { if (l.container_id) by.set(l.container_id, v); if (l.pod) { set(key(l), v); if (l.namespace) set(key(l, ""), v) } }, get: (l) => by.get(l.container_id || key(l)) }
}
const WALL = "parca_agent:wallclock:nanoseconds:samples:count:delta" // a stock agent's off-CPU (and on-CPU) samples
const OFF = ["prioby_offcpu:offcpu_wait:nanoseconds:calls:count:delta", "prioby_offcpu:calls:count:calls:count:delta"] // the collector's (-off-cpu): each wait, timed
// The runtimes whose own functions nobody can name from outside (docs/support.md), by the name of the process; Bun's have names once
// the collector has learned them, or its SDK sends them.
const BLIND = { bun: "Bun", bunx: "Bun", deno: "Deno", pypy: "PyPy", pypy3: "PyPy", "pypy3.10": "PyPy", "pypy3.11": "PyPy" }
const NET = WAITS[0], FSYNC = WAITS[1], NETSEL = `{${NET[3].slice(1)}}` // the rounds that got a reply

const api = {
  // Every profile type in Parca (the SDKs', the collector's, the agent's and any other sender's).
  async types() { return { types: await types() } },
  // The page's settings from the environment. SOURCE_URL: a link to a source line, with {container}, {file} and
  // {line}; SOURCE_STRIP: a regular expression cut from the start of a file path first (the build directory);
  // TRACE_URL: a search in a tracing tool around one slow call, with {service}, {start} and {end} (ms), {start_us}, {end_us}.
  async config() { return { sourceUrl: process.env.SOURCE_URL || null, sourceStrip: process.env.SOURCE_STRIP || null, traceUrl: process.env.TRACE_URL || null } },

  // Label names in Parca, and the values of one label for one profile type with their totals.
  async labels(q) {
    const [from, to] = range(q)
    return { labels: (await p.get("/profiles/labels", { start: new Date(from).toISOString(), end: new Date(to).toISOString() }))?.labelNames ?? [] }
  },
  async values(q) {
    const { type } = await expr(new URLSearchParams({ query: `${q.get("type")}{}` }))
    const label = q.get("label")
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(label ?? "")) throw new Bad("label: want a label name")
    const s = await p.series(type.id + "{}", range(q), [label])
    return { values: s.filter((x) => x.labels[label] != null).sort((a, b) => b.total - a.total).map((x) => [x.labels[label], x.total]) }
  },

  // A query over time, one series per value of the `by` labels; with `calls`, also the calls of each step.
  async chart(q) {
    const { query, type } = await expr(q), calls = await expr(q, "calls", true)
    const r = range(q), step = stepOf(r), by = (q.get("by") || "").split(",").filter(Boolean)
    if (by.some((l) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(l))) throw new Bad("by: want label names")
    const [vs, cs] = await Promise.all([p.series(query, r, by, `${step}s`), calls ? p.series(calls.query, r, by, `${step}s`) : []])
    const key = (l) => by.map((b) => l[b] ?? "").join("\u0000")
    const callsBy = new Map(cs.map((s) => [key(s.labels), new Map(s.points)]))
    return {
      step, unit: type.unit, delta: type.delta,
      series: vs.map((s) => ({ labels: s.labels, total: s.total, points: s.points.map(([t, v]) => calls ? [t, v, callsBy.get(key(s.labels))?.get(t) ?? 0] : [t, v]) })).sort((a, b) => b.total - a.total),
    }
  },

  // The flame graph of a query in the time range.
  async flame(q) {
    const { query, type } = await expr(q)
    const min = Number(q.get("min") ?? 0.001)
    if (!(min >= 0 && min < 0.5)) throw new Bad("min: want a share between 0 and 0.5")
    // shortcut: the whole tree goes to the browser; nodes under min of the total are merged, which keeps it to a
    // few thousand nodes on the profiles seen so far. Stream or page it if a profile ever gets too big.
    const fn = q.get("fn"), hide = regex(q.get("hide"), "hide") // fn: only the stacks that pass through it; hide: frames to leave out
    let all = await samplesOf(query, range(q))
    if (fn) all = all.filter((s) => s.frames.some((f) => f.fn === fn))
    if (hide) all = all.map((s) => ({ ...s, frames: s.frames.filter((f) => !hide.test(f.fn, f.file)) }))
    if (q.get("invert") === "1") all = all.map((s) => ({ ...s, frames: [...s.frames].reverse() })) // bottom-up: from where the time is spent to its callers
    const tree = flameTree(all, min)
    return { unit: type.unit, delta: type.delta, sampleType: type.sampleType, tree }
  },

  // One function: who called it, what it called, its file and lines, and over time its value and calls.
  async function(q) {
    const { query, type } = await expr(q), calls = await expr(q, "calls", true), fn = q.get("fn")
    if (!fn) throw new Bad("fn: want a function name")
    const r = range(q), { width, slices } = slicesOf(r, Math.min(30, Math.max(4, Number(q.get("slices") || 20))))
    const [all, allCalls] = await Promise.all([samplesOf(query, r), calls ? samplesOf(calls.query, r) : []])
    const n = neighbours(all, fn), nc = calls ? neighbours(allCalls, fn) : null
    const withCalls = (list, from) => list.map(([f, v]) => ({ fn: f, v, calls: from ? (from.find((x) => x[0] === f)?.[1] ?? 0) : null }))
    // one merged profile per slice of the range: Parca's time series cannot be filtered by function
    const points = await pool(slices.map((sr) => async () => {
      const [v, c] = await Promise.all([p.pprof(query, sr), calls ? p.pprof(calls.query, sr) : null])
      return [sr[0], v ? fnTotals(v).fns[fn] ?? 0 : 0, calls ? (c ? fnTotals(c).fns[fn] ?? 0 : 0) : null]
    }))
    return {
      fn, unit: type.unit, delta: type.delta, total: n.total, calls: nc?.total ?? null, file: n.file, lines: n.lines.slice(0, 10),
      callers: withCalls(n.callers.slice(0, 15), nc?.callers), callees: withCalls(n.callees.slice(0, 15), nc?.callees), width, points,
    }
  },

  // Every app with CPU samples (by container, version and Kubernetes namespace; unit: a systemd unit, not a container), with its database/network and
  // disk waits (null when no collector wrote from its hosts in the range: not measured, not none).
  // Each app also gets its activity over the range in BUCKETS slices (spark: cpu, netNs, netCalls, fsyncNs,
  // fsyncCalls), for the sparklines and the peak times, and its memory when an SDK sends it: memBytes, the latest
  // inuse_space (memKind "live": Node.js, sampled live heap; "heap": Bun, its JS heap's total size) or window_inuse_space ("window": Python and Ruby with
  // PRIOBY_MEMORY=1, the objects allocated during 0.2 s of every 10 s still alive; older SDKs sent it as inuse_space;
  // "go": a Go app's own heap, inuse_space of Parca's scrape of its net/http/pprof with a container label), allocBytes (Java, .NET: bytes allocated over the range), runtime (the
  // SDK's process name: node, python, bun...). dataFrom: the first CPU data in the range (Parca keeps no more).
  async apps(q) {
    const r = range(q), by = ["container", "workload", "version", "namespace"], { step: secs, n: BUCKETS } = sparkSlices(r), step = `${secs}s`
    const all = await types(), memTypes = all.filter((t) => t.name === "prioby_memory")
    const asyncType = all.find((t) => t.name === "prioby_async" && t.sampleType === "calls"), jsCpuType = all.find((t) => t.id === JS_CPU)
    const goHeapType = all.find((t) => t.name === "memory" && t.sampleType === "inuse_space") // Parca's scrape of a Go app's net/http/pprof
    // the collector's series by container_id, the one container label it sets itself (container and version come from
    // the Docker socket or the pod, which a host may not give it), joined to the apps through the ids on the CPU samples
    const sdkBy = ["container_id", "pod", "container", "namespace", "comm"], idBy = ["container_id"]
    const [cpu, recent, net, netCalls, fs, fsCalls, colNodes, sdkCalls, jsCpu, goHeap, ...mem] = await Promise.all([
      p.series(CPU + "{}", r, [...by, "node", "container_id", "pod"], step),
      p.series(CPU + "{}", [Math.max(r[0], r[1] - 3e5), r[1]], idBy, "10s"), // when each last sent: Parca stamps a value with the start of its step, up to 70 minutes ago over 7 days
      p.series(NET[1] + NETSEL, r, idBy, step), p.series(NET[2] + NETSEL, r, idBy, step),
      p.series(FSYNC[1] + "{}", r, idBy, step), p.series(FSYNC[2] + "{}", r, idBy, step), p.series(NET[2] + "{}", r, ["node", "container_id"], step),
      asyncType ? p.series(asyncType.id + "{}", r, sdkBy, step) : [],
      jsCpuType ? p.series(jsCpuType.id + "{}", r, [...sdkBy, "sdk_version"], step) : [],
      goHeapType ? p.series(goHeapType.id + "{}", r, ["container", "workload", "namespace"], step) : [],
      ...memTypes.map((t) => p.series(t.id + "{}", r, sdkBy, step)),
    ])
    const apps = new Map(), key = (l) => `${appName(l)}\u0000${l.version ?? ""}\u0000${l.namespace ?? ""}`, joined = joiner()
    const bucket = (t) => Math.min(BUCKETS - 1, Math.max(0, Math.floor((t - r[0]) / (r[1] - r[0]) * BUCKETS)))
    const add = (a, field, s) => { a[field] += s.total; for (const [t, v] of s.points) a.spark[field][bucket(t)] += v }
    for (const s of cpu.sort((x, y) => x.last - y.last)) { // the latest last: what a pod's SDK sends is its present build's
      if (!s.labels.container) continue // kernel threads, and an own agent's processes outside containers
      const a = apps.get(key(s.labels)) ?? { container: appName(s.labels), version: s.labels.version ?? "", namespace: s.labels.namespace ?? "", unit: s.labels.container_id === s.labels.container, nodes: [], cpuNs: 0, last: 0, netNs: 0, netCalls: 0, fsyncNs: 0, fsyncCalls: 0,
        collector: false, memBytes: null, memKind: null, allocBytes: null, runtime: null, sdk: false,
        spark: Object.fromEntries(["cpuNs", "netNs", "netCalls", "fsyncNs", "fsyncCalls"].map((f) => [f, new Array(BUCKETS).fill(0)])) }
      if (s.labels.node && !a.nodes.includes(s.labels.node)) a.nodes.push(s.labels.node)
      joined.set(s.labels, a)
      add(a, "cpuNs", s); a.last = Math.max(a.last, s.last)
      apps.set(key(s.labels), a)
    }
    for (const s of recent) { const a = joined.get(s.labels); if (a) a.last = Math.max(a.last, s.last) }
    for (const [list, field] of [[net, "netNs"], [netCalls, "netCalls"], [fs, "fsyncNs"], [fsCalls, "fsyncCalls"]])
      for (const s of list) { const a = joined.get(s.labels); if (a) add(a, field, s) }
    // inuse_space is a snapshot: take each container's latest one, summed over the app's containers; alloc_space a total
    memTypes.forEach((t, i) => { for (const s of mem[i]) {
      const a = joined.get(s.labels), lastV = s.points.at(-1)?.[1]
      if (!a || lastV == null) continue
      a.sdk = true; a.runtime ??= commOf(s.labels) || null
      if (t.delta) a.allocBytes = (a.allocBytes ?? 0) + s.total
      else { a.memBytes = (a.memBytes ?? 0) + lastV; a.memKind = t.sampleType !== "inuse_space" ? "window" : /^node/.test(commOf(s.labels)) ? "live" : /^bun/.test(commOf(s.labels)) ? "heap" : "window" }
    } })
    // Go's heap: scraped by container label (docs/install.md, "Go's own profiles"), not container id; the latest snapshot, on the
    // container's most recent build only, so builds added up do not count it twice
    for (const s of goHeap) {
      const lastV = s.points.at(-1)?.[1], found = [...apps.values()].filter((x) => (x.container === appName(s.labels) || (!s.labels.workload && x.container.endsWith(`/${s.labels.container}`))) && (!s.labels.namespace || x.namespace === s.labels.namespace)).sort((x, y) => y.last - x.last)
      const a = found[0], apart = new Set(found.map((x) => x.container)).size > 1 // several workloads with a container of that name: nobody knows whose heap it is
      if (a && !apart && lastV != null && a.memBytes == null) Object.assign(a, { memBytes: lastV, memKind: "go" })
    }
    // prioby_cpu from the collector's -ruby-cpu (no sdk_version) is not SDK data
    for (const s of [...sdkCalls, ...jsCpu.filter((x) => x.labels.sdk_version)]) { const a = joined.get(s.labels); if (a && s.total) { a.sdk = true; a.runtime ??= commOf(s.labels) || null } } // sdk: the app sends SDK data (layer L3)
    // measured: the collector wrote any call of the app's (DNS and connects too), or wrote from its host
    const measured = new Set(colNodes.map((s) => s.labels.node))
    for (const s of colNodes) { const a = joined.get(s.labels); if (a) a.collector = true }
    for (const a of apps.values()) {
      a.collector ||= a.fsyncCalls > 0 || a.nodes.some((n) => measured.has(n))
      if (!a.collector) Object.assign(a, { netNs: null, netCalls: null, fsyncNs: null, fsyncCalls: null })
    }
    // where Parca's data starts, to 10 s: the page's rates are over the time since
    const start = (list) => Math.min(...list.map((s) => s.points[0]?.[0] ?? Infinity)), step0 = start(cpu)
    const first = secs > 10 && step0 >= r[0] && step0 < Infinity ? start(await p.series(CPU + "{}", [step0, step0 + secs * 1e3], [], "10s")) : step0
    return { from: r[0], to: r[1], dataFrom: Number.isFinite(first) ? first : null, buckets: BUCKETS,
      apps: [...apps.values()].sort((x, y) => x.container.localeCompare(y.container) || x.version.localeCompare(y.version) || x.namespace.localeCompare(y.namespace)) }
  },

  // One app: per function, its waits, CPU, and SDK data, in one time range. roots: the code namespaces seen, most
  // time first, to narrow to with one click. match=auto picks the app's own code (scopeOf). offCpu: the time
  // per function off the CPU, whatever for: the collector's (-off-cpu), timed, with its calls; without it a stock agent's
  // samples, scaled by 1/OFF_CPU (it records that share). blind: the runtime, when its own functions are not in the data (BLIND).
  async app(q) {
    if (q.get("match") !== "auto") regex(q.get("match")) // a bad pattern is a 400 before any query
    const r = range(q), A = await collect(p, exact(q.get("container")), q.get("version") || null, r, q.get("namespace") || null)
    if (!A.side.containerIds.length) throw new Bad(`no CPU profiles for ${q.get("container")} in this time range`, 404)
    const { match, found, own, roots } = scopeOf(q, [A]), ran = [A.side.from, A.side.to].map(Date.parse) // the range, or the build's own time in it (side.cut)
    const out = compare(A, A, { match, top: Number(q.get("top") || 15) })
    const blind = found || A.side.jsCpu ? null : (await p.labelValues(A.agent.query, r, ["comm"])).comm.map((c) => BLIND[c]).find(Boolean) ?? null
    const known = new Set((await types()).map((t) => t.id)), callsOf = (id) => known.has(id) ? A.queries.calls.replace(CALLS, id) : null // null: nobody counts calls (or no slow call was kept), so the page asks for none
    const offOf = async (id) => known.has(id) ? await p.profile(A.agent.query.replace(CPU, id), ran) : null
    const [timed, times] = await Promise.all(OFF.map(offOf)), exactOff = timed?.total > 0, wall = exactOff ? timed : await offOf(WALL)
    const offRows = wall ? Object.entries(wall.fns).filter(([f]) => !MARKER.test(f) && wall.files[f] !== "vmlinux" && (!match || match.test(f, wall.files[f]))).sort((x, y) => y[1] - x[1]).slice(0, 15) : []
    return { ...out, queries: { ...A.queries, calls: callsOf(CALLS), callTime: callsOf(CALL_TIME), slow: callsOf(SLOW) }, match: own?.pattern ?? null, blind, roots: roots.slice(0, 8), ...(await hotOf(A.queries, match, ran)),
      offCpu: !offRows.length ? null : exactOff ? { query: A.agent.query.replace(CPU, OFF[0]), rows: offRows.map(([fn, ns]) => ({ fn, ns, calls: times.fns[fn] ?? 0 })) }
        : { threshold: OFF_CPU, query: A.agent.query.replace(CPU, WALL), rows: offRows.map(([fn, v]) => ({ fn, ns: v / OFF_CPU })) } }
  },

  // One function's life: for each signal (query, repeated; calls, repeated in the same order, "" for none), its
  // total, calls and the steps it spent that time in (the functions it called, "(itself)" for its own code).
  async steps(q) {
    const fn = q.get("fn"), queries = q.getAll("query"), calls = q.getAll("calls")
    if (!fn) throw new Bad("fn: want a function name")
    if (!queries.length || queries.length > 16) throw new Bad("query: want 1 to 16 queries")
    const r = range(q)
    const parts = await Promise.all(queries.map(async (s, i) => {
      const { query, type } = await expr(new URLSearchParams({ query: s }))
      const c = calls[i] ? (await expr(new URLSearchParams({ query: calls[i] }))).query : null
      const [n, nc] = await Promise.all([samplesOf(query, r).then((x) => neighbours(x, fn)), c ? samplesOf(c, r).then((x) => neighbours(x, fn)) : null])
      const callsOf = (f) => nc ? nc.callees.find((x) => x[0] === f)?.[1] ?? 0 : null
      return { unit: type.unit, total: n.total, calls: nc?.total ?? null, file: n.file, steps: n.callees.slice(0, 12).map(([f, v]) => ({ fn: f, v, calls: callsOf(f) })), callers: n.callers.slice(0, 5).map(([f, v]) => ({ fn: f, v })) }
    }))
    return { fn, parts }
  },

  // One function's waits per value of a label: network per destination port (dport; Go gRPC rounds carry none,
  // dport=""), or the SDK's db calls per operation (label=operation). Each
  // with its rounds and wait: the database apart from the other services. One merge per type, kept apart
  // by the label.
  async dests(q) {
    const { query } = await expr(q), calls = await expr(q, "calls", true), fn = q.get("fn")
    if (!fn) throw new Bad("fn: want a function name")
    const r = range(q), label = q.get("label") ?? "dport" // dport (network), operation (the SDK's db calls: "SELECT orders")
    if (!["dport", "operation", "reply", "op"].includes(label)) throw new Bad("label: want dport, operation, reply or op")
    const [ns, n] = await Promise.all([samplesOf(query, r, [label]), calls ? samplesOf(calls.query, r, [label]) : null]), of = (list, v) => neighbours(list.filter((s) => (s.labels?.[label] ?? "") === v), fn).total
    const dests = [...new Set(ns.map((s) => s.labels?.[label] ?? ""))].map((value) => ({ value, port: value, ns: of(ns, value), calls: n ? of(n, value) : null })).sort((a, b) => b.ns - a.ns).slice(0, 8)
    return { dests: dests.filter((d) => d.ns > 0).sort((a, b) => b.ns - a.ns) }
  },

  // One function's latency distribution: its calls and time in each bucket of the collector's le label (a bucket
  // holds the calls between le/2 and le; not cumulative), and p50/p95/p99 as the le of the bucket each falls in.
  async latency(q) {
    const { query } = await expr(q), calls = await expr(q, "calls"), fn = q.get("fn")
    if (!fn) throw new Bad("fn: want a function name")
    const r = range(q), [n, ns] = await Promise.all([samplesOf(calls.query, r, ["le"]), samplesOf(query, r, ["le"])]), of = (list, le) => neighbours(list.filter((s) => s.labels?.le === le), fn).total
    const buckets = [...new Set(n.map((s) => s.labels?.le))].filter((v) => /^(\d+|\+Inf)$/.test(v ?? "")).map((le) => ({ le: le === "+Inf" ? null : Number(le), calls: of(n, le), ns: of(ns, le) }))
      .filter((b) => b.calls > 0).sort((a, b) => (a.le ?? Infinity) - (b.le ?? Infinity))
    const total = buckets.reduce((t, b) => t + b.calls, 0)
    const at = (x) => { let c = 0; for (const b of buckets) { c += b.calls; if (c >= x * total) return b.le } return null }
    return { fn, calls: total, buckets, p50: total ? at(0.5) : null, p95: total ? at(0.95) : null, p99: total ? at(0.99) : null }
  },

  // Incoming requests per route (prioby_in, -in): requests, time, 5xx answers and p50/p95/p99 from the le buckets,
  // from two series queries (no merges), the 30 routes with the most time.
  async routes(q) {
    const { query } = await expr(q), calls = await expr(q, "calls"), r = range(q), L = ["route", "status", "le"]
    const [t, n] = await Promise.all([p.series(query, r, L), p.series(calls.query, r, L)])
    const by = {}, one = (l) => by[l.route ?? ""] ??= { route: l.route ?? "", ns: 0, requests: 0, errors: 0, le: {} }
    for (const s of t) one(s.labels).ns += s.total
    for (const s of n) {
      const o = one(s.labels)
      o.requests += s.total
      if (s.labels.status === "5xx") o.errors += s.total
      if (s.labels.le) o.le[s.labels.le] = (o.le[s.labels.le] ?? 0) + s.total
    }
    const at = (o, x) => {
      let c = 0
      for (const [le, k] of Object.entries(o.le).map(([le, k]) => [le === "+Inf" ? Infinity : Number(le), k]).sort((a, b) => a[0] - b[0])) { c += k; if (c >= x * o.requests) return le === Infinity ? null : le }
      return null
    }
    return { routes: Object.values(by).filter((o) => o.requests > 0).sort((a, b) => b.ns - a.ns).slice(0, 30).map((o) => ({ route: o.route, ns: o.ns, requests: o.requests, errors: o.errors, p50: at(o, 0.5), p95: at(o, 0.95), p99: at(o, 0.99) })) }
  },

  // The slowest single calls (prioby_slow: the slowest per program in a container and 10 s window, 1 by default: the collector's -slow), each with its start, duration,
  // port and kind, and the function it was charged to: the deepest frame matching match (or fn, when given: only the
  // calls whose stack passes through it). One merge for the 40 slowest, kept apart by their start.
  async slow(q) {
    const { query } = await expr(q), fn = q.get("fn"), re = regex(q.get("match"))
    const r = range(q), L = ["start", "duration", "dport", "phase", "proto", "reply"]
    const top = (await p.series(query, r, L)).map((s) => s.labels).filter((l) => /^\d+$/.test(l.start ?? "") && /^\d+$/.test(l.duration ?? ""))
      .sort((a, b) => b.duration - a.duration).slice(0, 40)
    const all = top.length ? await samplesOf(query.replace(/\}$/, `,start=~"^(${top.map((l) => l.start).join("|")})$"}`).replace("{,", "{"), r, ["start"]) : []
    const calls = await pool(top.map((l) => async () => {
      const s = all.find((x) => x.labels?.start === l.start) ?? { frames: [] }
      if (fn && !s.frames.some((f) => f.fn === fn)) return null
      return { start: Number(l.start) / 1e6, ns: Number(l.duration), dport: l.dport ?? "", phase: l.phase ?? "", proto: l.proto ?? "", reply: l.reply ?? "", fn: (ownFrame(s, re) ?? ownFrame(s, null))?.fn ?? null }
    }))
    return { calls: calls.filter(Boolean).slice(0, 10) }
  },

  // Per function, its value and calls in each slice of the range: the load lines of a function table. One merged
  // profile per slice serves every function asked (fn, repeated), so a table of 15 costs what one function does.
  async fnseries(q) {
    const { query, type } = await expr(q), calls = await expr(q, "calls", true), fns = q.getAll("fn").slice(0, 100)
    if (!fns.length) throw new Bad("fn: want function names")
    const r = range(q), { width, slices } = slicesOf(r, Math.min(30, Math.max(4, Number(q.get("slices") || 12))))
    const points = await pool(slices.map((sr) => async () => {
      const [v, c] = await Promise.all([p.pprof(query, sr), calls ? p.pprof(calls.query, sr) : null])
      return [fnTotals(v).fns, fnTotals(c).fns]
    }))
    return { unit: type.unit, from: slices[0][0], width, fns: Object.fromEntries(fns.map((f) => [f, points.map(([v, c]) => [v[f] ?? 0, calls ? c[f] ?? 0 : null])])) }
  },

  // One app before and after, with the verdict of compare.mjs --fail-over (25 when failOver is not given): two versions
  // (a, b) in the time range, or two time windows (aFrom/aTo, bFrom/bTo in epoch ms, each at most 7 days; a version too
  // narrows a window to that build), as compare.mjs --a <from>/<to> --b <from>/<to>.
  async compare(q) {
    const r = range(q), container = exact(q.get("container")), auto = q.get("match") === "auto", match = auto ? null : regex(q.get("match")), failOver = Number(q.get("failOver") || 25)
    if (!(failOver >= 0)) throw new Bad("failOver: want a percentage")
    const [a, b] = ["a", "b"].map((w) => {
      const version = q.get(w) || null, from = q.get(`${w}From`), to = q.get(`${w}To`)
      if (!from && !to && !version) throw new Bad(`${w}: pick a version, or a time window (${w}From, ${w}To)`)
      try { return { version, range: from || to ? range(new URLSearchParams({ from: from ?? "", to: to ?? "" })) : r } } catch (e) { throw new Bad(`${w}From, ${w}To: ${e.message.replace(/^[^:]*: /, "")}`) }
    })
    return compareApp(p, { container, namespace: q.get("namespace") || null, a, b, match, every: !match && !auto, top: Number(q.get("top") || 15), failOver })
  },

  // When each app started (prioby_start: deploys, restarts, reloads of bun --watch), oldest first. Only the app's own program
  // counts, the one with the most CPU in the last 15 minutes of the range: not a shell somebody opened in its container.
  // recorded: false when no collector writes them (before v1.5.0).
  async starts(q) {
    const r = range(q), type = (await types()).find((t) => t.name === "prioby_start")
    if (!type) return { recorded: false, starts: [] }
    const by = ["container", "workload", "namespace", "comm"], key = (l) => `${appName(l)}\u0000${l.namespace ?? ""}`
    const [got, cpu] = await Promise.all([p.series(typeQuery(type) + "{}", r, [...by, "version"], "10s"), p.series(CPU + "{}", [Math.max(r[0], r[1] - 9e5), r[1]], by)])
    const main = new Map()
    for (const s of cpu.sort((x, y) => x.total - y.total)) if (s.labels.container) main.set(key(s.labels), s.labels.comm)
    return { recorded: true, starts: got.filter((s) => s.labels.container && (main.get(key(s.labels)) ?? s.labels.comm) === s.labels.comm)
      .flatMap((s) => s.points.filter(([, v]) => v > 0).map(([at]) => ({ container: appName(s.labels), namespace: s.labels.namespace ?? "", version: s.labels.version ?? "", at }))).sort((x, y) => x.at - y.at) }
  },

  // Apps that send SDK data, joined to their container through the CPU samples (joiner). jsCpuNs: the Bun SDK's JS CPU.
  async sdk(q) {
    const r = range(q)
    const types = await p.types()
    const by = ["container_id", "pod", "container", "namespace", "service", "sdk_version", "comm", "version"]
    const want = [
      ...types.filter((t) => t.name === "prioby_async").map((t) => [t.sampleType === "calls" ? "calls" : "wait", typeQuery(t)]),
      ...types.filter((t) => t.name === "prioby_memory").map((t) => [`memory ${t.sampleType}`, typeQuery(t)]),
      ...types.filter((t) => typeQuery(t) === JS_CPU).map((t) => ["cpu", typeQuery(t)]), // the Bun SDK's JS CPU (its second type is the same data)
    ]
    const [names, ...got] = await Promise.all([p.series(CPU + "{}", r, ["container_id", "container", "workload", "pod", "namespace"]), ...want.map(([, t]) => p.series(t + "{}", r, [...by, "kind"]))])
    const joined = joiner()
    for (const { labels: l } of names) if (l.container) joined.set(l, { container: appName(l), namespace: l.namespace ?? "" })
    const rows = new Map()
    want.forEach(([what], i) => {
      for (const s of got[i]) {
        const l = s.labels, k = by.map((n) => l[n] ?? "").join("\u0000")
        if (what === "cpu" && !l.sdk_version) continue // the collector's -ruby-cpu, not an SDK
        const row = rows.get(k) ?? { ...Object.fromEntries(by.map((n) => [n, l[n] ?? ""])), comm: commOf(l), ...joined.get(l), db: { calls: 0, ns: 0 }, http: { calls: 0, ns: 0 }, grpc: { calls: 0, ns: 0 }, jsCpuNs: 0, memory: [], last: 0 }
        if (what === "calls" || what === "wait") { const kind = row[l.kind] ?? (row[l.kind] = { calls: 0, ns: 0 }); kind[what === "calls" ? "calls" : "ns"] += s.total }
        else if (what === "cpu") row.jsCpuNs += s.total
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
    // the last hour at 10 s steps, whatever the page's range: when each part last wrote, to the window
    const [from, to] = range(q), r = [Math.max(from, to - 36e5), to], nodes = {}
    let parcaError = null
    try {
      const [agent, net, fs] = await Promise.all([CPU, NET[2], FSYNC[2]].map((t) => p.series(t + "{}", r, ["node"], "10s")))
      for (const [list, f] of [[agent, "agent"], [net, "collector"], [fs, "collector"]])
        for (const s of list) { const n = s.labels.node ?? ""; nodes[n] ??= { node: n, agent: 0, collector: 0 }; nodes[n][f] = Math.max(nodes[n][f], s.last) }
    } catch (e) { parcaError = e.message + (e.cause ? ` (${e.cause.code ?? e.cause.message})` : "") }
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

  // The merged profile of a query in the time range, as a gzipped pprof file to download (go tool pprof, speedscope).
  async pprof(q) {
    const { query, type } = await expr(q), r = range(q)
    const b = await p.pprof(query, r)
    if (!b || !parseProfile(b).length) throw new Bad("no data for this query in this time range", 404)
    const name = `${type.name}-${type.sampleType}-${new Date(r[0]).toISOString().replace(/[:.]/g, "-")}.pb.gz`
    return new Raw("application/vnd.google.protobuf", b[0] === 0x1f && b[1] === 0x8b ? b : gzipSync(b), { "Content-Disposition": `attachment; filename="${name}"` })
  },
}

// /metrics, for Prometheus alerts: per app (container, version) its network and disk waits, and per function of its own
// code (the app page's top 5, `hot`) its waits, all over the last 5 minutes. Built only when scraped (not at start: a
// page with no Prometheus costs Parca nothing), at most once a minute, in the background: each app costs what its app
// page does (about 40 merges; Parca's merge time grows with the data), 6 apps at a time. A cold build can take longer than Prometheus'
// 10 s scrape timeout; it runs outside the scrape's request, so it finishes for the next scrape. Numbers older than 5 minutes are not served: the scrape waits, or fails with Parca.
const KINDS = ["network", "fsync", "db", "http", "grpc", "fs", "connect", "dns", "failed", "stream", "lock", "fileio", "runq", "chan", "gc", "in"] // WAITS in order
const metricsCache = { at: 0, text: null, running: null }
async function metrics() {
  if (Date.now() - metricsCache.at > 60e3)
    metricsCache.running ??= request.run({ later: true, memo: new Map() }, buildMetrics).then((text) => Object.assign(metricsCache, { at: Date.now(), text })).finally(() => { metricsCache.running = null })
  const run = metricsCache.running
  if (metricsCache.text == null || Date.now() - metricsCache.at > 300e3) await run
  else run?.catch(() => {}) // a failed refresh is tried again at the next scrape
  return new Raw("text/plain; version=0.0.4", metricsCache.text)
}
async function buildMetrics() {
  const { apps } = await api.apps(new URLSearchParams({ since: "5m" }))
  // shortcut: the 50 apps with the most wait; raise it if one Prometheus watches more apps through one page
  const top = apps.sort((a, b) => b.netNs + b.fsyncNs - a.netNs - a.fsyncNs).slice(0, 50) // null (no collector): 0
  const hot = await pool(top.map((a) => () => request.run({ later: true, memo: new Map() }, () => api.app(new URLSearchParams({ container: a.container, version: a.version, namespace: a.namespace, match: "auto", since: "5m" }))).then((x) => x.hot, (e) => { console.error(`/metrics: no functions of ${a.container}: ${failure(e)[1]}`); return [] })))
  const lbl = (o) => `{${Object.entries(o).map(([k, v]) => `${k}="${String(v).replace(/[\\"]/g, "\\$&").replace(/\n/g, "\\n")}"`).join(",")}}`
  const m = {
    prioby_app_wait_seconds: ["Seconds the app waited in the last 5 minutes, by kind (network: database and other services; fsync: disk flushes).", []],
    prioby_app_calls: ["Calls the app made in the last 5 minutes, by kind.", []],
    prioby_function_wait_seconds: ["Seconds waited in the last 5 minutes, charged to the deepest function of the app's own code (its top 5).", []],
    prioby_function_calls: ["Calls in the last 5 minutes of the functions in prioby_function_wait_seconds.", []],
  }
  top.forEach((a, i) => {
    const [container, workload] = a.container.split("/").reverse(), app = { container, ...(workload && { workload }), version: a.version, ...(a.namespace && { namespace: a.namespace }) }
    if (a.collector) for (const [kind, ns, calls] of [["network", a.netNs, a.netCalls], ["fsync", a.fsyncNs, a.fsyncCalls]]) {
      m.prioby_app_wait_seconds[1].push(lbl({ ...app, kind }) + " " + ns / 1e9)
      m.prioby_app_calls[1].push(lbl({ ...app, kind }) + " " + calls)
    }
    for (const h of hot[i]) {
      const l = lbl({ ...app, kind: KINDS[WAITS.findIndex((w) => w[0] === h.kind)], function: h.fn })
      m.prioby_function_wait_seconds[1].push(l + " " + h.ns / 1e9)
      m.prioby_function_calls[1].push(l + " " + h.calls)
    }
  })
  return Object.entries(m).map(([name, [help, rows]]) => `# HELP ${name} ${help}\n# TYPE ${name} gauge\n${rows.map((r) => name + r + "\n").join("")}`).join("")
}

// The answers of the costliest endpoints, by URL: one still running is shared by every reader who asks for it (Live
// mode, a reload, a second reader, however slow Parca is), and kept 10 s after it arrives. They run outside the
// request's signal, so a reader who leaves cancels no one's; the DEADLINE still holds.
const CACHED = new Set(["/api/app", "/api/apps", "/api/compare", "/api/sdk", "/api/fnseries", "/api/slow", "/api/function", "/api/steps", "/api/dests", "/api/latency"]), answers = new Map()
function cached(key, f) {
  for (const [k, e] of answers) if (e.done && Date.now() - e.done > 10e3) answers.delete(k)
  let e = answers.get(key)
  if (!e) {
    e = { done: 0, p: request.run({ signal: AbortSignal.timeout(DEADLINE), memo: new Map() }, f) }
    answers.set(key, e)
    e.p.then(() => { e.done = Date.now() }, () => answers.delete(key))
  }
  return e.p
}
// A failed request in words: what is wrong, and what to do
function failure(e) {
  if (e instanceof Bad) return [e.code, e.message]
  if (e?.noData) return [404, e.message]
  if (e?.name === "TimeoutError") return [504, `Parca took longer than ${DEADLINE / 1e3} s to answer: it is busy, or this time range holds a lot of data. Pick a shorter time range, or try again in a minute.`]
  const c = e?.cause, why = c ? ` (${[c.code, c.message].filter(Boolean).join(": ")})` : ""
  if (e?.message === "fetch failed") return [502, `Parca at ${PARCA} did not answer${why}. Check that it is running and that PARCA is its address; if it just restarted, try again in a minute.`]
  return [502, `Parca: ${e?.message}`]
}

// Nothing a request does ends the process: what the handler does not catch itself is logged and answered here
export const server = createServer({ maxHeaderSize: 1 << 18 }, (req, res) => handle(req, res).catch((e) => { // 256 KB: a download link names every container of the app
  console.error(e)
  if (!res.headersSent) res.writeHead(500, { "Content-Type": "text/plain" })
  res.end()
}))
async function handle(req, res) {
  let u, err = ""
  try { u = new URL(req.url, "http://x") } catch { res.writeHead(400, { "Content-Type": "text/plain" }); return res.end("bad address") } // GET //
  const t0 = Date.now(), ac = new AbortController()
  res.on("close", () => {
    if (!res.writableFinished) ac.abort() // the browser went away: its queries to Parca stop
    const ms = Date.now() - t0
    if (res.statusCode >= 400 || ms > 5e3) console.log(`${new Date(t0).toISOString()} ${req.method} ${(u.pathname + u.search).slice(0, 300)} ${res.writableFinished ? res.statusCode : "closed"} ${ms} ms${err ? ` ${err}` : ""}`)
  })
  const send = (status, type, body, headers = {}) => { res.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Content-Security-Policy": CSP, ...headers }); res.end(body) }
  if (req.method !== "GET" && !(req.method === "POST" && u.pathname.startsWith("/api/"))) return send(405, "text/plain", "GET only")
  if (u.pathname === "/healthz") return send(200, "text/plain", "ok") // open: the readiness probe has no login
  const ok = logins()
  if (ok.length && !ok.some((l) => same(req.headers.authorization ?? "", l)))
    return send(401, "text/plain", "login required", { "WWW-Authenticate": ok[0].startsWith("Basic") ? 'Basic realm="Prioby", charset="UTF-8"' : 'Bearer realm="Prioby"' })
  const name = u.pathname === "/" ? "index.html" : u.pathname.slice(1), file = Object.hasOwn(FILES, name) && FILES[name]
  if (file) return send(200, file.type, file.body)
  const fn = u.pathname === "/metrics" ? metrics : u.pathname.startsWith("/api/") && Object.hasOwn(api, u.pathname.slice(5)) && api[u.pathname.slice(5)]
  if (!fn) return send(404, "text/plain", "not found")
  try {
    if (req.method === "POST") { // a question too long for an address, as a form: nothing changes on the server
      let form = ""
      for await (const d of req) if ((form += d).length > 4e6) return send(413, "text/plain", "too long")
      for (const [k, v] of new URLSearchParams(form)) u.searchParams.append(k, v)
    }
    const out = await (CACHED.has(u.pathname) ? cached(u.pathname + "?" + u.searchParams, () => fn(u.searchParams))
      : request.run({ signal: AbortSignal.any([ac.signal, AbortSignal.timeout(DEADLINE)]), memo: new Map() }, () => fn(u.searchParams)))
    out instanceof Raw ? send(200, out.type, out.body, out.headers) : send(200, "application/json", JSON.stringify(out))
  } catch (e) {
    const [status, message] = failure(e)
    err = message
    if (!res.destroyed) send(status, "application/json", JSON.stringify({ error: err }))
  }
}

if (isMain(import.meta.url)) {
  const e = process.env
  if (!e.UI_USER !== !e.UI_PASSWORD) { console.error("UI_USER and UI_PASSWORD: set both, or neither"); process.exit(2) }
  if (users().some((u) => !/^[^:]+:./.test(u))) { console.error("UI_USERS: want user:password pairs, comma-separated"); process.exit(2) }
  const names = [e.UI_USER, ...users().map((u) => u.split(":")[0])].filter(Boolean)
  const login = [names.length && `basic auth for ${names.join(", ")}`, e.UI_TOKEN && "bearer token (UI_TOKEN)"].filter(Boolean).join(" or ")
  process.on("SIGTERM", () => process.exit(0)) // as a container's first process it would run on until it is killed, and an upgrade waits for that
  server.listen(PORT, () => console.log(`prioby ui on :${PORT}, reading ${PARCA}${STATUS.length ? `, collectors ${STATUS.join(", ")}` : ""}; ${login ? `login: ${login}` : "no login (UI_USER/UI_PASSWORD or UI_TOKEN unset): open to anyone who can reach this port"}`))
}
