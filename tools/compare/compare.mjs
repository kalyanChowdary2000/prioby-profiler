#!/usr/bin/env node
// Compare one app before and after a change (two builds, or two time windows), per function:
//   CPU (stock agent): CPU time, share of the app's CPU; with the collector's -calls (prioby_calls) also calls and
//                      CPU per call
//   waits (collector): database and other services (prioby_net), disk flushes (prioby_fsync): calls, time,
//                      time per call
//   SDKs:              async database and HTTP waits (prioby_async), memory (prioby_memory), when an app sends them
// Needs only Node 20.3 or newer (AbortSignal.any): no packages. Reads Parca's HTTP query API.
//
// usage: node compare.mjs --container <name> --a <side> --b <side> [options]
//   <side>        version=<v>      the app's build, by its version label (searched in the last --since)
//                 <from>/<to>      a time window: ISO times (2026-12-16T14:46:40Z) or epoch ms
//   --container   the app's container name as Parca's container label shows it; a regular expression
//                 matches several (replicas: "shop-.*")
//   --namespace   only this Kubernetes namespace (the same container name in staging and prod)
//   --since       how far back version sides look (default 1h; s, m, h, d)
//   --fn a,b      exact function names to show, as Parca shows them
//   --match re    show only functions whose name matches this regular expression, e.g. '^main\.' (Go),
//                 'shop' (a package or class name), or own-files (the app's own JavaScript, TypeScript, Python and
//                 Ruby files, not dependencies); without --fn or --match the rows are the functions with the most
//                 time, which includes runtime and kernel frames
//   --top         rows per table (default 15); the gate judges every function, not only these
//   --parca       Parca server (default http://localhost:7070); env PRIOBY_TOKEN is sent as a bearer token
//   --out         folder for the markdown and JSON reports (default results)
//   --fail-over N exit 1 if a function's time per call, or its share of the app's CPU, rose by more than N%;
//                 25 is a good start (25 and 25% both work; without it, a report and exit 0). Noise is not counted:
//                 rises within 3 standard errors of the CPU samples or calls, wait rises under 1 ms per call, disk
//                 flush and run-queue times (the host's); the report lists them. Not judged: rows with fewer than 10
//                 calls a side, gRPC stream and Go channel waits (idle time).
//   --help        this text
// Exit codes: 0 pass, 1 a function got slower, 2 could not run (bad options, no data for a side).
// Needs the agent's relabel rules (deploy/parca-agent.yaml) that add container, container_id and version.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { gunzipSync } from "node:zlib"
import { fileURLToPath, pathToFileURL } from "node:url"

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

// a JavaScript file, or an app compiled with bun build --compile (/$bunfs/root/<name>, no extension)
const JS = /\.[cm]?[jt]sx?$|^\/\$bunfs\//
// names this generic say nothing alone (JavaScript's <anonymous>, Python's <lambda>, execute, then): keyed with the end
// of their file, "<anonymous> (src/http/request-id.ts)", so unrelated functions do not merge into one row. Three parts:
// src/api/orders/route.ts and src/admin/orders/route.ts, packages/a/src/index.ts and packages/b/src/index.ts
const GENERIC = /^(?:<anonymous>|\(anonymous\)|anonymous|<lambda>|<module>|<listcomp>|<genexpr>|<dictcomp>|execute|run|call|apply|then|emit|map|next|handler|callback|wrapper|inner|__call__|default)$/
// under Bun also what the SDK calls a callback (app.get("/", ...), <anonymous> in auth), a file's top level, a route
// file's GET, and a handler named fetch, which is not the fetch the app calls
const JS_GENERIC = /\.\.\.\)|^(?:<anonymous> in .*|\(module\)|fetch|GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/
const keyed = (f) => f.file && (GENERIC.test(f.fn) || (JS.test(f.file) && JS_GENERIC.test(f.fn))) ? { ...f, fn: `${f.fn} (${f.file.split("/").filter(Boolean).slice(-3).join("/")})` } : f
// the collector's placeholders for a wait with no stack, not functions (docs/numbers.md)
// match=own-files: the app's own JavaScript, TypeScript, Python and Ruby files, not dependencies or the runtime (by the
// frame's file; used as a pattern with test(fn, file)). The page and this CLI judge the same functions with it.
export const SRC = /\.(?:[cm]?[jt]sx?|py|rb)$|^\/\$bunfs\//, DEP = /node_modules\/|site-packages\/|dist-packages\/|\/gems\/|\/lib\/(?:python\d|ruby\/)|^(?:node|internal|bun):|^<frozen /
export const OWN_FILES = { source: "own-files", test: (fn, file) => SRC.test(file ?? "") && !DEP.test(file) }
// A pattern typed for function names: a regular expression, or the plain text of a name, which may read as one: app.get("/orders", ...)
export const matcher = (s) => { const re = new RegExp(s); return { source: s, test: (fn) => re.test(fn) || fn.includes(s) } }
export const MARKER = /^\[(?:not unwound|counted elsewhere)\]$/
// libc and the C runtime under the app's code (file "?" or none: no line info): DNS lookups, sockets, epoll, threads,
// futexes, sleeps. Never a row: a stack named only by these is counted apart (runtime), like the placeholders.
const LIBC_NAME = /^(?:__libc_\w+|__GI_\w+|__res_\w+|_nss_\w+|__nss_\w+|getaddrinfo|gethostbyname\w*|epoll_p?wait\w*|(?:__)?pthread_\w+|__futex\w*|__lll_\w+|(?:__)?syscall\w*|start_thread|(?:__)?clone3?|thread_start|(?:__)?(?:clock_)?nanosleep\w*|(?:__)?(?:read|write|recv|recvfrom|recvmsg|send|sendto|sendmsg|poll|ppoll|select|accept4?|connect|fsync|fdatasync|close|pread64|pwrite64|readv|writev)(?:_nocancel)?)$/
export const libc = (fr) => !fr.address && (!fr.file || fr.file === "?") && LIBC_NAME.test(fr.fn)

// Every sample with its stack, leaf first: one frame per line of each location (inlined functions included),
// with its source file and line. A location the server could not name becomes its address.
export function parseProfile(gz) {
  const b = gz[0] === 0x1f && gz[1] === 0x8b ? gunzipSync(gz) : gz
  const strings = [], funcs = new Map(), locs = new Map(), samples = []
  for (const [f, w, v] of fields(b)) {
    if (f === 2) { // Sample: 1 location_id, 2 value
      const s = { locs: [], value: 0 }
      for (const [sf, sw, sv] of fields(v)) { if (sf === 1) s.locs.push(...ints(sw, sv)); else if (sf === 2 && !s.set) { s.value = ints(sw, sv)[0]; s.set = true } }
      samples.push(s)
    } else if (f === 4) { // Location: 1 id, 3 address, 4 line (1 function_id, 2 line)
      let id = 0, address = 0; const lines = []
      for (const [lf, , lv] of fields(v)) {
        if (lf === 1) id = lv; else if (lf === 3) address = lv
        else if (lf === 4) { let fid = 0, ln = 0; for (const [nf, , nv] of fields(lv)) { if (nf === 1) fid = nv; else if (nf === 2) ln = nv } lines.push([fid, ln]) }
      }
      locs.set(id, { address, lines })
    } else if (f === 5) { // Function: 1 id, 2 name, 4 filename
      let id = 0, name = 0, file = 0
      for (const [ff, , fv] of fields(v)) { if (ff === 1) id = fv; else if (ff === 2) name = fv; else if (ff === 4) file = fv }
      funcs.set(id, [name, file])
    } else if (f === 6) strings.push(Buffer.from(v).toString())
  }
  const frames = (l) => {
    const loc = locs.get(l)
    if (!loc) return []
    // Parca sends an inlined location's lines caller first (the pprof spec says the caller is last): reversed here,
    // so the stack stays leaf first. Seen on Parca v0.30 for Go (computeTotals ← math.Mod) and libuv (uv__writev).
    const named = loc.lines.slice().reverse().map(([fid, line]) => { const [n, f] = funcs.get(fid) ?? [0, 0]; return strings[n] ? { fn: strings[n], file: strings[f] ?? "", line } : null }).filter(Boolean)
    return named.length ? named : [{ fn: `0x${loc.address.toString(16)}`, file: "", line: 0, address: true }]
  }
  return samples.map((s) => ({ value: s.value, frames: s.locs.flatMap(frames).map(keyed) }))
}

// Per function: the value of the samples whose stack holds it, each sample once (inlined functions included: every
// line of a location counts). Also the profile total.
// skipKernel: Prioby's wait stacks start (leaf first) with kernel frames, named but with no file and no address;
// they are never the app's code, so they are left out (a stack with nothing else keeps them).
// unnamed: the value of the samples with no named frame (only addresses: JIT code, a binary with no symbols);
// runtime: of the samples named only by libc frames (getaddrinfo, epoll_wait, pthread_*), which are never rows
// gz null: no data
export function fnTotals(gz, { skipKernel = false } = {}) {
  const fns = Object.create(null), files = Object.create(null) // a function may be called toString or constructor
  let total = 0, unnamed = 0, runtime = 0
  for (const s of gz ? parseProfile(gz) : []) {
    total += s.value
    const names = new Set(), i = skipKernel ? s.frames.findIndex((f) => f.file || f.address) : 0
    let lib = false
    for (const fr of i > 0 ? s.frames.slice(i) : s.frames) if (libc(fr)) lib = true; else if (!fr.address) { names.add(fr.fn); if (fr.file) files[fr.fn] = fr.file }
    for (const n of names) fns[n] = (fns[n] ?? 0) + s.value
    if (names.size) continue
    if (lib) runtime += s.value; else unnamed += s.value
  }
  return { total, fns, files, unnamed, runtime }
}

// The flame graph: a tree from the root, children merged by function name, each node with its total, its own
// (self) value, its file and its busiest lines. Children under minShare of the total are merged into one node
// that says how many it holds.
export function flameTree(samples, minShare = 0.001) {
  const root = { n: "all", v: 0, s: 0, f: "", l: new Map(), c: new Map() }
  for (const { frames, value } of samples) {
    root.v += value
    let node = root
    for (let i = frames.length - 1; i >= 0; i--) {
      const fr = frames[i]
      let ch = node.c.get(fr.fn)
      if (!ch) node.c.set(fr.fn, ch = { n: fr.fn, v: 0, s: 0, f: fr.file, l: new Map(), c: new Map() })
      ch.v += value
      if (fr.line) ch.l.set(fr.line, (ch.l.get(fr.line) ?? 0) + value)
      node = ch
    }
    node.s += value
  }
  const min = root.v * minShare
  const plain = (node) => {
    const kids = [...node.c.values()].sort((a, b) => b.v - a.v), small = kids.filter((k) => k.v < min)
    const c = kids.filter((k) => k.v >= min).map(plain)
    if (small.length) c.push({ n: `${small.length} more under ${100 * minShare}%`, v: small.reduce((t, k) => t + k.v, 0), s: 0, other: true, c: [] })
    const out = { n: node.n, v: node.v, s: node.s, c }
    if (node.f) out.f = node.f
    if (node.l.size) out.l = [...node.l].sort((a, b) => b[1] - a[1]).slice(0, 5)
    return out
  }
  return plain(root)
}

// Who called a function and what it called, each sample once: the caller of its outermost frame, the callee of
// its innermost one ("(itself)": the sample ends in the function). Functions with one name in several files are one here:
// file is the one with the most time, lines are its lines.
export function neighbours(samples, fn) {
  const callers = new Map(), callees = new Map(), files = new Map()
  let total = 0
  for (const { frames, value } of samples) {
    let outer = -1, inner = -1
    frames.forEach((fr, i) => { if (fr.fn === fn) { if (inner < 0) inner = i; outer = i; const f = files.get(fr.file) ?? { v: 0, lines: new Map() }; files.set(fr.file, f); f.v += value; if (fr.line) f.lines.set(fr.line, (f.lines.get(fr.line) ?? 0) + value) } })
    if (outer < 0) continue
    total += value
    const up = frames[outer + 1]?.fn ?? "(root)", down = inner > 0 ? frames[inner - 1].fn : "(itself)"
    callers.set(up, (callers.get(up) ?? 0) + value)
    callees.set(down, (callees.get(down) ?? 0) + value)
  }
  const list = (m) => [...m].sort((a, b) => b[1] - a[1])
  const [file, { lines }] = [...files].sort((a, b) => b[1].v - a[1].v)[0] ?? ["", { lines: new Map() }]
  return { total, file, lines: list(lines), callers: list(callers), callees: list(callees) }
}

// --- Parca HTTP query API ---
const iso = (ms) => new Date(ms).toISOString()
// the step of a series over a range: about 150 points, at least the collector's 10 s
export const stepOf = ([from, to]) => Math.max(10, Math.ceil((to - from) / 150e3 / 10) * 10)
// A client for one Parca server (the Prioby UI uses this too). At most `max` queries at a time; signal(): the
// AbortSignal of the request a query is for (the UI's: the browser went away), or none.
export function parcaClient(server = "http://localhost:7070", token = process.env.PRIOBY_TOKEN, { max = 16, signal = () => null } = {}) {
  const base = (/^https?:\/\//.test(server) ? server : `http://${server}`).replace(/\/$/, "")
  let active = 0
  const waiting = []
  async function get(path, params = {}) {
    const q = new URLSearchParams()
    for (const [k, v] of Object.entries(params)) for (const x of [v].flat()) q.append(k, x)
    const headers = token ? { Authorization: `Bearer ${token}` } : {}
    const s = signal(), sig = s ? AbortSignal.any([s, AbortSignal.timeout(120000)]) : AbortSignal.timeout(120000)
    if (active < max) active++
    else await new Promise((r) => waiting.push(r)) // the slot is handed over by the query that ends
    try {
      sig.throwIfAborted()
      const r = await fetch(`${base}/api${path}?${q}`, { headers, signal: sig })
      const body = await r.json().catch(() => ({}))
      if (r.ok) return body
      if (/no data found|no profiles|not found/i.test(body.message ?? "")) return null
      throw new Error(`${path}: ${r.status} ${body.message ?? ""}`)
    } finally { const next = waiting.shift(); if (next) next(); else active-- }
  }
  // Parca's profile types, kept a minute: the union of its answers (a busy Parca can answer with part of the list), and
  // an empty or failed answer is not kept. With a list in hand, the refresh runs in the background; fresh: wait for
  // one (at most every 5 s), for a type not seen yet.
  const seen = new Map()
  let typesAt = 0, typesRun = null
  async function types(fresh = false) {
    if (Date.now() - typesAt > (fresh ? 5e3 : 60e3)) typesRun ??= get("/profiles/types").then((r) => {
      for (const t of r?.types ?? []) seen.set(typeQuery(t), t)
      if (r?.types?.length) typesAt = Date.now()
    }).finally(() => { typesRun = null })
    const run = typesRun?.catch((e) => { if (!seen.size) throw e }) // with a list in hand, a failed refresh is tried again at the next call
    if (fresh || !seen.size) await run
    return [...seen.values()]
  }
  return {
    get, types,
    async profile(query, [from, to], opts) {
      return fnTotals(await this.pprof(query, [from, to]), opts)
    },
    // the merged profile of a query in a time range, as pprof bytes (null: no data)
    async pprof(query, [from, to]) {
      const r = await get("/profiles/query", { mode: "MODE_MERGE", "merge.query": query, "merge.start": iso(from), "merge.end": iso(to), reportType: "REPORT_TYPE_PPROF" })
      return r?.pprof ? Buffer.from(r.pprof, "base64") : null
    },
    // series of one query, summed by the given labels: [{labels: {name: value}, total, last (ms)}]
    async series(query, [from, to], sumBy, step = `${stepOf([from, to])}s`) {
      const r = await get("/profiles/query_range", { query, start: iso(from), end: iso(to), step, sumBy })
      return (r?.series ?? []).map((s) => ({
        labels: Object.fromEntries((s.labelset?.labels ?? []).map((l) => [l.name, l.value])),
        total: (s.samples ?? []).reduce((t, x) => t + Number(x.value ?? 0), 0),
        last: Math.max(0, ...(s.samples ?? []).map((x) => Date.parse(x.timestamp) || 0)),
        points: (s.samples ?? []).map((x) => [Date.parse(x.timestamp), Number(x.value ?? 0)]),
      }))
    },
    async labelValues(query, range, names) {
      const out = Object.fromEntries(names.map((n) => [n, new Set()]))
      for (const s of await this.series(query, range, names)) for (const [k, v] of Object.entries(s.labels)) out[k]?.add(v)
      return Object.fromEntries(names.map((n) => [n, [...out[n]].sort()]))
    },
  }
}

// --- the comparison ---
export const CPU = "parca_agent:samples:count:cpu:nanoseconds:delta"
// the Bun SDK's JS CPU: the agent cannot name JavaScriptCore's frames, so for those apps it replaces the agent's
// CPU per function (the apps list stays on the agent's, which counts native time and every thread)
export const JS_CPU = "prioby_cpu:samples:count:cpu:nanoseconds:delta"
export const CALLS = "prioby_calls:calls:count:calls:count:delta"
export const WAITS = [ // title, wait type, calls type, extra matcher
  // network: the TCP rounds, Go gRPC calls and Go HTTP requests that got a reply; connects, DNS, failed calls and gRPC
  // stream receives (an idle stream waits as long as it is idle) are their own kinds below
  ["Waits on the database and other services (network)", "prioby_net:net_wait:nanoseconds:calls:count:delta", "prioby_net:calls:count:calls:count:delta", ',phase="",proto=~"^(tcp|unix|grpc|http)$",reply=""'], // anchored: Parca's regular expressions match anywhere in a value (grpc in grpc-stream). The collector puts proto on every call since v1.1.0; Parca's matchers (=~, !~) skip series without the label, so v1.0.0's network data (no proto) is not in this kind
  ["Disk flushes (fsync)", "prioby_fsync:fsync_wait:nanoseconds:calls:count:delta", "prioby_fsync:calls:count:calls:count:delta", ""],
  ["Async database calls (SDK)", "prioby_async:async_wait:nanoseconds:calls:count:delta", "prioby_async:calls:count:calls:count:delta", ',kind="db"'],
  ["Async HTTP calls (SDK)", "prioby_async:async_wait:nanoseconds:calls:count:delta", "prioby_async:calls:count:calls:count:delta", ',kind="http"'],
  ["gRPC calls (SDK)", "prioby_async:async_wait:nanoseconds:calls:count:delta", "prioby_async:calls:count:calls:count:delta", ',kind="grpc"'],
  ["Async file syncs (SDK)", "prioby_async:async_wait:nanoseconds:calls:count:delta", "prioby_async:calls:count:calls:count:delta", ',kind="fs"'], // Node/Bun fsync, fdatasync
  ["Connecting (TCP connect)", "prioby_net:net_wait:nanoseconds:calls:count:delta", "prioby_net:calls:count:calls:count:delta", ',phase="connect",reply=""'],
  ["DNS lookups", "prioby_net:net_wait:nanoseconds:calls:count:delta", "prioby_net:calls:count:calls:count:delta", ',proto="udp",reply=""'],
  ["Calls that failed (no reply, reset, refused)", "prioby_net:net_wait:nanoseconds:calls:count:delta", "prioby_net:calls:count:calls:count:delta", ',reply!=""'],
  ["Waiting for gRPC stream messages", "prioby_net:net_wait:nanoseconds:calls:count:delta", "prioby_net:calls:count:calls:count:delta", ',proto="grpc-stream",reply=""'],
  // the collector's -lock, -fileio and -runq (off by default)
  ["Lock waits", "prioby_lock:lock_wait:nanoseconds:calls:count:delta", "prioby_lock:calls:count:calls:count:delta", ""],
  ["File reads and writes", "prioby_fileio:fileio_wait:nanoseconds:calls:count:delta", "prioby_fileio:calls:count:calls:count:delta", ""],
  ["Waiting for a CPU (run queue)", "prioby_runq:runq_wait:nanoseconds:calls:count:delta", "prioby_runq:calls:count:calls:count:delta", ""],
  // Go only (-chan, -gc): channel waits include idle workers; GC pauses stop every goroutine (one frame per process)
  ["Channel waits (Go)", "prioby_chan:chan_wait:nanoseconds:calls:count:delta", "prioby_chan:calls:count:calls:count:delta", ""],
  ["GC pauses (Go)", "prioby_gc:gc_pause:nanoseconds:pauses:count:delta", "prioby_gc:pauses:count:pauses:count:delta", ""],
  // -in: the time the app took to answer each incoming request, under its handler (a request, not a wait)
  ["Incoming requests", "prioby_in:request_time:nanoseconds:requests:count:delta", "prioby_in:requests:count:requests:count:delta", ""],
]
export const SLOW = "prioby_slow:net_wait:nanoseconds:calls:count:delta" // the 5 slowest calls per process and window
export const esc = (v) => v.replace(/["\\]/g, "\\$&")
export const typeQuery = (t) => `${t.name}:${t.sampleType}:${t.sampleUnit}:${t.periodType}:${t.periodUnit}${t.delta ? ":delta" : ""}`

// One side: what Parca holds for one app (container regex, optional version and Kubernetes namespace) in a time range.
// Without CPU profiles for it, only the side's description comes back (no containerIds).
export async function collect(p, container, version, range, namespace = null) {
  const agentSel = `{container=~"${esc(container)}"${version != null ? `,version="${esc(version)}"` : ""}${namespace ? `,namespace="${esc(namespace)}"` : ""}}`
  const [l, all] = await Promise.all([p.labelValues(CPU + agentSel, range, ["container_id", "version", "container"]), p.types()])
  const side = { from: iso(range[0]), to: iso(range[1]), version: version ?? null, versions: l.version, containers: l.container, containerIds: l.container_id }
  if (!side.containerIds.length) return { side }
  // collector and SDK series carry container_id: select them by the ids the agent saw
  const idSel = (extra = "") => `{container_id=~"${side.containerIds.join("|")}"${extra}}`
  const types = all.filter((t) => t.name === "prioby_memory")
  const queries = { cpu: CPU + agentSel, calls: CALLS + idSel(), slow: SLOW + idSel() }
  if (all.some((t) => t.name === "prioby_cpu")) queries.jsCpu = JS_CPU + idSel()
  for (const [title, waitT, callsT, extra] of WAITS) { queries[title] = waitT + idSel(extra); queries[title + " calls"] = callsT + idSel(extra) }
  for (const t of types) queries["memory " + t.sampleType] = typeQuery(t) + idSel()
  const got = Object.fromEntries(await Promise.all(Object.entries(queries).map(async ([k, q]) => [k, await p.profile(q, range, { skipKernel: /^prioby_(net|fsync|lock|fileio|runq|chan|gc|in):/.test(q) })])))
  side.jsCpu = got.jsCpu?.total > 0
  // prioby_cpu's sender: the Bun SDK (its series carry sdk_version) or the collector's -ruby-cpu (prioby_version only)
  if (side.jsCpu) side.cpuFrom = (await p.labelValues(queries.jsCpu, range, ["sdk_version"])).sdk_version?.length ? "bun-sdk" : "ruby-collector"
  const agent = { cpu: got.cpu, query: queries.cpu } // for compare() when only one side has JS CPU
  if (side.jsCpu) queries.cpu = queries.jsCpu
  delete queries.jsCpu
  return {
    side, queries, agent,
    cpu: side.jsCpu ? got.jsCpu : got.cpu, calls: got.calls,
    waits: Object.fromEntries(WAITS.map(([title]) => [title, { wait: got[title], calls: got[title + " calls"] }])),
    memory: Object.fromEntries(types.map((t) => [t.sampleType, { live: !t.delta, prof: got["memory " + t.sampleType] }])),
  }
}

// kinds whose time includes idle time (a stream or a worker waiting for work): shown, never judged by the gate
export const IDLE = new Set(["Waiting for gRPC stream messages", "Channel waits (Go)"])
// kinds whose time per call follows the host (its disk, its other processes), not the code: a rise is noise. On one
// unchanged build, fsync went 2.2 → 4.0 ms per call between two adjacent 12-minute windows.
export const HOST = new Set(["Disk flushes (fsync)", "Waiting for a CPU (run queue)"])
// Per-function rows of side A against side B, and the gate (failOver: percent, or null for none).
// match: a regular expression, or any object with test(name, file) (the UI's own-files scope).
// Rows leave out the collector's placeholders (MARKER) and Go's method-value wrappers (f-fm, the same time as f);
// unnamed has, per kind, what the rows cannot show: the time in stacks with no named frame and in placeholders.
// The tables keep the top rows; the gate judges every function in scope (out.regressions; out.noise: rises it let pass).
export function compare(A, B, { fns, match, top = 15, failOver = null } = {}) {
  // JS CPU on one side only (an SDK build against one without): both sides on the agent's CPU, the one measure they share
  if (!!A.side.jsCpu !== !!B.side.jsCpu) for (const X of [A, B]) if (X.agent) { X.cpu = X.agent.cpu; X.queries.cpu = X.agent.query; X.side.jsCpu = false }
  const all = (a, b) => fns ?? [...new Set([...Object.keys(a.fns), ...Object.keys(b.fns)])].filter((f) => !MARKER.test(f) && !(f.endsWith("-fm") && (f.slice(0, -3) in a.fns || f.slice(0, -3) in b.fns)) && (!match || match.test(f, a.files?.[f] ?? b.files?.[f] ?? ""))).sort((x, y) => Math.max(a.fns[y] ?? 0, b.fns[y] ?? 0) - Math.max(a.fns[x] ?? 0, b.fns[x] ?? 0))
  const shown = (rows) => fns ? rows : rows.slice(0, top)
  const out = { sides: { a: A.side, b: B.side }, cpu: [], waits: {}, memory: {}, cpuTotalNs: { a: A.cpu.total, b: B.cpu.total }, regressions: [], noise: [] }
  const cpu = { a: A.cpu, b: B.cpu }, calls = { a: A.calls, b: B.calls }, judged = { cpu: [], waits: {} }
  for (const fn of all(cpu.a, cpu.b)) {
    const one = (w) => { const ns = cpu[w].fns[fn] ?? 0, n = calls[w].fns[fn] ?? 0; return { ns, share: cpu[w].total ? ns / cpu[w].total : 0, calls: n, nsPerCall: n ? ns / n : null } }
    const a = one("a"), b = one("b")
    judged.cpu.push({ fn, a, b, deltaPoints: 100 * (b.share - a.share) })
  }
  out.cpu = shown(judged.cpu)
  for (const [title] of WAITS) {
    const wait = { a: A.waits[title].wait, b: B.waits[title].wait }, n = { a: A.waits[title].calls, b: B.waits[title].calls }
    const rows = []
    for (const fn of all(wait.a, wait.b)) {
      const one = (w) => { const ns = wait[w].fns[fn] ?? 0, c = n[w].fns[fn] ?? 0; return { calls: c, ns, nsPerCall: c ? ns / c : null } }
      const a = one("a"), b = one("b")
      if (a.calls || b.calls) rows.push({ fn, a, b })
    }
    judged.waits[title] = rows
    out.waits[title] = shown(rows)
  }
  const cover = (t) => ({ total: t.total, unnamed: t.unnamed ?? 0, runtime: t.runtime ?? 0, notUnwound: Object.entries(t.fns).reduce((s, [f, v]) => s + (MARKER.test(f) ? v : 0), 0) })
  out.unnamed = { cpu: { a: cover(A.cpu), b: cover(B.cpu) }, ...Object.fromEntries(WAITS.map(([t]) => [t, { a: cover(A.waits[t].wait), b: cover(B.waits[t].wait) }])) }
  const none = fnTotals(null)
  for (const type of new Set([...Object.keys(A.memory), ...Object.keys(B.memory)])) {
    const m = { a: A.memory[type]?.prof ?? none, b: B.memory[type]?.prof ?? none }
    // live memory (not a delta) is a series of snapshots: their sum over a window has no meaning, their shares do
    if (m.a.total || m.b.total) out.memory[type] = { live: (A.memory[type] ?? B.memory[type]).live, rows: shown(all(m.a, m.b)).map((fn) => ({ fn, a: m.a.fns[fn] ?? 0, b: m.b.fns[fn] ?? 0, shareA: m.a.total ? (m.a.fns[fn] ?? 0) / m.a.total : 0, shareB: m.b.total ? (m.b.fns[fn] ?? 0) / m.b.total : 0 })) }
  }
  if (failOver == null) return out
  // --- gate ---
  // A row that rose by more than failOver is slower (r.gate "slower"), unless the rise is noise (r.gate "noise"):
  // - the rise past failOver must be at least 3 standard errors of the two sides' counts (on the log of the ratio:
  //   √(1/nA + 1/nB)): CPU samples (19 a second), or calls for a wait (taking a wait's spread as its mean); 6 → 16
  //   samples never counts, 2,000 → 4,000 does; 13 calls of 4 ms against 12 of 10 ms never counts
  // - a wait per call must also grow by at least 1 ms: sub-millisecond waits move with the host's load, not the code
  // - disk flushes and run-queue waits per call (HOST) are always noise
  const rose = (a, b) => a > 0 && b > a * (1 + failOver / 100), sure = (a, b, na, nb) => Math.log(b / a / (1 + failOver / 100)) > 3 * Math.sqrt(1 / na + 1 / nb)
  const hits = { slower: [], noise: [] }
  const ms = (a, b) => `${(a / 1e6).toFixed(2)} → ${(b / 1e6).toFixed(2)} ms per call`
  const judge = (r, kind, a, b, text, why) => {
    if (!rose(a, b)) return
    r.gate = why ? "noise" : "slower"
    hits[r.gate].push({ fn: r.fn, key: [kind, r.a.calls, r.a.ns, r.b.calls, r.b.ns].join(), text: why ? `${text} (${why})` : text })
  }
  for (const r of judged.cpu) {
    const na = Math.max(1, r.a.ns / SAMPLE_NS), nb = Math.max(1, r.b.ns / SAMPLE_NS), few = `${Math.round(na)} → ${Math.round(nb)} CPU samples, too few to tell`
    if (r.a.calls >= 10 && r.b.calls >= 10) judge(r, "cpu", r.a.nsPerCall, r.b.nsPerCall, `CPU ${ms(r.a.nsPerCall, r.b.nsPerCall)}`, !sure(r.a.nsPerCall, r.b.nsPerCall, na, nb) && few)
    else if (!(r.a.calls && r.b.calls) && r.a.share >= 0.01) judge(r, "cpu", r.a.share, r.b.share, `share of the app's CPU ${(100 * r.a.share).toFixed(1)}% → ${(100 * r.b.share).toFixed(1)}%`, !sure(r.a.share, r.b.share, na, nb) && few)
  }
  for (const [title, rows] of Object.entries(judged.waits)) for (const r of rows)
    if (!IDLE.has(title) && r.a.calls >= 10 && r.b.calls >= 10) judge(r, title, r.a.nsPerCall, r.b.nsPerCall, `${title.toLowerCase()} ${ms(r.a.nsPerCall, r.b.nsPerCall)}`,
      HOST.has(title) ? "follows the host's disk or CPU load, not the code" : r.b.nsPerCall - r.a.nsPerCall < MIN_WAIT_NS ? "less than 1 ms more per call"
        : !sure(r.a.nsPerCall, r.b.nsPerCall, r.a.calls, r.b.calls) && `${r.a.calls} → ${r.b.calls} calls, too few to tell`)
  // a caller whose wait is all one callee's has the same calls and time: one line, the callee first (rows are sorted by
  // time, ties in the order of the stack, leaf first)
  for (const k of ["slower", "noise"]) {
    const by = new Map()
    for (const h of hits[k]) by.has(h.key) ? by.get(h.key).push(h) : by.set(h.key, [h])
    out[k === "slower" ? "regressions" : "noise"] = [...by.values()].map(([h, ...also]) => `${h.fn}: ${h.text}${also.length ? `; the same calls also under ${also.map((x) => x.fn).join(", ")}` : ""}`)
  }
  return out
}
// the gate's noise floors: one CPU sample (the agent's and the SDK's 19 Hz) and the smallest wait rise per call judged
export const SAMPLE_NS = 1e9 / 19, MIN_WAIT_NS = 1e6

// The command line: --name value or --name=value, each name known; anything else is an error (exit 2), so a typo never
// turns the gate off. --help prints the usage at the top of this file.
const OPTIONS = ["container", "namespace", "a", "b", "since", "fn", "match", "top", "parca", "out", "fail-over"]
export function parseArgs(argv) {
  const o = {}
  for (let i = 0; i < argv.length; i++) {
    const [, k, v] = /^--([\w-]+)(?:=(.*))?$/s.exec(argv[i]) ?? []
    if (!OPTIONS.includes(k)) throw new Error(`unknown option ${argv[i]} (see --help)`)
    o[k] = v ?? argv[++i]
    if (o[k] == null || (v == null && o[k].startsWith("--"))) throw new Error(`--${k} needs a value`)
  }
  for (const k of ["container", "a", "b"]) if (!o[k]) throw new Error(`--${k} is required (see --help)`)
  if (o["fail-over"] != null) {
    if (!/^\d+(\.\d+)?%?$/.test(o["fail-over"])) throw new Error(`--fail-over ${o["fail-over"]}: want a percentage, e.g. 25`)
    o["fail-over"] = parseFloat(o["fail-over"])
  }
  if (o.top != null && !/^[1-9]\d*$/.test(o.top)) throw new Error(`--top ${o.top}: want a number of rows, e.g. 15`)
  return o
}

// --fn: names, separated by commas outside brackets: app.get("/orders", ...) is one
export const fnNames = (s) => { let open = 0; return [...s].reduce((out, c) => { open += c === "(" ? 1 : c === ")" ? -1 : 0; c === "," && open <= 0 ? out.push("") : out[out.length - 1] += c; return out }, [""]).map((x) => x.trim()).filter(Boolean) }
// what was asked for but is in no profile of either side: a gate on it would pass whatever happens
export function noData(sides, { fns, match }) {
  const all = sides.flatMap((X) => [X.cpu, X.calls, ...Object.values(X.waits).flatMap((w) => [w.wait, w.calls]), ...Object.values(X.memory).map((m) => m.prof)])
  const missing = (fns ?? []).filter((f) => !all.some((t) => Object.hasOwn(t.fns, f)))
  if (missing.length) return `--fn: no data on either side for ${missing.join(", ")}`
  return match && !all.some((t) => Object.keys(t.fns).some((f) => match.test(f, t.files?.[f]))) ? `--match: no function matches ${match.source}` : null
}
// a function's name in the Markdown report, which a pull request shows: <anonymous>, _ and * stay as they are; cell: in a table
const code = (s) => s.includes("`") ? `\`\` ${s} \`\`` : `\`${s}\``, cell = (s) => code(s).replaceAll("|", "\\|")

async function main() {
  const argv = process.argv.slice(2)
  if (argv.includes("--help") || argv.includes("-h")) {
    const src = readFileSync(fileURLToPath(import.meta.url), "utf8")
    console.log(src.slice(src.indexOf("// usage:"), src.indexOf("// Needs the agent's")).replace(/^\/\/ ?/gm, "").trimEnd())
    process.exit(0)
  }
  let o
  try { o = parseArgs(argv) } catch (e) { console.error(e.message); process.exit(2) }
  const arg = (k, d) => o[k] ?? d
  const CONTAINER = arg("container"), NS = arg("namespace", null), TOP = Number(arg("top", 15)), FNS = arg("fn") && fnNames(arg("fn"))
  const MATCH = arg("match") === OWN_FILES.source ? OWN_FILES : arg("match") ? matcher(arg("match")) : null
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
  const failOver = arg("fail-over", null)
  const p = parcaClient(arg("parca", "localhost:7070"))
  const got = {}
  for (const w of ["a", "b"]) {
    got[w] = await collect(p, CONTAINER, S[w].version, S[w].range, NS)
    if (!got[w].side.containerIds.length) {
      console.error(`side ${w.toUpperCase()}: no CPU profiles for container=~"${CONTAINER}"${S[w].version != null ? ` version="${S[w].version}"` : ""}${NS ? ` namespace="${NS}"` : ""} between ${got[w].side.from} and ${got[w].side.to}. Check the name and version in Parca (labels container, version), or widen --since.`)
      process.exit(2)
    }
  }
  if (S.a.version == null && S.b.version == null && S.a.range[1] + 10e3 > S.b.range[0] && S.b.range[1] + 10e3 > S.a.range[0])
    console.error("note: the two windows are less than 10 s apart; prioby writes every 10 s, so one window may count the other's calls")
  const nothing = noData([got.a, got.b], { fns: FNS, match: MATCH })
  if (nothing) { console.error(`${nothing}. Copy the name from the page or from a report without --fn and --match, or widen --since.`); process.exit(2) }
  const out = { container: CONTAINER, namespace: NS, ...compare(got.a, got.b, { fns: FNS, match: MATCH, top: TOP, failOver }) }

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
  const js = out.sides.a.jsCpu, ruby = out.sides.a.cpuFrom === "ruby-collector" // compare() puts both sides on the same CPU
  md.push("", `## ${js ? (ruby ? "Ruby CPU per function (Prioby collector -ruby-cpu" : "JS CPU per function (Bun SDK") : "CPU per function (stock agent"}${counted ? "; calls from prioby -calls" : ""}). App ${js ? (ruby ? "Ruby " : "JS ") : ""}CPU: ${arrow(out.cpuTotalNs.a, out.cpuTotalNs.b, ms)} ms`, "",
    `| function | CPU ms (A → B) | share of app CPU (A → B) | change, points |${counted ? " calls (A → B) | CPU µs per call (A → B) |" : ""}`, `|---|---|---|---|${counted ? "---|---|" : ""}`,
    ...out.cpu.map((r) => `| ${cell(r.fn)} | ${arrow(r.a.ns, r.b.ns, ms)} | ${arrow(r.a.share, r.b.share, pct)} | ${r.deltaPoints >= 0 ? "+" : ""}${r.deltaPoints.toFixed(1)} |` +
      (counted ? ` ${r.a.calls} → ${r.b.calls} | ${arrow(r.a.nsPerCall, r.b.nsPerCall, perCall)} |` : "")))
  for (const [title, rows] of Object.entries(out.waits)) {
    if (!rows.length) continue
    md.push("", `## ${title}`, "", "| function | calls (A → B) | wait ms (A → B) | ms per call (A → B) |", "|---|---|---|---|",
      ...rows.map((r) => `| ${cell(r.fn)} | ${r.a.calls} → ${r.b.calls} | ${arrow(r.a.ns, r.b.ns, ms)} | ${arrow(r.a.nsPerCall, r.b.nsPerCall, (v) => (v == null ? "—" : (v / 1e6).toFixed(2)))} |`))
  }
  const empty = Object.entries(out.waits).filter(([, r]) => !r.length).map(([t]) => t.toLowerCase())
  if (empty.length) md.push("", `No data in either side: ${empty.join("; ")}.`)
  for (const [type, { live, rows }] of Object.entries(out.memory))
    md.push("", type === "window_inuse_space" ? "## Memory from sampled 0.2 s windows (Python/Ruby SDK), share per function" : live ? "## Live memory (SDK), share per function" : `## Memory allocated (SDK, ${type})`, "",
      live ? "| function | share of live memory (A → B) |" : "| function | MiB allocated (A → B) | share (A → B) |", live ? "|---|---|" : "|---|---|---|",
      ...rows.map((r) => live ? `| ${cell(r.fn)} | ${arrow(r.shareA, r.shareB, pct)} |` : `| ${cell(r.fn)} | ${arrow(r.a, r.b, (v) => (v / 2 ** 20).toFixed(1))} | ${arrow(r.shareA, r.shareB, pct)} |`))
  if (failOver != null) {
    md.push("", `## Gate: more than ${failOver}% worse`, "", out.regressions.length ? out.regressions.map((r) => `- ${code(r)}`).join("\n") : "Nothing rose by more than that.", "",
      "Every function in scope is judged, not only the rows above. Not judged: rows with fewer than 10 calls on a side, CPU rows without call counts under 1% of the app's CPU, gRPC stream and Go channel waits (idle time); disk flush and run-queue times per call are the host's, not the code's.")
    if (out.noise.length) md.push("", "Rose by more than that, but within noise (not counted):", "", out.noise.slice(0, 10).map((r) => `- ${code(r)}`).join("\n") + (out.noise.length > 10 ? `\n- and ${out.noise.length - 10} more (the JSON report has them all)` : ""))
  }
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

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch((e) => { console.error(e.message); process.exit(2) })
