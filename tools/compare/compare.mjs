#!/usr/bin/env node
// Compare one app before and after a change (two builds, or two time windows), per function, and say if it got slower:
//   CPU (collector):   CPU time, share of the app's CPU; with the collector's -calls (prioby_calls) also calls and
//                      CPU per call
//   waits (collector): database and other services (prioby_net), disk flushes (prioby_fsync): calls, time,
//                      time per call
//   SDKs:              async database and HTTP waits (prioby_async), memory (prioby_memory), when an app sends them
// Needs only Node 20.3 or newer (AbortSignal.any): no packages. Reads Parca's HTTP query API.
//
// usage: node compare.mjs --container <name> --a <side> --b <side> [options]
//   <side>        version=<v>      the app's build, by its version label (searched in the last --since)
//                 <from>/<to>      a time window: 60m/30m (minutes ago), 30m/now, ISO times (2026-12-16T14:46:40Z)
//                                  or epoch ms
//   --container   the app's name as the page's Apps list shows it: the whole name (a container's; in Kubernetes the
//                 workload's too where it differs: orders/app), or a regular expression for it that takes several
//                 (replicas: 'shop-.*')
//   --namespace   only this Kubernetes namespace (the same container name in staging and prod)
//   --since       how far back version sides look (default 1h; s, m, h, d)
//   --fail-over N exit 1 if a function takes more than N percent longer for the same work (time per call, CPU, lock
//                 waits), makes half more calls for it (three times as many when it is not sure of the traffic), or fails twice as often; 25 needs no tuning (25% works too).
//                 Without it: the same report, judged at 25, and exit 0 (2 when Parca has nothing at all of a side)
//   --match re    judge and show only the functions whose name matches this regular expression, e.g. '^main\.' (Go), or
//                 own-files (the app's own JavaScript, TypeScript, Python and Ruby files). Seldom needed: without it
//                 the whole app is judged, and the tables show its own code
//   --fn a,b      the same for exact function names, as the report shows them
//   --top         rows per table (default 15); every function is judged, not only these
//   --parca       Parca server (default http://localhost:7070); env PRIOBY_TOKEN is sent as a bearer token
//   --out         folder for the Markdown and JSON reports (default results)
//   --help        this text
// Each side is cut into ten parts of equal work. A function is slower when nearly every part of B is more than N percent
// above nearly every part of A; one slow minute or a few very slow calls fail nothing.
// Exit codes: 0 nothing got slower, 1 something did, 2 could not compare (a side without data or with too little, sides
// measured by two versions of Prioby, a bad option); it says why.
// With a Parca agent of your own: it needs the relabel rules of deploy/parca-agent.yaml (container, container_id, version).
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { gunzipSync } from "node:zlib"
import { fileURLToPath } from "node:url"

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
const JS_GENERIC = /\.\.\.\)|^(?:<anonymous> in .*|inside .*|\(module\)|fetch|GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/
const keyed = (f) => f.file && (GENERIC.test(f.fn) || (JS.test(f.file) && JS_GENERIC.test(f.fn))) ? { ...f, fn: `${f.fn} (${f.file.split("/").filter(Boolean).slice(-3).join("/")})` } : f
// match=own-files: the app's own JavaScript, TypeScript, Python and Ruby files, not dependencies or the runtime (by the
// frame's file; used as a pattern with test(fn, file)). The page and this CLI judge the same functions with it. The bare
// names at the end of DEP are Python's frozen modules: the profiler gives <frozen runpy> as runpy.py, with no folder.
export const SRC = /\.(?:[cm]?[jt]sx?|py|rb)$|^\/\$bunfs\//, DEP = /node_modules\/|\/prioby\/(?:index\.cjs|prioby\.rb|prioby\/)|site-packages\/|dist-packages\/|\/gems\/|\/lib\/(?:python\d|ruby\/)|^(?:node|internal|bun):|^(?:<frozen .*|(?:_bootstrap|_bootstrap_external|zipimport|runpy|abc|codecs|io|_collections_abc|_sitebuiltins|genericpath|posixpath|os|site|stat)\.py)$/
export const OWN_FILES = { source: "own-files", test: (fn, file) => SRC.test(file ?? "") && !DEP.test(file) }
// A pattern typed for function names: a regular expression, or the plain text of a name, which may read as one: app.get("/orders", ...)
export const matcher = (s) => {
  const re = new RegExp(s), seen = new Map() // a name is on many stacks: matched once
  return { source: s, test: (fn) => { let hit = seen.get(fn); if (hit === undefined) seen.set(fn, hit = re.test(fn) || fn.includes(s)); return hit } }
}
// the collector's placeholders for a wait with no stack, not functions (docs/numbers.md)
export const MARKER = /^\[(?:not unwound|counted elsewhere)\]$/
// libc and the C runtime under the app's code (file "?" or none: no line info): DNS lookups, sockets, epoll, threads,
// futexes, sleeps. Never a row: a stack named only by these is counted apart (runtime), like the placeholders.
const LIBC_NAME = /^(?:__libc_\w+|__GI_\w+|__res_\w+|_nss_\w+|__nss_\w+|getaddrinfo|gethostbyname\w*|epoll_p?wait\w*|(?:__)?pthread_\w+|__futex\w*|__lll_\w+|(?:__)?syscall\w*|start_thread|(?:__)?clone3?|thread_start|(?:__)?(?:clock_)?nanosleep\w*|(?:__)?(?:read|write|recv|recvfrom|recvmsg|send|sendto|sendmsg|poll|ppoll|select|accept4?|connect|fsync|fdatasync|close|pread64|pwrite64|readv|writev)(?:_nocancel)?)$/
export const libc = (fr) => !fr.address && (!fr.file || fr.file === "?") && LIBC_NAME.test(fr.fn)

// Every sample with its stack, leaf first: one frame per line of each location (inlined functions included),
// with its source file and line. A location the server could not name becomes its address; the collector gives native code
// that no symbol covers the name of its file, [libc.so.6] with source "?": no function either.
export function parseProfile(gz) {
  const b = gz[0] === 0x1f && gz[1] === 0x8b ? gunzipSync(gz) : gz
  const strings = [], funcs = new Map(), locs = new Map(), samples = []
  for (const [f, w, v] of fields(b)) {
    if (f === 2) { // Sample: 1 location_id, 2 value, 3 label (1 key, 2 str), the labels a merge was grouped by
      const s = { locs: [], value: 0, labels: [] }
      for (const [sf, sw, sv] of fields(v)) { if (sf === 1) s.locs.push(...ints(sw, sv)); else if (sf === 2 && !s.set) { s.value = ints(sw, sv)[0]; s.set = true } else if (sf === 3) s.labels.push(Object.fromEntries(fields(sv).map(([lf, , lv]) => [lf, lv]))) }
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
  const seen = new Map(), frames = (l) => { // each location's frames once: its stacks share them
    if (!seen.has(l)) seen.set(l, named(l).map(keyed))
    return seen.get(l)
  }
  const named = (l) => {
    const loc = locs.get(l)
    if (!loc) return []
    // Parca sends an inlined location's lines caller first (the pprof spec says the caller is last): reversed here,
    // so the stack stays leaf first. Seen on Parca v0.30 for Go (computeTotals ← math.Mod) and libuv (uv__writev).
    // "?" is its name for an inlined function it could not name: no function, its time stays with the caller.
    const lines = loc.lines.slice().reverse().map(([fid, line]) => { const [n, f] = funcs.get(fid) ?? [0, 0]; return strings[n] && strings[n] !== "?" ? { fn: strings[n], file: strings[f] ?? "", line, ...(strings[f] === "?" && /^\[.+\]$/.test(strings[n]) && { address: true }) } : null }).filter(Boolean)
    return lines.length ? lines : [{ fn: `0x${loc.address.toString(16)}`, file: "", line: 0, address: true }]
  }
  return samples.map((s) => ({ value: s.value, frames: s.locs.flatMap(frames), ...(s.labels.length ? { labels: Object.fromEntries(s.labels.map((l) => [strings[l[1]], strings[l[2]]])) } : {}) }))
}

// Per function: the value of the samples whose stack holds it, each sample once (inlined functions included: every
// line of a location counts). Also the profile total.
// skipKernel: the kernel's functions (file vmlinux) are never the app's code, so they are no rows. bare: up to v1.2.1 they had no
// file in Prioby's wait stacks, which start (leaf first) with them; a stack with nothing else keeps those.
// unnamed: the value of the samples with no named frame (only addresses: JIT code, a binary with no symbols);
// runtime: of the samples named only by libc frames (getaddrinfo, epoll_wait, pthread_*), which are never rows
// runc: of Docker starting the container, a health check or a docker exec in it, which the collector writes as [runc]
// gz null: no data
export const fnTotals = (gz, opts) => totals(gz ? parseProfile(gz) : [], opts)
function totals(samples, { skipKernel = false, bare = false } = {}) {
  const fns = Object.create(null), files = Object.create(null) // a function may be called toString or constructor
  let total = 0, unnamed = 0, runtime = 0, runc = 0
  for (const s of samples) {
    total += s.value
    const names = new Set(), i = bare ? s.frames.findIndex((f) => (f.file && f.file !== "vmlinux") || f.address) : 0
    let lib = false
    for (const fr of i > 0 ? s.frames.slice(i) : s.frames) if (libc(fr)) lib = true; else if (!fr.address && !(skipKernel && fr.file === "vmlinux")) { names.add(fr.fn); if (fr.file) files[fr.fn] = fr.file }
    for (const n of names) fns[n] = (fns[n] ?? 0) + s.value
    if (names.size) continue
    if (lib) runtime += s.value; else if (s.frames[0]?.fn === "[runc]") runc += s.value; else unnamed += s.value
  }
  return { total, fns, files, unnamed, runtime, runc }
}

// The flame graph: a tree from the root, children merged by function name, each node with its total, its own
// (self) value, its file and its busiest lines. Children under minShare of the total are merged into one node
// that says how many it holds; they are never opened, so the memory follows what is drawn and not the number of different stacks.
export function flameTree(samples, minShare = 0.001) {
  const value = (list) => list.reduce((t, s) => t + s.value, 0), min = value(samples) * minShare
  const node = (n, through, depth) => { // through: the samples whose stack has it, as its depth-th frame from the root
    const kids = new Map(), lines = new Map(), at = ({ frames }, d) => frames[frames.length - d], file = at(through[0] ?? { frames: [] }, depth)?.file
    let self = 0
    for (const s of through) {
      const line = at(s, depth)?.line, below = at(s, depth + 1)
      if (line) lines.set(line, (lines.get(line) ?? 0) + s.value)
      if (!below) self += s.value
      else if (kids.has(below.fn)) kids.get(below.fn).push(s)
      else kids.set(below.fn, [s])
    }
    const sized = [...kids].map(([fn, list]) => ({ fn, list, v: value(list) })).sort((a, b) => b.v - a.v), small = sized.filter((k) => k.v < min), c = []
    for (const k of sized) if (k.v >= min) c.push(node(k.fn, k.list, depth + 1))
    if (small.length) c.push({ n: `${small.length} more under ${100 * minShare}%`, v: small.reduce((t, k) => t + k.v, 0), s: 0, other: true, c: [] })
    return { n, v: value(through), s: self, c, ...(file && { f: file }), ...(lines.size && { l: [...lines].sort((a, b) => b[1] - a[1]).slice(0, 5) }) }
  }
  return node("all", samples, 0)
}

// the next function up or down a stack, past code without a name (Alpine's C library, a stripped one); the kernel below such code is none
const next = (frames, from, d) => { let i = from + d; while (frames[i]?.address) i += d; return i !== from + d && frames[i]?.file === "vmlinux" ? undefined : frames[i]?.fn }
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
    const up = next(frames, outer, 1) ?? "(root)", down = next(frames, inner, -1) ?? "(itself)"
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
export function parcaClient(server = "http://localhost:7070", token = process.env.PRIOBY_TOKEN, { max = 4, signal = () => null, later = () => false } = {}) {
  const base = (/^https?:\/\//.test(server) ? server : `http://${server}`).replace(/\/$/, "")
  let active = 0
  const waiting = [], last = [] // last: a background job's queries, after every reader's
  async function get(path, params = {}) {
    const q = new URLSearchParams()
    for (const [k, v] of Object.entries(params)) for (const x of [v].flat()) q.append(k, x)
    const headers = token ? { Authorization: `Bearer ${token}` } : {}
    if (active < max) active++
    else await new Promise((r) => (later() ? last : waiting).push(r)) // the slot is handed over by the query that ends
    try {
      const s = signal(), limit = AbortSignal.timeout(120000), sig = s ? AbortSignal.any([s, limit]) : limit // from here on: a gate's queries wait minutes for their slot
      sig.throwIfAborted()
      // a long list of containers goes as a form: a proxy may refuse an address over 8 KB, and Parca's gateway takes both
      // (before Parca 0.30 only under exactly this type; fetch's own names the charset too)
      const r = await (`${q}`.length > 4e3 ? fetch(`${base}/api${path}`, { method: "POST", body: `${q}`, headers: { ...headers, "Content-Type": "application/x-www-form-urlencoded" }, signal: sig }) : fetch(`${base}/api${path}?${q}`, { headers, signal: sig }))
      const text = await r.text()
      // no series for a query: Parca's API says NotFound, and its web server answers that with its own page and a 200
      if (r.ok && r.headers.get("grpc-metadata-content-type") && text.startsWith("<")) return null
      let body = {}
      // any other 200 that is no JSON has broken off, or is a login page. Read as "no data", it would pass a gate
      try { body = JSON.parse(text) } catch (e) { if (r.ok) throw new Error(`${path}: the answer is no complete JSON (${e.message}). It broke off, or this is not Parca's address`) }
      if (r.ok) return body
      if (/no data found|no profiles|not found/i.test(body.message ?? "")) return null
      throw new Error(`${path}: ${r.status} ${body.message ?? (r.status === 401 || r.status === 403 ? "PRIOBY_TOKEN is missing or wrong" : "")}`)
    } finally { const next = waiting.shift() ?? last.shift(); if (next) next(); else active-- }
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
    // the merged profile of a query in a time range, as pprof bytes (null: no data); by: labels to keep on its samples
    async pprof(query, [from, to], by = []) {
      const r = await get("/profiles/query", { mode: "MODE_MERGE", "merge.query": query, "merge.start": iso(from), "merge.end": iso(to), reportType: "REPORT_TYPE_PPROF", "groupBy.fields": by.map((l) => `labels.${l}`) })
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
export const WAITS = [ // title, wait type, calls type, extra matcher, what one call is
  // network: the TCP rounds, Go gRPC calls and Go HTTP requests that got a reply; connects, DNS, failed calls and gRPC
  // stream receives (an idle stream waits as long as it is idle) are their own kinds below
  ["Waits on the database and other services (network)", "prioby_net:net_wait:nanoseconds:calls:count:delta", "prioby_net:calls:count:calls:count:delta", ',phase="",proto=~"^(tcp|unix|grpc|http)$",reply=""', "network call"], // anchored: Parca's regular expressions match anywhere in a value (grpc in grpc-stream). The collector puts proto on every call since v1.1.0; Parca's matchers (=~, !~) skip series without the label, so v1.0.0's network data (no proto) is not in this kind
  ["Disk flushes (fsync)", "prioby_fsync:fsync_wait:nanoseconds:calls:count:delta", "prioby_fsync:calls:count:calls:count:delta", "", "disk flush"],
  ["Async database calls (SDK)", "prioby_async:async_wait:nanoseconds:calls:count:delta", "prioby_async:calls:count:calls:count:delta", ',kind="db"', "database call"],
  ["Async HTTP calls (SDK)", "prioby_async:async_wait:nanoseconds:calls:count:delta", "prioby_async:calls:count:calls:count:delta", ',kind="http"', "HTTP call"],
  ["gRPC calls (SDK)", "prioby_async:async_wait:nanoseconds:calls:count:delta", "prioby_async:calls:count:calls:count:delta", ',kind="grpc"', "gRPC call"],
  ["Async file syncs (SDK)", "prioby_async:async_wait:nanoseconds:calls:count:delta", "prioby_async:calls:count:calls:count:delta", ',kind="fs"', "file sync"], // Node/Bun fsync, fdatasync
  ["Connecting (TCP connect)", "prioby_net:net_wait:nanoseconds:calls:count:delta", "prioby_net:calls:count:calls:count:delta", ',phase="connect",reply=""', "connect"],
  ["DNS lookups", "prioby_net:net_wait:nanoseconds:calls:count:delta", "prioby_net:calls:count:calls:count:delta", ',proto="udp",reply=""', "DNS lookup"],
  ["Calls that failed (no reply, reset, refused)", "prioby_net:net_wait:nanoseconds:calls:count:delta", "prioby_net:calls:count:calls:count:delta", ',reply!=""', "failed call"],
  ["Waiting for gRPC stream messages", "prioby_net:net_wait:nanoseconds:calls:count:delta", "prioby_net:calls:count:calls:count:delta", ',proto="grpc-stream",reply=""', "stream message"],
  // the collector's -lock, -fileio and -runq (off by default)
  ["Lock waits", "prioby_lock:lock_wait:nanoseconds:calls:count:delta", "prioby_lock:calls:count:calls:count:delta", "", "lock wait"],
  ["File reads and writes", "prioby_fileio:fileio_wait:nanoseconds:calls:count:delta", "prioby_fileio:calls:count:calls:count:delta", "", "file read or write"],
  ["Waiting for a CPU (run queue)", "prioby_runq:runq_wait:nanoseconds:calls:count:delta", "prioby_runq:calls:count:calls:count:delta", "", "wait for a CPU"],
  // Go only (-chan, -gc): channel waits include idle workers; GC pauses stop every goroutine (one frame per process)
  ["Channel waits (Go)", "prioby_chan:chan_wait:nanoseconds:calls:count:delta", "prioby_chan:calls:count:calls:count:delta", "", "channel wait"],
  ["GC pauses (Go)", "prioby_gc:gc_pause:nanoseconds:pauses:count:delta", "prioby_gc:pauses:count:pauses:count:delta", "", "GC pause"],
  // -in: the time the app took to answer each incoming request, under its handler (a request, not a wait)
  ["Incoming requests", "prioby_in:request_time:nanoseconds:requests:count:delta", "prioby_in:requests:count:requests:count:delta", "", "request"],
]
export const SLOW = "prioby_slow:net_wait:nanoseconds:calls:count:delta" // the 5 slowest calls per process and window
export const esc = (v) => v.replace(/["\\]/g, "\\$&")
export const typeQuery = (t) => `${t.name}:${t.sampleType}:${t.sampleUnit}:${t.periodType}:${t.periodUnit}${t.delta ? ":delta" : ""}`
const uniq = (xs) => [...new Set(xs.filter(Boolean))].sort(), sum = (xs) => xs.reduce((t, x) => t + x, 0)
const anyOf = (xs) => esc(`^(?:${xs.map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})$`)

// An app's name, as the page lists it. In Kubernetes many containers are called app or web, so there it is the workload's
// (Deployment, StatefulSet ...) and the container's name, unless they are the same: orders/app, billing/app, shop.
export const appName = ({ workload, container }) => workload && workload !== container ? `${workload}/${container}` : container
// The containers of the app a pattern names, out of the series of a query. A container's name alone does too, for the one app that has it.
function pick(series, app) {
  const re = new RegExp(`^(?:${app})$`), all = series.filter((s) => s.labels.container), named = all.filter((s) => re.test(appName(s.labels)))
  return named.length ? named : all.filter((s) => re.test(s.labels.container))
}
// the name that a pattern without wildcards is
const plainName = (app) => /^(?:[^\\.*+?^${}()|[\]]|\\\W)*$/.test(app) ? app.replace(/\\(.)/g, "$1") : null

// One side: what Parca holds for one app (its name as a regular expression, optional version and Kubernetes namespace) in a
// time range. Without CPU profiles for it, only the side's description comes back (no containerIds).
// n: for the gate, the same data in n parts of time (parts, and idle: the time before and after them); without it, one
// merge per table.
export async function collect(p, app, version, range, namespace = null, n = 0) {
  const only = [version != null && `version="${esc(version)}"`, namespace && `namespace="${esc(namespace)}"`].filter(Boolean)
  const name = plainName(app), [container, workload] = name?.split("/").reverse() ?? [] // Parca picks one name; a pattern of names is matched here
  const by = [container && `container="${esc(container)}"`, workload && `workload="${esc(workload)}"`, ...only].filter(Boolean)
  const [rows, all] = await Promise.all([p.series(`${CPU}{${by.join(",")}}`, range, ["container_id", "version", "container", "workload", "pod", "namespace", "node", "prioby_version"]), p.types()])
  const seen = pick(rows, app), values = (name) => uniq(seen.map((s) => s.labels[name])), apps = uniq(seen.map((s) => appName(s.labels)))
  if (name && apps.length > 1) throw Object.assign(new Error(`${name} is the name of a container in several apps: ${apps.join(", ")}. Give one of these names`), { noData: true })
  const agentSel = `{${(name && seen.length === rows.length ? by : [`container_id=~"${anyOf(values("container_id"))}"`, ...only]).join(",")}}`
  const side = { from: iso(range[0]), to: iso(range[1]), version: version ?? null, versions: values("version"), containers: apps, containerIds: values("container_id"), nodes: values("node"), cpuBy: uniq(seen.map((s) => s.labels.prioby_version ? `Prioby ${s.labels.prioby_version}` : "the Parca agent")) }
  if (!side.containerIds.length) return { side }
  // collector and SDK series carry container_id: select them by the ids the agent saw. In a Kubernetes pod on cgroup v2
  // an app cannot see its container id: its SDK sends pod, container and, when it can read it, namespace instead
  const pods = values("pod"), podSel = `container_id="",pod=~"${anyOf(pods)}",container=~"${anyOf(values("container"))}"`
  const byPod = Object.fromEntries(await Promise.all(["prioby_async", "prioby_memory", "prioby_cpu"].map(async (name) => {
    const t = pods.length && all.find((x) => x.name === name)
    const spaces = t ? (await p.series(`${typeQuery(t)}{${podSel}}`, range, ["namespace"])).map((s) => s.labels.namespace ?? "") : [], ours = uniq(spaces).filter((x) => values("namespace").includes(x))
    return [name, ours.length ? `${podSel},namespace=~"${anyOf(ours)}"` : spaces.includes("") ? `${podSel},namespace=""` : null]
  })))
  const asked = range, long = stepOf(range) * 1e3, ranOf = (s) => [Math.min(...s.points.map(([t]) => t)), s.last + long] // when a container ran
  // a StatefulSet's pod keeps its name from build to build, and that is all its SDK's data says: this side then is the
  // time in which its pods ran no other build, the latest such time (after a rollback, the time since). cut: say so
  if (version != null && Object.values(byPod).some(Boolean)) {
    const step = stepIn(range, pods.length), start = (s) => Math.min(...s.points.map(([t]) => t))
    const runs = await p.series(`${CPU}{pod=~"${anyOf(pods)}",container=~"${anyOf(values("container"))}"}`, range, ["container_id", "version", "container", "pod", "namespace"], `${step}s`)
    for (const s of runs) if (s.labels.version !== version) {
      const ours = runs.filter((x) => x.labels.version === version && ["container", "pod", "namespace"].every((k) => x.labels[k] === s.labels[k]))
      if (ours.length) range = ours.every((x) => start(x) < start(s)) ? [range[0], Math.min(range[1], start(s) - 1)] : [Math.max(range[0], s.last + step * 1e3), range[1]]
    }
    if (range[0] >= range[1]) throw Object.assign(new Error(`version ${version} of ${apps.join(", ")} never ran alone in its pods: a StatefulSet's pods keep their names from build to build, and the SDK's data names only the pod, so nothing tells which calls were this version's`), { noData: true })
    if (range !== asked) Object.assign(side, { from: iso(range[0]), to: iso(range[1]), cut: true })
  }
  const sel = (type, extra = "") => `${type}{${byPod[type.split(":")[0]] ?? `container_id=~"${anyOf(side.containerIds)}"`}${extra}}`
  const types = all.filter((t) => t.name === "prioby_memory")
  const queries = { cpu: CPU + agentSel, calls: sel(CALLS), slow: sel(SLOW) }
  if (all.some((t) => t.name === "prioby_cpu")) queries.jsCpu = sel(JS_CPU)
  for (const [title, waitT, callsT, extra] of WAITS) { queries[title] = sel(waitT, extra); queries[title + " calls"] = sel(callsT, extra) }
  for (const t of types) queries["memory " + t.sampleType] = sel(typeQuery(t))
  const parts = n ? await inParts(p, { cpu: queries.cpu, sel, ran: seen.map(ranOf), range, n }) : null, busy = parts?.filter((x) => !x.idle)
  if (busy?.length) Object.assign(side, { from: iso(busy[0].from), to: iso(busy.at(-1).to + 1) }) // the time compared: a build ran in a part of --since, and Parca may hold less
  // slow is the page's own query (its list of slowest calls), no table here
  const got = Object.fromEntries(await Promise.all(Object.entries(queries).filter(([k]) => k !== "slow").map(async ([k, q]) => {
    const opts = { skipKernel: true, bare: /^prioby_(net|fsync|lock|fileio|runq|chan|gc|in):/.test(q) }
    return [k, parts && !SHOWN.test(q) ? totals(parts.flatMap((x) => x[k] ?? []), opts) : await p.profile(q, range, opts)]
  })))
  side.jsCpu = got.jsCpu?.total > 0
  // prioby_cpu's sender: the Bun SDK (its series carry sdk_version) or the collector's -ruby-cpu (prioby_version only)
  if (side.jsCpu) side.cpuFrom = (await p.labelValues(queries.jsCpu, range, ["sdk_version"])).sdk_version?.length ? "bun-sdk" : "ruby-collector"
  const agent = { cpu: got.cpu, query: queries.cpu } // for compare() when only one side has JS CPU
  if (side.jsCpu) queries.cpu = queries.jsCpu
  delete queries.jsCpu
  return {
    side, queries, agent, parts: busy, idle: parts?.filter((x) => x.idle),
    cpu: side.jsCpu ? got.jsCpu : got.cpu, calls: got.calls,
    waits: Object.fromEntries(WAITS.map(([title]) => [title, { wait: got[title], calls: got[title + " calls"] }])),
    memory: Object.fromEntries(types.map((t) => [t.sampleType, { live: !t.delta, prof: got["memory " + t.sampleType] }])),
  }
}

// The gate's parts: a side's time, cut so that each part holds the same amount of work (calls; CPU for an app that makes
// none). A load test of two minutes is ten parts, the idle hour after it none (idle: only in the tables' totals). One
// merge per type and part: the labels that tell a type's kinds apart come with the samples.
const SHOWN = /^prioby_(?:memory|runq|chan|gc):/ // types that are never judged: no parts, one merge for the tables
const WINDOW = 10, MIN_WORK = 50, WORK_TYPES = /^prioby_(?:net|async|fsync|fileio|in|calls):(?:calls|requests):/ // the agent and the collector write every 10 s
const LABELS = ["phase", "proto", "reply", "dport", "kind", "operation", "route", "status", "prioby_version", "sdk_version"]
// a finer step than stepOf's: at most 17,280 points, in n series together
const stepIn = ([from, to], n = 1) => Math.max(1, Math.ceil((to - from) * n / 1.728e8)) * WINDOW
const matches = (extra) => { const ms = [...extra.matchAll(/(\w+)(=~|!=|=)"([^"]*)"/g)]; return (l) => ms.every(([, k, op, v]) => op === "=~" ? k in l && new RegExp(v).test(l[k]) : ((l[k] ?? "") === v) === (op === "=")) }
export function cut(points, n, step = WINDOW * 1e3) {
  const by = new Map(), out = []
  for (const [t, v] of points) if (v > 0) by.set(t, (by.get(t) ?? 0) + v)
  const at = [...by].sort((x, y) => x[0] - y[0]), all = sum(at.map(([, v]) => v))
  let done = 0, from = at[0]?.[0]
  for (const [i, [t, v]] of at.entries()) if ((done += v) >= all * (out.length + 1) / n * (1 - 1e-9) || i === at.length - 1) { out.push([from, t + step - 1]); from = t + step }
  return out
}
// Which parts have requests to speak of, at least half as many as a typical one, by the requests and calls of each. null:
// too few to go by (100 requests in six parts, with a quarter of the calls): -in was off, or the app works without being called
const withRequests = (requests, calls) => {
  const least = median(requests.filter(Boolean)) / 2, on = requests.map((x) => x > 0 && x >= least)
  return sum(requests) >= 100 && on.filter(Boolean).length >= 6 && sum(calls.filter((_, i) => on[i])) >= sum(calls) / 4 ? on : null
}
// A side with requests is cut where a part has its share of them, and finer in two places, up to n parts more. Windows with less
// than half a typical one's requests count by their calls when that is more: a start, or a time in which -in was off or nobody
// called the app, is then in parts of its own. And a stretch as long as a part with k times its share of the calls gets k parts:
// a job of 20 minutes in an hour. Not single windows: a job that runs once a minute would leave parts without it
function cutBoth(calls, requests, n, step) {
  const by = new Map(), many = (xs) => sum(xs.map(([, v]) => v)), inside = (xs, [a, b]) => many(xs.filter(([t]) => t >= a && t <= b))
  for (const [w, xs] of [calls, requests].entries()) { const all = many(xs); for (const [t, v] of xs) { if (!by.has(t)) by.set(t, [0, 0]); by.get(t)[w] += v / all } }
  const least = median([...by.values()].map((x) => x[1]).filter(Boolean)) / 2, busy = [...by].filter(([, x]) => x[1] >= least).sort(([a], [b]) => a - b), half = Math.ceil(busy.length / n / 2)
  const share = new Map([...by].map(([t, x]) => [t, Math.max(...x)]))
  for (const [i, [t, x]] of busy.entries()) { const near = busy.slice(Math.max(0, i - half), i + half), of = (w) => sum(near.map(([, y]) => y[w])); share.set(t, x[1] * Math.max(1, of(0) / of(1))) }
  const parts = cut([...share], Math.round(n * many([...share])), step)
  return withRequests(parts.map((x) => inside(requests, x)), parts.map((x) => inside(calls, x))) && parts
}
async function inParts(p, { cpu, sel, ran, range: [from, to], n }) { // ran: when each container ran
  const step = stepIn([from, to]), points = async (q) => (await p.series(q, [from, to], [], `${step}s`)).flatMap((s) => s.points)
  const family = (t) => t.split(":")[0], counts = uniq([JS_CPU, CALLS, ...WAITS.map(([, , c]) => c)]).filter((t) => !SHOWN.test(t)), had = await Promise.all(counts.map((t) => points(sel(t)))), called = had.filter((_, i) => WORK_TYPES.test(counts[i]) && family(counts[i]) !== "prioby_in").flat()
  const has = new Set(counts.filter((_, i) => had[i].length).map(family)), types = uniq([CPU, JS_CPU, CALLS, ...WAITS.flatMap(([, w, c]) => [w, c])]).filter((t) => t === CPU || has.has(family(t))), kinds = WAITS.map(([title, w, c, extra]) => [title, w, c, matches(extra)])
  const asked = has.has("prioby_in") ? await points(sel(counts.find((t) => family(t) === "prioby_in"), `,route!~"${esc(`(?i)${PROBE.source}`)}"`)) : [], work = [...called, ...asked]
  const parts = cutBoth(called, asked, n, step * 1e3) ?? cut(sum(work.map(([, v]) => v)) >= MIN_WORK ? work : await points(cpu), n, step * 1e3)
  const busy = parts.map(([a, b]) => [Math.max(a, from), Math.min(b, to)])
  if (!busy.length) return []
  const idle = [[from, busy[0][0] - 1], [busy.at(-1)[1] + 1, to]].filter(([a, b]) => a < b && (had.flat().some(([t]) => t >= a && t <= b) || ran.some(([x, y]) => x < b && y > a)))
  return Promise.all([...busy, ...idle].map(async ([a, b], i) => {
    const got = Object.fromEntries(await Promise.all(types.map(async (t) => { const gz = await p.pprof(t === CPU ? cpu : sel(t), [a, b], t === CPU ? [] : LABELS); return [t, gz ? parseProfile(gz) : []] })))
    if (i < busy.length && !Object.values(got).some((x) => x.length)) throw new Error("Parca dropped data while it was read: compare again")
    const net = got[WAITS[0][2]] ?? []
    if (net.length && !net.some((s) => s.labels)) throw new Error("Parca returned the calls without their labels: the gate needs a Parca server that groups a merge by labels (tested: v0.30.1)")
    const part = { from: a, to: b, idle: i >= busy.length, secs: Math.max(b + 1 - a, sum(ran.map(([x, y]) => Math.max(0, Math.min(y, b + 1) - Math.max(x, a))))) / 1e3, cpu: got[CPU], jsCpu: got[JS_CPU], calls: got[CALLS] } // secs: of all its containers together
    for (const [title, w, c, ok] of kinds) for (const [k, t] of [[title, w], [`${title} calls`, c]]) part[k] = got[t]?.filter((s) => ok(s.labels ?? {}))
    return part
  }))
}

// The app's own code, by a function's name and its file: not the kernel, libc, a language's runtime or standard library,
// nor a package the app installed, nor runc, which starts a container from inside it. It picks what a report shows and
// how it names a cause. A wrong guess hides nothing: the gate judges every stack.
const LIB_FILE = /@v\d|\/go\/src\/|opencontainers\/runc\/|\/vendor\/|\/rustc\/|cargo\/registry\/|^(?:System|Microsoft|netstandard|mscorlib|Npgsql|Dapper|Newtonsoft|StackExchange|Grpc|Google|MongoDB|MySql|Serilog|OpenTelemetry|Prioby)\b.*\.dll$/
const GO_STD = /^(?:_|github\.com\/opencontainers\/runc|archive|bufio|bytes|cmp|compress|container|context|crypto|database|debug|embed|encoding|errors|expvar|flag|fmt|go|hash|html|image|internal|io|iter|log|maps|math|mime|net|os|path|plugin|reflect|regexp|runtime|slices|sort|strconv|strings|structs|sync|syscall|testing|text|time|type|unicode|unique|unsafe|vendor|weak)[./:]/
const JAVA_LIB = /^(?:[^\s(]+ )?(?:java|javax|jdk|sun|com\.sun|prioby|kotlinx?|scala|org\.(?:springframework|apache|slf4j|eclipse|hibernate|jboss|postgresql|mariadb|junit|glassfish)|io\.(?:grpc|netty|micrometer|opentelemetry|prometheus|undertow|vertx|quarkus|lettuce)|com\.(?:google|fasterxml|zaxxer|mysql|oracle)|ch\.qos|reactor|okhttp3|okio|jakarta|redis)\./
const RUST_LIB = /^<?(?:&(?:mut )?)?(?:std|core|alloc|tokio|hyper|h2|http|tower|tonic|axum|futures|mio|tracing|serde|bytes|rustls|reqwest|sqlx)\w*::/
const JAVA_NAME = /^[^\s(]+ (?:[\w$]+\.)+[\w$<>]+\(/ // "void com.shop.Cart.add(int)"
// main.* is the app's own whatever its file: a Go frame of a stock Parca agent, or of Prioby up to v1.3.0, has the file of
// the library code inlined at its address. Not main.init: runc's runs inside every container that starts
const GO_MAIN = /^main\.(?!init\b)/
export const OWN = { test: (fn, file = "") => file.endsWith(".go") && GO_MAIN.test(fn) ? !file.includes("opencontainers/runc/") : (/\.(?:go|[cm]?[jt]sx?|py|rb|php|java|kt|scala|cs|dll|exs?|erl|p[lm])$|^\/\$bunfs\//.test(file) || JAVA_NAME.test(fn)) && !DEP.test(file) && !LIB_FILE.test(file) && !(file.endsWith(".go") && GO_STD.test(fn)) && !JAVA_LIB.test(fn) }
// C, C++ and Rust: any function with a source file that is not a library's; counts only in an app with nothing in OWN
export const NATIVE = { test: (fn, file) => /\.(?:c|cc|cpp|cxx|h|hpp|rs)$/.test(file ?? "") && !LIB_FILE.test(file) && !/(?:^|\/)deps\//.test(file) && !RUST_LIB.test(fn) } // deps/: Node's own C++ libraries
const ANY = { test: () => true }
const ownCode = (sides) => [OWN, NATIVE].find((o) => sides.some((X) => [X.cpu, ...Object.values(X.waits).map((w) => w.wait)].some((t) => Object.keys(t.fns).some((f) => o.test(f, t.files?.[f]))))) ?? ANY

// kinds whose time includes idle time (a stream or a worker waiting for work): shown, never judged by the gate
export const IDLE = new Set(["Waiting for gRPC stream messages", "Channel waits (Go)"])
// kinds whose time per call follows the host (its disk, its other processes), not the code: a rise is noise. On one
// unchanged build, fsync went 2.2 → 4.0 ms per call between two adjacent 12-minute windows. The gate judges their number
export const HOST = new Set(["Disk flushes (fsync)", "Async file syncs (SDK)", "File reads and writes", "Waiting for a CPU (run queue)", "GC pauses (Go)"])
// library calls that wait for work, not for an answer (a blocking pop, a queue's consumer): the less there is to do, the
// longer they take. By the operation (SDKs), or by the library's functions under the app's own code. Shown, never judged
export const FOR_WORK = /b[lr]pop|bl(?:move|mpop)|bzm?pop|(?<![a-z])xread|receive_?message|poll\w*taskqueue|(?<!function\.)consum(?:er|ing)|kafka\S*\breader|drain_events|process_data_events|retrieve_work|amq\S*(?:loop|reader|ack)|readerloop|basic_?ack/i
// Per-function rows of side A against side B, and the gate (failOver: percent, or null for none).
// match: a regular expression, or any object with test(name, file) (the UI's own-files scope); fns: exact names.
// Rows leave out the collector's placeholders (MARKER) and Go's method-value wrappers (f-fm, the same time as f);
// unnamed has, per kind, what the rows cannot show: the time in stacks with no named frame and in placeholders.
// The tables keep the top rows; the gate judges every function that fits match or fns, without them all of the app, and
// then the rows are the app's own code (every: rows of any code). blocked: why A and B cannot be compared, from unlike().
export function compare(A, B, { fns, match, top = 15, failOver = null, every = false, blocked = { hard: [], soft: [] }, notes = [] } = {}) {
  // JS CPU on one side only (an SDK build against one without): both sides on the agent's CPU, the one measure they share
  if (!!A.side.jsCpu !== !!B.side.jsCpu) for (const X of [A, B]) if (X.agent) { X.cpu = X.agent.cpu; X.queries.cpu = X.agent.query; X.side.jsCpu = false }
  const own = failOver != null ? ownCode([A, B]) : null, filter = fns ? { test: (f) => fns.includes(f) } : match, scope = match ?? (every ? null : own)
  const all = (a, b, inside = scope) => fns ?? [...new Set([...Object.keys(a.fns), ...Object.keys(b.fns)])].filter((f) => !MARKER.test(f) && !(f.endsWith("-fm") && (f.slice(0, -3) in a.fns || f.slice(0, -3) in b.fns)) && (!inside || inside.test(f, a.files?.[f] ?? b.files?.[f] ?? ""))).sort((x, y) => Math.max(a.fns[y] ?? 0, b.fns[y] ?? 0) - Math.max(a.fns[x] ?? 0, b.fns[x] ?? 0))
  const shown = (rows) => fns ? rows : rows.slice(0, top)
  const out = { sides: { a: A.side, b: B.side }, cpu: [], waits: {}, memory: {}, cpuTotalNs: { a: A.cpu.total, b: B.cpu.total }, regressions: [] }
  for (const fn of all(A.cpu, B.cpu)) {
    const one = (X) => { const ns = X.cpu.fns[fn] ?? 0, n = X.calls.fns[fn] ?? 0; return { ns, share: X.cpu.total ? ns / X.cpu.total : 0, calls: n, nsPerCall: n ? ns / n : null } }
    out.cpu.push({ fn, a: one(A), b: one(B) })
  }
  // incoming requests by route, as the gate judges them: when a server sends its answer, the app's function is often off the stack
  const routes = (X, k) => totals([...X.parts, ...X.idle].flatMap((x) => x[k] ?? []).map((s) => ({ value: s.value, frames: [{ fn: s.labels?.route ?? "other" }] })))
  for (const [title] of WAITS) {
    const route = title === IN && failOver != null && !filter, side = (X) => route ? { wait: routes(X, title), calls: routes(X, `${title} calls`) } : X.waits[title]
    const [x, y] = [side(A), side(B)], wait = { a: x.wait, b: y.wait }, n = { a: x.calls, b: y.calls }
    out.waits[title] = []
    for (const fn of all(wait.a, wait.b, route ? null : scope)) {
      const one = (w) => { const ns = wait[w].fns[fn] ?? 0, c = n[w].fns[fn] ?? 0; return { calls: c, ns, nsPerCall: c ? ns / c : null } }
      const a = one("a"), b = one("b")
      if (a.calls || b.calls) out.waits[title].push({ fn, a, b, ...(route && { route }) })
    }
  }
  const cover = (t) => ({ total: t.total, unnamed: t.unnamed ?? 0, runtime: t.runtime ?? 0, runc: t.runc ?? 0, notUnwound: Object.entries(t.fns).reduce((s, [f, v]) => s + (MARKER.test(f) ? v : 0), 0) })
  out.unnamed = { cpu: { a: cover(A.cpu), b: cover(B.cpu) }, ...Object.fromEntries(WAITS.map(([t]) => [t, { a: cover(A.waits[t].wait), b: cover(B.waits[t].wait) }])) }
  const none = fnTotals(null)
  for (const type of new Set([...Object.keys(A.memory), ...Object.keys(B.memory)])) {
    const m = { a: A.memory[type]?.prof ?? none, b: B.memory[type]?.prof ?? none }
    // live memory (not a delta) is a series of snapshots: their sum over a window has no meaning, their shares do
    if (m.a.total || m.b.total) out.memory[type] = { live: (A.memory[type] ?? B.memory[type]).live, rows: shown(all(m.a, m.b)).map((fn) => ({ fn, a: m.a.fns[fn] ?? 0, b: m.b.fns[fn] ?? 0, shareA: m.a.total ? (m.a.fns[fn] ?? 0) / m.a.total : 0, shareB: m.b.total ? (m.b.fns[fn] ?? 0) / m.b.total : 0 })) }
  }
  if (failOver != null) {
    const { marks, judged, idle, rises, work, cpu: judgedCpu, ...verdict } = gate(A, B, { own, filter, fns, failOver, blocked, notes }), lift = 1 + failOver / 100
    // what got faster is what would be slower the other way round: judged as strictly
    const back = blocked.hard.length ? { slower: [], marks: new Map() } : gate(B, A, { own, filter, fns, failOver, blocked, notes: [] }), better = ({ how }) => how !== "new"
    out.gate = { ...verdict, faster: back.slower.filter(better).map(({ fn, kind, how, ratio }) => ({ fn, kind, how, ratio })) }
    out.regressions = verdict.slower.map((c) => `${c.fn}: ${c.text}`.replace(/\s+/g, " ")) // one line each: in a job's log, a line of a name could read as a command to the runner
    for (const [title, rows] of [["cpu", out.cpu], ...Object.entries(out.waits)]) for (const r of rows) {
      const { a, b } = r, key = `${title}\n${r.fn}`, cpu = title === "cpu", rise = rises.get(key), rose = () => `+${Math.round(100 * (r.ratio - 1))}%, not judged as slower: `
      // B over A: the time per call; CPU without counted calls: for the same work, in the parts that the gate compared
      const [x, y] = [a, b].map(({ ns }, w) => judgedCpu[w] ? judgedCpu[w][r.fn] ?? 0 : ns)
      r.ratio = a.calls && b.calls && a.nsPerCall ? b.nsPerCall / a.nsPerCall : cpu && work && x ? y / x / work : null
      if (marks.has(key)) { Object.assign(r, { gate: "slower", ...marks.get(key), ...(a.ns || a.calls ? {} : { ratio: null }) }); continue }
      if (back.marks.has(key) && better(back.marks.get(key))) { r.faster = back.marks.get(key); continue }
      const why = IDLE.has(title) ? "includes idle time, not judged" : !a.ns && !a.calls ? "only in B" : !b.ns && !b.calls ? "only in A"
        : (cpu ? Math.max(a.ns, b.ns) < MIN_CPU : Math.min(a.calls, b.calls) < MIN_CALLS) ? `too few ${cpu ? "CPU samples" : "calls"} to judge`
        : r.ratio == null ? cpu && work && a.ns ? "not judged: in A it ran only while no requests were counted" : "not judged: nothing tells how much work each side did"
        : rise?.how === "calls" && !rise.told ? `${times(rise.ratio)} the calls, not judged as slower: other traffic may explain it`
        : r.ratio <= lift ? null
        : HOST.has(title) ? `${rose()}it follows the host's disk or CPU load`
        : idle.has(key) ? `${rose()}it waits for work, longer when there is less to do`
        : !cpu && b.nsPerCall - a.nsPerCall < MIN_WAIT_NS ? `${rose()}less than 1 ms more per call`
        : rise ? `${rose()}${rise.told ? "more of the requests came to it" : "other traffic may explain it"}`
        : judged.has(key) ? `${rose()}not in nearly every part of B, or it had other calls` : `${rose()}too little data in the parts to tell`
      if (why) r.why = why
    }
  }
  out.cpu = shown(out.cpu)
  for (const [t, rows] of Object.entries(out.waits)) out.waits[t] = shown(rows)
  return out
}

// --- the gate ---
// Did a function get slower for the same work? Both sides are cut into 10 parts of equal work. A function is slower when
// nearly every part of B is more than failOver % above nearly every part of A (the rank test of Mann and Whitney, z at
// least 2.8: 87% of all pairs at 10 parts a side, every pair at 6). A stall, a slow minute or a few very slow calls move
// one or two parts, so they fail nothing. How often it is wrong, and how much traffic it needs: docs/compare.md.
export const PARTS = 10, SAMPLE_NS = 1e9 / 19, MIN_WAIT_NS = 1e6 // one CPU sample (the agent's and the SDK's 19 Hz); a wait must grow by 1 ms: shorter ones move with the host's load
const SURE = 2.8, MIN_CALLS = 10, MIN_CPU = 20 * SAMPLE_NS, MORE = 1.5, NOBODY = "(no function of yours)", WHOLE = ["the whole app", "all functions that match"] // MORE: calls for the same work rise by half before they count, traffic is never known to a few percent
const zOf = (u, n, m) => (u - n * m / 2) / Math.sqrt(n * m * (n + m + 1) / 12)
const enough = (a, b) => zOf(a.length * b.length, a.length, b.length) >= SURE
const above = (a, b, lift) => zOf(sum(a.map((x) => sum(b.map((y) => y > x * lift ? 1 : y === x * lift ? 0.5 : 0)))), a.length, b.length) >= SURE
const median = (xs) => { const s = [...xs].sort((a, b) => a - b), n = s.length; return n ? (s[(n - 1) >> 1] + s[n >> 1]) / 2 : 0 }
const [NET, , , , , , CONNECT, DNS, FAILED, , LOCK, , RUNQ, , GC, IN] = WAITS.map(([t]) => t), NOUN = Object.fromEntries(WAITS.map(([t, , , , noun]) => [t, noun]))
// the calls that stand for an app's work: its requests, and the calls they make
const WORK = WAITS.map(([t]) => t).filter((t) => !IDLE.has(t) && ![CONNECT, DNS, LOCK, RUNQ, GC].includes(t))
// health checks and scrapes come at their own pace, whatever the app has to do: no measure of its work. Names that an app's
// own routes have too (/matches/live, POST /v1/metrics) only for GET and HEAD, and at the start of the path or after a usual prefix
export const PROBE = /^(?:GET|HEAD) \/(?:(?:[^\s:]*\/)?[-_]*(?:health[zy]?|liveness|livez|readiness|readyz|startupz|(?:lb)?heartbeat)(?:[-_]?checks?)?_*(?:\/[\w-]+)?|(?:(?:-|_+|api|v\d+|internal|actuator|manage(?:ment)?|q)\/)*_*(?:up|a?live|ready|startup|ping|metrics|prometheus))\/?$/i
const lost = (s) => s.frames.some((f) => MARKER.test(f.fn))
const dur = (ns) => ns >= 9.995e8 ? `${(ns / 1e9).toFixed(1)} s` : `${(ns / 1e6).toFixed(ns >= 9.95e6 ? 0 : ns >= 9.95e5 ? 1 : 2)} ms`
const times = (x) => x === Infinity ? "many times" : `${x >= 9.95 ? Math.round(x) : x.toFixed(1)} times`, pct = (x) => `${(100 * x).toFixed(x >= 0.0995 || x === 0 ? 0 : 1)}%`
const many = (noun) => noun.replace(/sh$/, "she") + "s", an = (noun) => `${noun.startsWith("H") ? "an" : "a"} ${noun}`

function gate(A, B, { own, filter, fns, failOver, blocked, notes }) {
  const cpuOf = (X) => (x) => X.side.jsCpu ? x.jsCpu ?? [] : x.cpu, lift = 1 + failOver / 100, ALL = WHOLE[filter ? 1 : 0]
  // calls that wait for work are left out: no measure of the app's work, nor of its speed
  const waiting = new Map(), idle = new Set(), forWork = (s) => {
    if (FOR_WORK.test(s.labels?.operation ?? "")) return true
    for (const x of s.frames) { if (fit(x, own)) return false; const k = `${x.fn} ${x.file}`; if (!waiting.has(k)) waiting.set(k, FOR_WORK.test(k)); if (waiting.get(k)) return true }
    return false
  }
  const busy = (title, list) => list?.filter((s) => { const wait = forWork(s); if (wait) for (const x of s.frames) idle.add(`${title}\n${x.fn}`); return !wait })
  // the functions on a stack that count, deepest first, never the kernel's (Go's method-value wrapper f-fm is f)
  const fits = new Map(), fit = (x, scope) => { const k = `${scope === own}${x.fn}\n${x.file}`; if (!fits.has(k)) fits.set(k, !x.address && x.file !== "vmlinux" && !MARKER.test(x.fn) && !libc(x) && scope.test(x.fn, x.file)); return fits.get(k) }
  const sides = [A, B].map((X) => X.parts.map((x) => ({ ...x, cpu: cpuOf(X)(x), ...Object.fromEntries(WORK.flatMap((t) => [t, `${t} calls`]).map((k) => [k, busy(k, x[k])])) })))
  const secs = sides.map((parts) => parts.map((x) => x.secs)), zero = () => sides.map((parts) => parts.map(() => 0))
  const names = (s, scope) => { const f = new Set(s.frames.filter((x) => fit(x, scope)).map((x) => x.fn)); return [...f].filter((x) => !(x.endsWith("-fm") && f.has(x.slice(0, -3)))) }
  const owner = (s) => { const f = names(s, own); return f.length || lost(s) ? f : [`${NOBODY}${s.labels?.dport ? ` :${s.labels.dport}` : ""}`] }
  // a request is judged per route, a wait and CPU per function; and all of them together: ALL
  const pathOf = (s, title) => { const f = filter ? names(s, filter) : title === IN ? [s.labels?.route ?? "other"] : owner(s); return filter && !f.length ? null : [...f, ALL] }

  // --- how much work B did against A
  // Work is the app's incoming requests (-in), or else every call it makes. Its calls are then no measure of traffic
  // alone: traffic is what most of them have in common, the weighted median of how much each path of functions, port and
  // operation changed, so one function that makes more calls is not taken for more traffic.
  const requests = zero(), calls = zero(), route = (s) => s.labels?.route ?? "other"
  let probes = 0
  const eachCall = (f) => sides.forEach((parts, w) => parts.forEach((x, i) => { for (const t of ["", ...WORK]) for (const s of x[`${t} calls`.trim()] ?? []) f(t, s, w, i) }))
  eachCall((t, s, w, i) => { if (t !== IN) calls[w][i] += s.value; else if (PROBE.test(route(s))) probes += s.value; else requests[w][i] += s.value })
  const every = calls.map((v, w) => v.map((x, i) => x + requests[w][i]))
  // -in was off for a while, or nobody called the app: a part without its requests tells how long its calls took, but
  // nothing per request. on: the parts that do
  const asking = requests.map((v, w) => withRequests(v, calls[w])), perRequest = asking.every(Boolean)
  const on = perRequest ? asking : sides.map((parts) => parts.map(() => true)), only = (v, w) => v.filter((_, i) => on[w][i]), tot = (v, w) => sum(only(v, w))
  const work = perRequest ? requests : calls.every((v) => sum(v) >= MIN_WORK) ? calls : every, all = work.map(tot), measured = all.every((v) => v >= MIN_WORK)
  // per function: its requests by route, its calls by path, port and operation, and the calls of the functions right under it
  const asks = new Map([[ALL, new Map()]]), makes = new Map([[ALL, new Map()]]), below = new Map()
  const bump = (m, fn, k, w, v) => { if (!m.has(fn)) m.set(fn, new Map()); const x = m.get(fn); if (!x.has(k)) x.set(k, [0, 0]); x.get(k)[w] += v }
  eachCall((t, s, w, i) => {
    if (lost(s) || !on[w][i]) return
    const f = [...owner(s), ALL], k = t === IN ? route(s) : [t === FAILED ? NET : t, ...f, s.labels?.dport, s.labels?.operation].join("\n")
    f.forEach((fn, j) => { bump(t === IN ? asks : makes, fn, k, w, s.value); if (t !== IN && fn !== ALL) bump(below, f[j + 1], fn, w, s.value) })
  })
  const up = ([a, b]) => b / all[1] / (a / all[0]), known = (x) => x?.[0] >= MIN_CALLS && x[1] >= MIN_CALLS // up: B over A, for the same work
  const cpuNs = sides.map((parts, w) => sum(only(parts, w).flatMap((x) => (x.cpu ?? []).map((s) => s.value)))), cpuUp = measured && cpuNs.every((v) => v > MIN_CPU) ? up(cpuNs) : null
  const votes = [...makes.get(ALL).values()].filter(known).map((x) => [up(x), 1 / (0.02 + 1 / x[0] + 1 / x[1])]).sort((x, y) => x[0] - y[0]), off = (x) => Math.abs(Math.log(x / cpuUp))
  const vote = (q) => { let left = q * sum(votes.map(([, k]) => k)); return votes.find(([, k]) => (left -= k) <= 0)?.[0] }, some = votes.length > 2
  // three paths or more outvote the odd one. Of two, or when they are split (one function makes ten times the calls, the
  // others as many), the one that made as many calls a second as before, when the app's CPU rose much less than the other:
  // ten times the traffic would have cost more. Else the one that moved like the app's CPU
  const peak = (xs) => xs.reduce((x, y) => Math.max(x, y), 0)
  const pace = all[1] / sum(secs[1]) / (all[0] / sum(secs[0])), split = some && cpuUp && vote(0.75) >= 1.5 * vote(0.25), picks = split ? [0.5, 0.25, 0.75].map(vote) : some ? [vote(0.5)] : votes.map(([x]) => x).reverse()
  const level = picks.length > 1 && cpuUp ? picks.find((x) => Math.abs(Math.log(x * pace)) < Math.log(1.25) && cpuUp * pace < Math.sqrt(peak(picks) * pace)) : null
  const traffic = perRequest || !votes.length ? 1 : level ?? picks.reduce((x, y) => (cpuUp ? off(y) < off(x) : y > x) ? y : x)
  // sure of the traffic: requests, or paths that agree with each other and with the app's CPU
  const trusted = perRequest || (some && vote(0.75) < 1.5 * vote(0.25) && cpuUp != null && off(traffic) < Math.log(2))
  const perWork = (v, w) => only(v.map((x, i) => x / Math.max(1, work[w][i]) / (w ? traffic : 1)), w), perSec = (v, w) => only(v.map((x, i) => x / secs[w][i]), w)
  const rate = work.map((v, w) => median(perSec(v, w))), speed = rate[0] && measured ? rate[1] / rate[0] * traffic : null // B's traffic over A's, per second

  // --- the tables: per path, port and operation, the time (t) and calls (c) of every part, [A's, B's]
  const unitsOf = (title) => {
    const by = new Map()
    sides.forEach((parts, w) => parts.forEach((x, i) => { for (const [field, list] of [["t", x[title]], ["c", x[`${title} calls`]]]) for (const s of list ?? []) {
      const path = pathOf(s, title), { dport, operation, reply, status } = s.labels ?? {}, key = path && [...path, dport, operation, reply, status].join("\n")
      if (!path) continue
      if (!by.has(key)) by.set(key, { path, port: dport, operation, reply, status, t: zero(), c: zero() })
      by.get(key)[field][w][i] += s.value
    } }))
    return [...by.values()]
  }
  const units = Object.fromEntries(["cpu", ...WAITS.map(([t]) => t).filter((t) => !IDLE.has(t) && ![RUNQ, GC].includes(t))].map((t) => [t, unitsOf(t)]))
  const both = (us, field) => sides.map((_, w) => us.reduce((r, u) => r.map((x, i) => x + u[field][w][i]), secs[w].map(() => 0))), total = (us, field, w) => sum(us.map((u) => tot(u[field][w], w)))
  // a last message that needs no reply (Postgres' Terminate) is no failed call: an app that gave up has waited
  units[FAILED] = units[FAILED].filter((u) => u.reply !== "none" || sum(u.t.flat()) >= MIN_WAIT_NS * sum(u.c.flat()))
  const inA = new Set(), inB = new Set()
  for (const us of Object.values(units)) for (const u of us) for (const [w, set] of [[0, inA], [1, inB]]) if (sum(u.t[w]) + sum(u.c[w])) for (const f of u.path) set.add(f)
  // How much more of the work came to a function than in A, at least 1: a busier route is not slower. The requests of its
  // handler tell (-in), or its calls, when all of them moved alike. Else it can be as much as the route that grew most
  // (without -in, the path of calls), less what chance explains. k: that factor; told: by the requests of its handler
  const grew = (x) => Math.max(1, up(x) / traffic), noise = (x) => Math.exp(Math.sqrt(1 / x[0] + 1 / x[1]))
  const seen = (x) => [...x?.values() ?? []].filter(([a, b]) => a && b >= MIN_CALLS), got = perRequest ? seen(new Map([...asks.get(ALL)].filter(([k]) => !PROBE.test(k)))) : seen(makes.get(ALL)), most = perRequest ? peak([1, ...got.map(up)]) : Infinity, sure = peak([1, ...got.map((x) => grew(x) / noise(x))])
  const came = (m, most = Infinity) => new Map([...m].map(([fn, x]) => [fn, seen(x)]).filter(([fn, xs]) => fn !== ALL && xs.length).map(([fn, xs]) => {
    const alike = peak(xs.map((x) => up(x) / noise(x))) * peak(xs.map((x) => 1 / up(x) / noise(x))) < MORE
    return [fn, alike ? Math.min(most, grew([0, 1].map((w) => sum(xs.map((x) => x[w]))))) : null]
  }))
  const asked = perRequest ? came(asks) : new Map(), called = came(makes, most), near = (m, path) => path.find((f) => m.has(f))
  // A loop or a timer makes the same calls a second whatever the traffic, so with fewer requests it makes more of them per
  // request. made: the functions whose calls stayed nearer to the requests than to the clock
  const made = new Map([...called].filter(([fn]) => { const xs = seen(makes.get(fn)), x = [0, 1].map((w) => sum(xs.map((y) => y[w]))); return up(x) <= Math.max(most * noise(x), Math.sqrt(rate[0] / rate[1])) }))
  const served = (u) => { const f = u.path.find((f) => asked.has(f) || called.has(f)); return asked.has(f) || made.has(f) }
  // without -in, for more calls: what all calls of a function have in common (a busier route makes more of each, an N+1 more
  // of one), or the calls next to it, under the same caller, that grew most
  const beside = (fn, path) => {
    const xs = seen(makes.get(fn)), next = path.slice(path.indexOf(fn)).map((f, i, from) => [...below.get(from[i + 1]) ?? []].filter(([g, x]) => g !== f && known(x)).map(([, x]) => grew(x))).find((xs) => xs.length) ?? []
    return peak([1, ...next, xs.length > 1 ? 1 / peak(xs.map((x) => 1 / grew(x) / noise(x))) : 1])
  }
  for (const us of Object.values(units)) for (const u of us) u.k = u.told = asked.get(near(asked, u.path))
  for (const u of units.cpu) u.k ??= made.get(near(made, u.path)) ?? sure
  // A at B's mix of work. What is scaled up may have missed one sample: a stack for its calls (10 a second and container), or 1/19 s of CPU
  const scaled = (us, field, k) => { const ks = us.map((u) => u.k ?? k), most = peak(ks); return secs[0].map((s, i) => sum(us.map((u, j) => u[field][0][i] * ks[j])) + (most - 1) * (field === "t" ? SAMPLE_NS : Math.max(1, every[0][i] / s / 10))) }

  // --- the checks: what got slower in one function (or route), in one kind
  const judged = new Set(), rises = new Map(), marks = new Map(), unitMean = (u, w) => median(u.t[w].flatMap((x, i) => u.c[w][i] ? [x / u.c[w][i]] : []))
  // more of it for the same work, by more than k. When nothing tells how much work came to it (a background loop, which
  // runs the same with less traffic; too few calls to know the traffic), it must also be more per second
  // was: a before it was scaled to B's mix of work. The ratio told is that of the plain numbers, as the tables have them
  const more = (hit, us, [a, b], k, loose, was = a) => {
    const x = perWork(a, 0), y = perWork(b, 1), plain = perWork(was, 0), found = { ...hit, ratio: sum(y) / y.length / (sum(plain) / x.length), parts: [y.filter((v) => v > median(x) * k).length, y.length] }
    if (above(x, y, k) && ((loose && trusted) || above(perSec(a, 0), perSec(b, 1), lift))) return found
    if (above(plain, y, k)) rises.set(`${hit.title}\n${hit.fn}`, { ...found, told: us.every((u) => u.told) })
    return null
  }
  function judge(title, fn, index) {
    const us = index[title].get(fn) ?? [], hits = [], hit = { title, fn }, mean = (v) => sum(v) / v.length
    if (!inA.has(fn) || !us.length) return hits // new in B: judged with its caller, for a renamed function is new too
    const real = both(us, "t"), t = title === "cpu" ? [scaled(us, "t"), real[1]] : real, c = both(us, "c"), n = c.map(tot), w = t.map((v, i) => perWork(v, i)), extra = median(w[1]) - median(w[0]), each = Math.min(1, n[0] / all[0]) || 1 // each: its calls for one unit of work
    if (title === FAILED || title === IN) {
      // failed calls (or requests answered with 5xx) of all of its calls
      const bad = title === IN ? both(us.filter((u) => u.status === "5xx"), "c") : c, of = title === IN ? c : [title, NET, CONNECT, DNS].map((k) => both(index[k].get(fn) ?? [], "c")).reduce((x, y) => x.map((v, i) => v.map((z, j) => z + y[i][j])))
      const [a, b] = bad.map((v, i) => v.flatMap((x, j) => of[i][j] ? [x / of[i][j]] : []))
      if (enough(a, b)) { judged.add(`${FAILED}\n${fn}`); if (above(a, b, 2) && median(b) > 0.01) hits.push({ ...hit, how: "failed", a: median(a), b: median(b), ratio: 2, extra: 1e15 * median(b), parts: [b.filter((x) => x > 2 * median(a)).length, b.length] }) }
      if (title === FAILED) return hits
    }
    if (title === "cpu") {
      if (!measured || !enough(...w) || Math.max(...t.map(tot)) < MIN_CPU) return hits
      judged.add(`${title}\n${fn}`)
      const least = 0.01 * cpuNs[0] / all[0], r = median(w[1]) - median(perWork(real[0], 0)) > least && more({ ...hit, how: "cpu", extra, share: [0, 1].map((i) => total(us, "t", i) / cpuNs[i]) }, us, t, lift, us.every(served), real[0])
      if (r && extra > least) hits.push(r)
    } else if (title === LOCK) {
      // an idle pool waits all the time, whatever the traffic: all the waiting counts, and only when it grows per second too
      if (!measured || !enough(...w)) return hits
      judged.add(`${title}\n${fn}`)
      const r = median(perSec(t[1], 1)) - median(perSec(t[0], 0)) > 1e7 && more({ ...hit, how: "lock", extra }, us, t, lift, false)
      if (r) hits.push(r)
    } else {
      // the time its calls took, over the time the same calls (functions, port, operation) take on side A: another mix of
      // calls, or fewer fast ones, is not slower. A part's ratio is 1 when nothing changed
      const named = us.filter((u) => u.path.length > 1), same = (named.length ? named : us).filter((u) => known(u.c.map(sum))).map((u) => [u, unitMean(u, 0)]), ratios = secs.map((v, w) => v.flatMap((_, i) => { const want = sum(same.map(([u, m]) => u.c[w][i] * m)); return want ? [sum(same.map(([u]) => u.t[w][i])) / want] : [] }))
      if (!HOST.has(title) && enough(...ratios)) {
        judged.add(`${title}\n${fn}`)
        // was, now: one call in a typical part, so a stall is in neither
        const [was, now] = ratios.map((r) => median(r) * sum(same.map(([u, m]) => sum(u.c[1]) * m)) / sum(same.map(([u]) => sum(u.c[1])))), ratio = now / was
        const [x, y] = sum(w.flat()) ? w.map(mean) : t.map((v, i) => sum(v) / sum(secs[i])) // all of its waiting: a batch takes longer than each of the calls it replaces
        if (above(...ratios, lift) && now - was >= MIN_WAIT_NS && y > x) hits.push({ ...hit, how: "time", a: was, b: now, ratio, extra: (now - was) * sum(c[1]) / all[1] / traffic, parts: [ratios[1].filter((x) => x > median(ratios[0]) * lift).length, ratios[1].length] })
      }
      if (title === IN || !measured || extra / each < MIN_WAIT_NS) return hits
      if (n[0] && n[1] >= MIN_CALLS && enough(...w) && (fn !== ALL || perRequest)) {
        // more calls for the same work, and not because more of the work came to its caller. A handler that makes them in
        // some of its requests only may do so by the clock (settings read again every 30 s): then also more per second
        const mostly = us.every((u) => u.told) && n[0] >= 0.9 * sum(uniq(us.map((u) => near(asked, u.path))).flatMap((f) => [...asks.get(f).values()].map(([a]) => a)))
        const k = perRequest ? sure : beside(fn, us.reduce((x, y) => sum(y.c[1]) > sum(x.c[1]) ? y : x).path), r = more({ ...hit, how: "calls", extra, calls: n }, us, [scaled(us, "c", k), c[1]], trusted ? MORE : 2 * MORE, mostly, c[0])
        if (r) hits.push(r)
      }
      // calls that A does not make at all, on top of the ones it makes
      const fresh = us.filter((u) => !sum(u.c[0]))
      if (fresh.length && total(fresh, "t", 1) / all[1] / traffic > extra / 2 && enough(...w)) { const r = more({ ...hit, how: "new", extra }, us, t, lift, us.every((u) => u.told)); if (r) hits.push(r) }
    }
    return hits
  }
  // the function to name: one that A does not have and that makes at least half of the rise, else the one judged
  const cause = (h) => {
    const by = new Map()
    if (h.how === "cpu" || h.how === "new") for (const u of units[h.title]) if (u.path.includes(h.fn) && !sum(u.t[0])) { const f = u.path.filter((x) => !inA.has(x)).at(-1); if (f) by.set(f, (by.get(f) ?? 0) + tot(u.t[1], 1)) }
    const [f, v] = [...by].sort((x, y) => y[1] - x[1])[0] ?? []
    return f && v / all[1] / traffic > h.extra / 2 ? { ...h, how: "new", name: f, under: h.fn } : { ...h, name: h.fn }
  }

  // what one cause did, in a sentence: its kinds of waits and its CPU, the worst first
  function say(h) {
    // the port and the operation of its calls (SELECT orders); of several, the one with more than half of the rise
    const its = units[h.title].filter((u) => u.path.includes(h.name)), rise = (u) => Math.max(0, h.how === "time" ? sum(u.t[1]) - sum(u.c[1]) * unitMean(u, 0) : tot(u.c[1], 1) / all[1] / traffic - tot(u.c[0], 0) / all[0])
    const which = (key, word) => {
      const by = new Map()
      for (const u of its) by.set(u[key], (by.get(u[key]) ?? 0) + rise(u))
      const [k, v] = [...by].reduce((x, y) => y[1] > x[1] ? y : x)
      return !k || (by.size > 1 && v <= sum([...by.values()]) / 2) ? "" : by.size > 1 ? ` (mostly ${word}${k})` : word ? ` ${word}${k}` : ` (${k})`
    }
    const at = which("port", "to :") + which("operation", ""), noun = NOUN[h.title], same = perRequest ? "per request" : "for the same work", who = h.under == null || h.under === h.name ? "it" : h.under === ALL ? "the app" : h.under
    if (h.how === "time") return `${an(noun)}${at} takes ${dur(h.b)}, was ${dur(h.a)} (${times(h.ratio)})`
    if (h.how === "calls") return `${times(h.ratio)} the ${many(noun)}${at} ${same}`
    if (h.how === "cpu") return `${times(h.ratio)} the CPU ${same}${h.name === ALL ? "" : ` (${pct(h.share[1])} of the app's CPU, was ${pct(h.share[0])})`}`
    if (h.how === "lock") return `${times(h.ratio)} the waiting for locks ${same}`
    if (h.how === "failed") return `${pct(h.b)} of its ${h.title === IN ? "answers are errors (5xx)" : `calls${at} fail`}, was ${pct(h.a)}`
    const us = units[h.title].filter((u) => u.path.includes(h.name) && (h.under !== h.fn || !sum(u.t[0]) || h.title === "cpu")), n = total(us, "c", 1), grew = h.ratio < 1e3 ? `${who} now ${h.title === "cpu" ? "uses" : "waits"} ${times(h.ratio)} ${h.title === "cpu" ? "the CPU" : "as long"} ${same}` : null
    return [h.title === "cpu" ? `new in B, with ${pct(total(us, "t", 1) / cpuNs[1])} of the app's CPU` : `new in B, ${Math.round(n)} ${many(noun)}${at} of ${dur(total(us, "t", 1) / n)}`, grew].filter(Boolean).join("; ")
  }

  // --- the causes: the function that adds the most, for how much it changed, or one below it that adds nearly as much, or
  // some of it by a sharper change (a handler makes 10 times the calls, its N+1 100 times); then what is still slower
  const mark = (h, fn) => { const k = `${h.title}\n${fn}`; if (!(marks.get(k)?.ratio > h.ratio)) marks.set(k, { how: h.how, ratio: h.ratio === Infinity ? null : h.ratio }) }
  const slower = [], group = () => Object.fromEntries(Object.entries(units).map(([t, us]) => { const m = new Map(); for (const u of us) for (const f of u.path) if (m.has(f)) m.get(f).push(u); else m.set(f, [u]); return [t, m] }))
  let index = group()
  for (let pairs = Object.entries(index).flatMap(([t, m]) => [...m.keys()].map((f) => [t, f])); slower.length < 20; index = group()) {
    const hits = pairs.flatMap(([t, f]) => judge(t, f, index)), score = (h) => h.extra * Math.log(Math.max(1.01, h.ratio))
    for (const h of hits) mark(h, h.fn)
    if (!hits.length) break
    const top = hits.reduce((x, y) => score(y) > score(x) ? y : x), below = (x, y) => index[y.title].get(y.fn).some(({ path }) => path.includes(x.fn) && path.indexOf(x.fn) < path.indexOf(y.fn))
    const best = cause(hits.filter((h) => h.title === top.title && score(h) > (h.ratio > 1.5 * top.ratio ? 0.2 : 0.7) * score(top)).reduce((x, y) => below(y, x) ? y : x, top)), { name, title } = best
    const mine = [best, ...hits.map(cause).filter((h) => h.name === name)].filter((h, i, hs) => hs.findIndex((x) => x.title === h.title && x.how === h.how) === i)
    const from = title === IN ? { lines: [] } : neighbours(sides[1].flatMap((x) => x[title] ?? []), name), path = units[title].filter((u) => u.path.includes(name)).reduce((x, y) => sum(y.t[1]) > sum(x.t[1]) ? y : x).path, by = path[path.indexOf(name) + 1]
    slower.push({ fn: name, text: mine.map(say).join("; "), at: from.file ? from.file.split("/").slice(-3).join("/") + (from.lines[0] ? `:${from.lines[0][0]}` : "") : null, by: by && by !== ALL ? by : null, kind: title, how: best.how, ratio: best.ratio, parts: best.parts, next: NEXT[name === ALL || name.startsWith(NOBODY) ? "all" : title !== IN ? best.how : best.how === "failed" ? "errors" : "route"] })
    for (const h of mine) { units[h.title] = units[h.title].filter((u) => !u.path.includes(name)); mark(h, name) }
    pairs = [...new Map(hits.map((h) => [`${h.title}\n${h.fn}`, [h.title, h.fn]])).values()]
  }

  // --- the verdict
  // the sides with too few requests, or (when the gate judges per request) with requests in a part of their work only
  const short = ["A", "B"].filter((_, w) => perRequest ? on[w].filter(Boolean).length < 0.8 * on[w].length : !asking[w]).join(" and "), gap = "(was -in off for a while, or did nobody call the app?)"
  const ask = requests.some((v) => sum(v)) ? "Compare times in which -in was on and the app got requests." : probes ? "-in saw only health checks and metrics pages: requests over HTTPS, HTTP/2 and gRPC are not counted." : "Run the collector with -in, which counts the app's requests."
  const counted = [...new Set([...judged].map((k) => k.split("\n")[1]))].filter((f) => f !== ALL), left = (fns ?? []).filter((f) => !counted.includes(f)), routes = filter ? 0 : counted.filter((f) => asks.get(ALL).has(f)).length
  // functions only B has are judged with their callers: named in the report, a rename is one too
  const fresh = new Map()
  for (const t of ["cpu", ...WORK]) { const all = total(units[t], "t", 1); for (const u of units[t]) for (const f of u.path) if (!inA.has(f)) fresh.set(f, Math.max(fresh.get(f) ?? 0, total(index[t].get(f), "t", 1) / all)) }
  const hard = [...blocked.hard], soft = [...blocked.soft], few = sides.findIndex((parts) => parts.length === Math.min(...sides.map((x) => x.length)))
  // how much of a side's CPU is in one part, when that part has fewer calls a second and more CPU than the others: a job
  // between its input and its output, or a loop that spins when idle. The calls are no measure of it
  const apart = [A, B].map((X) => {
    const all = [...X.parts, ...X.idle].map((x) => [sum(cpuOf(X)(x).map((s) => s.value)), x.secs]), [cpu, time] = [0, 1].map((i) => sum(all.map((x) => x[i]))), [c, t] = all.reduce((x, y) => y[0] > x[0] ? y : x, [0, 1])
    return measured && c > MIN_CPU && c > cpu / 2 && t > median(X.parts.map((x) => x.secs)) && c / t > (cpu - c) / (time - t) ? c / cpu : 0
  }), one = apart.findIndex(Boolean)
  const reason = !enough(...secs) ? `${"AB"[few]} has data in only ${sides[few].length} windows of 10 seconds: a comparison needs at least a minute of load on each side, better ten.`
    : !measured && Math.max(...cpuNs) > MIN_CPU ? `The CPU cannot be judged: A made ${Math.round(all[0])} calls and B ${Math.round(all[1])}, too few to tell how much work each did. ${ask}`
    : one >= 0 ? `${"AB"[one]} used ${pct(apart[one])} of its CPU at a time when it made few or no calls, so nothing tells how much work that was.`
    : left.length ? `Too few calls or CPU samples to judge ${left.join(", ")}.`
    : !judged.size ? `No function has enough calls or CPU on both sides: A made ${Math.round(all[0])} calls and used ${dur(cpuNs[0])} of CPU, B ${Math.round(all[1])} and ${dur(cpuNs[1])}.` : null
  if (reason && !hard.length && !soft.length) soft.push(reason) // it follows from what unlike() found
  // one or two kinds of calls that moved apart from the CPU: other traffic, or other calls per request?
  if (!perRequest && !some && cpuUp && level == null && off(traffic) > Math.log(2.5)) hard.push(`${traffic > cpuUp ? "B" : "A"} made ${times(Math.max(traffic / cpuUp, cpuUp / traffic))} the calls of ${traffic > cpuUp ? "A" : "B"} for the same CPU, and nothing tells whether that is other traffic or other calls per request. ${ask}`)
  const added = [...fresh].filter(([, v]) => v >= 0.01).sort((x, y) => y[1] - x[1]).slice(0, 10).map(([f]) => f), open = [...rises.values()].filter((h) => !h.told && !slower.some((x) => x.fn === h.fn)).sort((x, y) => (x.fn === ALL) - (y.fn === ALL))
  const facts = [short && requests.some((v) => sum(v)) && (perRequest ? `Requests were counted in only a part of the work of ${short} ${gap}: CPU and numbers of calls are compared for that part.` : `Too few requests were counted in ${short} ${gap}, so the gate compares by calls, not per request.`),
    speed && `B had ${speed.toFixed(2)} times A's traffic, per container and second (${perRequest ? "its incoming requests" : trusted ? "from the calls it makes" : "from the calls it makes, and uncertain: a rise counts only if it shows per second too, and more calls only from three times as many"}).`,
    added.length && `New in B, so judged only with what calls them: ${added.join(", ")}.`,
    open.length && `Not judged as slower, because other traffic may explain it: ${open.slice(0, 5).map((h) => `${h.fn} (${times(h.ratio)} the ${h.title === "cpu" ? "CPU" : h.title === LOCK ? "waiting for locks" : many(NOUN[h.title])} ${perRequest ? "per request" : "for the same work"})`).join(", ")}${open.length > 5 ? ` and ${open.length - 5} more` : ""}.`].filter(Boolean)
  const why = [...hard, ...soft], result = hard.length ? "unknown" : slower.length ? "slower" : soft.length ? "unknown" : "pass"
  // next to something slower, what could not be judged is a note
  return { marks, judged, idle, rises, work: measured ? all[1] / all[0] * traffic : null, cpu: on.map((v, w) => v.every(Boolean) ? null : totals(only(sides[w], w).flatMap((x) => x.cpu ?? []), { skipKernel: true }).fns), result, why: result === "unknown" ? why : [], slower, functions: counted.length - routes, routes, rose: new Set(open.map((h) => h.fn).filter((f) => f !== ALL)).size, notes: [...(result === "slower" ? soft : []), ...notes, ...facts] }
}

// What was asked for but is in no profile of these sides: a gate on it would pass whatever happens
export function noData(sides, { fns, match }) {
  const all = sides.flatMap((X) => [X.cpu, X.calls, ...Object.values(X.waits).flatMap((w) => [w.wait, w.calls]), ...Object.values(X.memory).map((m) => m.prof)]), where = sides.length > 1 ? "either side" : "this side"
  const missing = (fns ?? []).filter((f) => !all.some((t) => Object.hasOwn(t.fns, f)))
  if (missing.length) return `no data on ${where} for ${missing.join(", ")}`
  return match && !all.some((t) => Object.keys(t.fns).some((f) => match.test(f, t.files?.[f]))) ? `no function on ${where} matches '${match.source}'` : null
}
// Why A and B cannot be compared. hard: no verdict; soft: something slower counts, but "nothing got slower" would not be
// true; notes: what the reader should know
async function unlike(p, sides, ranges, asked) {
  const hard = [], soft = [], notes = [], [A, B] = sides, name = (w) => "AB"[w], list = (xs) => xs.join(", ")
  if (A.side.containerIds.some((id) => B.side.containerIds.includes(id)) && Math.max(ranges[0][0], ranges[1][0]) < Math.min(ranges[0][1], ranges[1][1])) hard.push("A and B are the same containers in the same time, so they hold the same data. Pick two versions, or two time windows that do not overlap.")
  sides.forEach((X, w) => { const no = noData([X], asked); if (no) hard.push(`${name(w)}: ${no}. It is new, renamed or gone, so there is nothing to compare it with.`) })
  // what measured each side: the collector's version is on its data since v1.1.0, the SDK's on the SDK's; CPU samples come from the Parca agent or the collector
  const seen = (X, label, sdk) => uniq(X.parts.flatMap((x) => WAITS.filter(([, w]) => w.startsWith("prioby_async:") === sdk).flatMap(([t]) => (x[`${t} calls`] ?? []).map((s) => s.labels?.[label] ?? "older than v1.1.0"))))
  for (const [a, b, of] of [["A", "B", (X) => seen(X, "prioby_version", false).map((v) => `Prioby ${v}`)], ["The CPU of A", "that of B", (X) => X.side.cpuBy]]) {
    const [x, y] = sides.map(of)
    if (x.length && y.length && list(x) !== list(y) && !hard.length) hard.push(`${a} was measured by ${list(x)} and ${b} by ${list(y)}. Each can count and name things in its own way, so a difference may be Prioby's and not the app's. Compare two sides that were measured alike.`)
  }
  const [sa, sb] = sides.map((X) => seen(X, "sdk_version", true))
  if (sa.length && sb.length && list(sa) !== list(sb)) notes.push(`A sent its data with SDK ${list(sa)} and B with ${list(sb)}: a difference in the SDK's kinds may come from the SDK.`)
  if (A.side.nodes.length && B.side.nodes.length && !A.side.nodes.some((n) => B.side.nodes.includes(n))) notes.push(`A ran on ${list(A.side.nodes)} and B on ${list(B.side.nodes)}: another machine can be slower by itself.`)
  // a kind with data on one side only: did the app stop (or start) making these calls, or did nobody measure them there?
  for (const type of uniq(WAITS.map(([, , c]) => c)).filter((c) => !SHOWN.test(c))) {
    const n = sides.map((X) => sum(WAITS.filter(([, , c]) => c === type).map(([t]) => X.waits[t].calls.total))), w = n[0] ? 1 : 0
    if (n[w] || n[1 - w] < MIN_CALLS) continue
    // the collector's network calls show that it ran on a host where no app flushed
    const X = sides[w], proof = type === "prioby_fsync:calls:count:calls:count:delta" ? [type, WAITS[0][2]] : [type], on = X.side.nodes.length ? `{node=~"${anyOf(X.side.nodes)}"}` : "{}", kind = type.startsWith("prioby_async:") ? "calls from the SDK" : `${{ net: "network calls", fsync: "disk flushes", lock: "lock waits", fileio: "file reads or writes", in: "incoming requests" }[type.slice(7, type.indexOf(":"))]}`
    const ran = type.startsWith("prioby_async:") ? Object.values(X.memory).some((m) => m.prof.total) : (await Promise.all(proof.map((t) => p.series(t + on, ranges[w], ["node"])))).flat().length
    if (ran) notes.push(`${name(w)} has no ${kind}; ${name(1 - w)} has ${Math.round(n[1 - w])}.`)
    else soft.push(`${name(w)} has no ${kind} and ${name(1 - w)} has ${Math.round(n[1 - w])}, and nothing shows that ${name(w)} was measured: ${type.startsWith("prioby_async:") ? "the SDK sent nothing" : `the collector has no ${kind} of any app there in that time`}.`)
  }
  return { hard, soft, notes }
}
// One app before and after a change, with the verdict: the command line and the page's Compare both use this.
// a, b: { version, range }; failOver: percent; every: rows of any code, not only the app's
export async function compareApp(p, { container, namespace = null, a, b, fns, match, top, failOver = 25, every }) {
  const ranges = [a.range, b.range], sides = await Promise.all([a, b].map(({ version, range }) => collect(p, container, version, range, namespace, PARTS)))
  for (const [w, { version, range }] of [a, b].entries()) if (!sides[w].side.containerIds.length) throw Object.assign(new Error(`${"AB"[w]}: ${await nothingThere(p, { container, version, range, namespace })}`), { noData: true })
  const nothing = noData(sides, { fns, match })
  if (nothing) throw Object.assign(new Error(`${nothing}. Copy the name from the page or from a report of the whole app, or take a longer time.`), { noData: true })
  const { notes, ...blocked } = await unlike(p, sides, ranges, { fns, match })
  return { failOver, ...compare(sides[0], sides[1], { fns, match, top, failOver, every, blocked, notes }), queries: { a: sides[0].queries, b: sides[1].queries } }
}
// a side without data: what is there instead
async function nothingThere(p, { container, version, range, namespace }) {
  const name = container.replace(/\\/g, ""), where = `${version != null ? ` in version ${version}` : ""}${namespace ? ` in namespace ${namespace}` : ""} between ${iso(range[0])} and ${iso(range[1])}`
  const got = await p.series(CPU + "{}", range, ["container", "workload", "version", "namespace"]), here = pick(got, container), names = uniq(got.map((s) => appName(s.labels)))
  const [versions, spaces] = ["version", "namespace"].map((k) => uniq(here.map((s) => s.labels[k])))
  const tip = versions.length || spaces.length ? `It has data then${versions.length ? ` in version ${versions.join(", ")}` : ""}${spaces.length ? ` in namespace ${spaces.join(", ")}` : ""}.`
    : names.length ? `Apps with data then: ${names.slice(0, 20).join(", ")}${names.length > 20 ? ` and ${names.length - 20} more` : ""}.` : "Parca has no data of any container then: is the collector running, and does Parca keep data that long?"
  return `no data for app ${name}${where}. ${tip}`
}

// --- the report (Markdown: a pull request shows everything above its first ## as the comment, the tables folded) ---
// a function's name: <anonymous>, _, *, @ and | stay as they are; cell: in a table, ▲ when it got slower. Outside of code
// GitHub makes a mention of @name and a link of #12, with a backslash too: plain() puts an invisible space behind them
const code = (s) => { const x = s.replace(/\s+/g, " "), ticks = "`".repeat(1 + Math.max(0, ...[...x.matchAll(/`+/g)].map(([t]) => t.length))); return ticks.length > 1 ? `${ticks} ${x} ${ticks}` : `\`${x}\`` }, cell = (r) => (r.gate ? "▲ " : "") + code(r.fn).replaceAll("|", "\\|")
const NEXT = {
  time: "what it waits for answers later, or is asked for more: compare the query or request in both builds, then look at that service.",
  calls: "it calls more often for the same work: look for a call inside a loop (one query per item), or a cache or batch that is gone.",
  cpu: "open the function on the page in B's time: its flame graph shows what under it uses the CPU.",
  lock: "open its lock waits on the page: something holds the lock longer, or more threads want it.",
  failed: "look at the service it calls, and at the app's timeouts.",
  new: "it is new in B: is this cost expected? If it is, the next comparison starts from it.",
  route: "a route is slower because of its calls or its CPU: look at the other lines here first, then open the app on the page in B's time.",
  errors: "look at the app's own log for this route.",
  all: "it is not one function, so look at what all of them share: the host, the network, a service they all call, the runtime and its settings.",
}
const count = (k, noun) => `${k} ${noun}${k === 1 ? "" : "s"}`, judgedOf = ({ functions, routes, rose }) => `${count(functions, "function")}${routes ? ` and ${count(routes, "route")}` : ""} judged${rose ? `; ${rose} rose, which other traffic may explain` : ""}`
const GUIDE = "https://github.com/kalyanChowdary2000/prioby-profiler/blob/main/docs/compare.md"
export function report(name, out, { only = false } = {}) {
  const { gate, failOver } = out, fails = gate.slower.filter((c) => c.how === "failed").length, plain = (s) => s.replace(/\s+/g, " ").replace(/[\\`*_[\]<>|~]/g, "\\$&").replace(/[@#](?=\w)/g, "$&\u200b")
  const called = (fn) => WHOLE.includes(fn) || fn.startsWith(NOBODY) ? plain(fn) : code(fn)
  const time = (s) => s.slice(0, 19).replace("T", " "), ms = (ns) => (ns / 1e6).toFixed(1), share = (x) => (100 * x).toFixed(1) + "%", arrow = (a, b, f) => `${f(a)} → ${f(b)}`
  const n = gate.slower.length
  const head = { pass: `Prioby: ${code(name)} did not get slower`, slower: `Prioby: ${code(name)} got slower`, unknown: `Prioby could not compare ${code(name)}` }[gate.result]
  const md = [`# ${head}`, "", { pass: `Nothing got more than ${failOver}% slower for the same work (${judgedOf(gate)}).`, slower: `**${fails < n ? `More than ${failOver}% slower for the same work${fails ? ", or fails more often" : ""}` : "Fails more often"}.**${only ? " Report only: no --fail-over was given." : ""}`, unknown: plain(gate.why.join(" ")) }[gate.result], ""]
  if (gate.result === "unknown" && n) md.push("What differs, without a verdict:", "")
  gate.slower.slice(0, 10).forEach((c, i) => md.push(`${i + 1}. ${called(c.fn)}: ${plain(c.text)}.${c.at || c.by ? ` ${[c.at && `In ${code(c.at)}`, c.by && `${c.at ? "called" : "Called"} by ${code(c.by)}`].filter(Boolean).join(", ")}.` : ""} Seen in ${c.parts[0]} of ${c.parts[1]} parts of B.${gate.result === "slower" ? ` Next: ${c.next}` : ""}`))
  if (n > 10) md.push("", `These are the worst 10. The JSON report has ${n}.`)
  if (n) md.push("", `Each side was cut into parts of equal work. Slower means that nearly every part of B is more than ${failOver}% above nearly every part of A ([how it decides](${GUIDE})).`, "")
  for (const w of ["a", "b"]) {
    const x = out.sides[w]
    md.push(`- **${w.toUpperCase()}**: ${x.version != null ? `version ${plain(x.version)}` : x.versions.length ? `version ${plain(x.versions.join(", "))}` : "no version label"}, ${time(x.from)} to ${time(x.to)} UTC, ${count(x.containerIds.length, "container")} (${plain(x.containers.join(", "))})`)
  }
  for (const t of gate.notes) md.push(`- ${plain(t)}`)

  const js = out.sides.a.jsCpu, ruby = out.sides.a.cpuFrom === "ruby-collector", counted = out.cpu.some((r) => r.a.calls || r.b.calls), perCall = (v) => (v == null ? "—" : (v / 1e3).toFixed(1)) // compare() puts both sides on the same CPU
  const lang = js ? (ruby ? "Ruby " : "JS ") : "", from = [js && (ruby ? "Prioby collector -ruby-cpu" : "Bun SDK"), counted && "calls from prioby -calls"].filter(Boolean).join("; ")
  const rise = [...out.cpu, ...Object.values(out.waits).flat()].some((r) => !r.gate && r.ratio > 1 + failOver / 100)
  md.push("", `## ${lang}CPU per function${from ? ` (${from})` : ""}. App ${lang}CPU: ${arrow(out.cpuTotalNs.a, out.cpuTotalNs.b, ms)} ms`, "", ...(rise ? ["▲ got slower. A rise without ▲ was not in nearly every part of B, or it follows the host or the traffic: the JSON report has the reason for each row.", ""] : []),
    `| function | CPU ms (A → B) | share of app CPU (A → B) | ${counted ? "CPU per call" : "for the same work"} |${counted ? " calls (A → B) | CPU µs per call (A → B) |" : ""}`, `|---|---|---|---|${counted ? "---|---|" : ""}`,
    ...out.cpu.map((r) => `| ${cell(r)} | ${arrow(r.a.ns, r.b.ns, ms)} | ${arrow(r.a.share, r.b.share, share)} | ${r.ratio ? `${r.ratio.toFixed(2)}×` : r.a.ns ? "—" : "new"} |` +
      (counted ? ` ${r.a.calls} → ${r.b.calls} | ${arrow(r.a.nsPerCall, r.b.nsPerCall, perCall)} |` : "")))
  for (const [title, rows] of Object.entries(out.waits)) {
    if (!rows.length) continue
    md.push("", `## ${title}`, "", rows[0].route ? "| route | requests (A → B) | time ms (A → B) | ms per request (A → B) |" : "| function | calls (A → B) | wait ms (A → B) | ms per call (A → B) |", "|---|---|---|---|",
      ...rows.map((r) => `| ${cell(r)} | ${r.a.calls} → ${r.b.calls} | ${arrow(r.a.ns, r.b.ns, ms)} | ${arrow(r.a.nsPerCall, r.b.nsPerCall, (v) => (v == null ? "—" : (v / 1e6).toFixed(2)))} |`))
  }
  const empty = Object.entries(out.waits).filter(([, r]) => !r.length).map(([t]) => t), there = (t) => out.unnamed[t].a.total + out.unnamed[t].b.total > 0
  for (const [says, titles] of [["Measured, but in none of the functions above", empty.filter(there)], ["No data in either side", empty.filter((t) => !there(t))]]) if (titles.length) md.push("", `${says}: ${titles.join("; ").toLowerCase()}.`)
  for (const [type, { live, rows }] of Object.entries(out.memory))
    md.push("", type === "window_inuse_space" ? "## Memory from sampled 0.2 s windows (Python/Ruby SDK), share per function" : live ? "## Live memory (SDK), share per function" : `## Memory allocated (SDK, ${type})`, "",
      live ? "| function | share of live memory (A → B) |" : "| function | MiB allocated (A → B) | share (A → B) |", live ? "|---|---|" : "|---|---|---|",
      ...rows.map((r) => live ? `| ${cell(r)} | ${arrow(r.shareA, r.shareB, share)} |` : `| ${cell(r)} | ${arrow(r.a, r.b, (v) => (v / 2 ** 20).toFixed(1))} | ${arrow(r.shareA, r.shareB, share)} |`))
  return md.join("\n") + "\n"
}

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
  for (const k of ["container", "match"]) if (o[k]) try { new RegExp(o[k]) } catch (e) { throw new Error(`--${k} ${o[k]}: ${e.message}`) }
  if (o["fail-over"] != null) {
    if (!/^\d+(\.\d+)?%?$/.test(o["fail-over"])) throw new Error(`--fail-over ${o["fail-over"]}: want a percentage, e.g. 25`)
    o["fail-over"] = parseFloat(o["fail-over"])
  }
  if (o.top != null && !/^[1-9]\d*$/.test(o.top)) throw new Error(`--top ${o.top}: want a number of rows, e.g. 15`)
  return o
}
// --fn: names, separated by commas outside brackets: app.get("/orders", ...) is one
export const fnNames = (s) => { let open = 0; return [...s].reduce((out, c) => { open += c === "(" ? 1 : c === ")" ? -1 : 0; c === "," && open <= 0 ? out.push("") : out[out.length - 1] += c; return out }, [""]).map((x) => x.trim()).filter(Boolean) }

async function main(argv) {
  if (argv.includes("--help") || argv.includes("-h")) {
    const src = readFileSync(fileURLToPath(import.meta.url), "utf8")
    console.log(src.slice(src.indexOf("// usage:"), src.indexOf("\nimport ")).replace(/^\/\/ ?/gm, "").trimEnd())
    return 0
  }
  const o = parseArgs(argv), arg = (k, d) => o[k] ?? d
  const now = Date.now(), ago = (s) => { const [, n, unit] = /^(\d+)([smhd])$/.exec(s) ?? []; return n && now - n * { s: 1e3, m: 6e4, h: 36e5, d: 864e5 }[unit] }
  const since = ago(arg("since", "1h")), time = (s) => s === "now" ? now : ago(s) ?? (/^\d+$/.test(s) ? Number(s) : Date.parse(s))
  if (!since) throw new Error(`--since ${arg("since")}: want e.g. 30m, 6h, 2d`)
  const side = (s) => {
    if (s.startsWith("version=")) return { version: s.slice(8), range: [since, now] }
    const [f, t] = s.split("/").map(time)
    if (!(f < t)) throw new Error(`bad side "${s}": want version=<v> or <from>/<to>, e.g. 60m/30m`)
    return { range: [f, t] }
  }
  const match = arg("match") === OWN_FILES.source ? OWN_FILES : arg("match") ? matcher(arg("match")) : null
  const server = arg("parca", "http://localhost:7070")
  if (/\/\/[^/]*@/.test(server)) throw new Error("--parca: no login in the address, it would show in logs. PRIOBY_TOKEN is sent as a bearer token")
  const p = parcaClient(server)
  // the whole name: shop is not shop-worker (Parca's regular expressions match anywhere in a name)
  const out = { container: o.container, namespace: arg("namespace", null), ...await compareApp(p, { container: o.container, namespace: arg("namespace"), a: side(o.a), b: side(o.b), fns: arg("fn") && fnNames(o.fn), match, top: Number(arg("top", 15)), failOver: arg("fail-over") }).catch((e) => { throw e.cause || e.name === "TimeoutError" ? new Error(`Parca at ${server} gave no complete answer (${e.cause?.code ?? e.cause?.message ?? "none in 2 minutes"}). Is this its address, and can this machine reach it?`) : e }) }
  const only = o["fail-over"] == null, text = report(o.container, out, { only })
  console.log(text)
  const dir = resolve(arg("out", "results")), base = join(dir, `compare-${o.container.replace(/[^\w.-]+/g, "_")}-${new Date().toISOString().replace(/[:.]/g, "-")}`)
  mkdirSync(dir, { recursive: true })
  writeFileSync(base + ".md", text)
  writeFileSync(base + ".json", JSON.stringify(out, null, 2))
  console.log(`saved ${base}.md and .json`)
  // the verdict again, where a reader of a pipeline's log looks first
  const { result, why } = out.gate
  if (result === "pass") console.log(`${o.container} did not get slower (${judgedOf(out.gate)})`)
  else console.error(result === "slower" ? `${o.container} got slower:\n${out.regressions.join("\n")}` : `could not compare: ${why.join(" ")}`)
  return only ? 0 : { pass: 0, slower: 1, unknown: 2 }[result]
}

// whether a file is the program that was started, by its own path, through a link or piped into node ([eval1]): a gate that did nothing would pass
export const isMain = (url) => { try { return url.endsWith("/[eval1]") || realpathSync(process.argv[1]) === realpathSync(fileURLToPath(url)) } catch { return false } }
if (isMain(import.meta.url)) main(process.argv.slice(2)).then((code) => process.exit(code), (e) => { console.error(`could not compare: ${e.message}`); process.exit(2) })
