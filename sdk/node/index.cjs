'use strict'
// Prioby SDK for Node (L3, docs/sdk-spec.md; prototype against the draft spec).
// Load with `node --require @prioby/sdk app.js`, or `bun --preload @prioby/sdk app.ts` (no memory under Bun). Does nothing unless PRIOBY_SDK_ENABLED=1.
// Reports prioby_async: for each async DB (pg) or HTTP (fetch) call, the stack of the function that
// STARTED it and the time until it completed, sent to Parca's WriteRaw like the collector does.
// Also reports prioby_memory: live heap bytes by allocation stack, from V8's sampling heap profiler (in-process inspector).
// shortcut: hooks pg (Pool/Client .query) and global fetch only; no call counts yet (spec §6).
if (process.env.PRIOBY_SDK_ENABLED === '1') start()

function start() {
  const { AsyncLocalStorage } = require('node:async_hooks')
  const { gzipSync } = require('node:zlib')
  const server = process.env.PRIOBY_SERVER || 'http://parca:7070'
  const flushMs = 1000 * Number(process.env.PRIOBY_FLUSH || 10)
  const inside = new AsyncLocalStorage() // set while a recorded call runs: its inner calls are not recorded again
  const origFetch = globalThis.fetch
  let agg = new Map() // kind \0 stack key -> { kind, frames, ns, n }
  let since = Date.now()
  Error.stackTraceLimit = Math.max(Error.stackTraceLimit, 64)

  function capture() {
    const prep = Error.prepareStackTrace
    Error.prepareStackTrace = (_, cs) => cs
    const o = {}
    Error.captureStackTrace(o, capture)
    const cs = o.stack
    Error.prepareStackTrace = prep
    return cs.filter((c) => c.getFileName() !== __filename) // leaf first, like pprof
      .map((c) => ({ fn: c.getFunctionName() || c.getMethodName() || '<anonymous>', file: c.getFileName() || '', line: c.getLineNumber() || 0 }))
  }

  function add(kind, frames, t0) {
    const ns = Number(process.hrtime.bigint() - t0)
    const key = kind + '\0' + frames.map((f) => `${f.fn}|${f.file}|${f.line}`).join('\n')
    const e = agg.get(key) || agg.set(key, { kind, frames, ns: 0, n: 0 }).get(key)
    e.ns += ns
    e.n++
  }

  function wrap(kind, fn) {
    return function prioby(...args) {
      if (inside.getStore()) return fn.apply(this, args)
      const frames = capture(), t0 = process.hrtime.bigint()
      const cb = typeof args.at(-1) === 'function' ? args.length - 1 : -1
      if (cb >= 0) { const orig = args[cb]; args[cb] = function (...a) { add(kind, frames, t0); return orig.apply(this, a) } }
      let r
      try { r = inside.run(true, () => fn.apply(this, args)) } catch (e) { add(kind, frames, t0); throw e }
      if (cb < 0 && r && typeof r.then === 'function') r.then(() => add(kind, frames, t0), () => add(kind, frames, t0))
      return r
    }
  }

  try {
    const pg = require(require.resolve('pg', { paths: [process.cwd()] })) // the app's own copy, shared with its ESM import
    for (const C of [pg.Pool, pg.Client]) if (C?.prototype?.query) C.prototype.query = wrap('db', C.prototype.query)
  } catch { /* app does not use pg */ }
  if (origFetch) globalThis.fetch = wrap('http', origFetch)

  const comm = read('/proc/self/comm').trim() || 'node'
  // cgroup v2 with a private namespace hides the id in /proc/self/cgroup; Docker's /etc/hostname mount still names it
  const containerId = read('/proc/self/cgroup').match(/[0-9a-f]{64}/)?.[0] || read('/proc/self/mountinfo').match(/containers\/([0-9a-f]{64})\//)?.[1] || ''

  // V8 sampling heap profiler: samples one allocation per ~32 KiB and keeps only objects still alive (in-use)
  // Bun has node:inspector but not this method ("wasn't found"): memory stays off there (NOTES "P18")
  let session = null
  try {
    session = new (require('node:inspector').Session)()
    session.connect()
    session.post('HeapProfiler.startSampling', { samplingInterval: 32768 }, (err) => { if (err) { session = null; warn(`memory off: ${err.message}`) } })
  } catch (e) { session = null; warn(`memory off: ${e.message}`) }

  setInterval(flush, flushMs).unref()

  function series(name, extra, prof) {
    const labels = { __name__: name, comm, pid: String(process.pid), ...extra }
    if (containerId) labels.container_id = containerId
    if (process.env.PRIOBY_VERSION) labels.version = process.env.PRIOBY_VERSION
    return {
      labels: { labels: Object.keys(labels).sort().map((name) => ({ name, value: labels[name] })) },
      samples: [{ rawProfile: gzipSync(Buffer.from(pprof(prof))).toString('base64') }],
    }
  }

  function heapCells() {
    let profile
    if (!session) return []
    session.post('HeapProfiler.getSamplingProfile', (err, r) => { if (!err) profile = r.profile }) // in-process: answers synchronously
    const cells = []
    const walk = (n, stack) => {
      const c = n.callFrame
      const st = c.functionName === '(root)' ? stack : [{ fn: c.functionName || '<anonymous>', file: c.url, line: c.lineNumber + 1 }, ...stack]
      if (n.selfSize) cells.push({ frames: st, values: [n.selfSize] })
      for (const k of n.children) walk(k, st)
    }
    if (profile) walk(profile.head, [])
    return cells
  }

  async function flush() {
    const data = agg, start = since
    agg = new Map(); since = Date.now()
    const byKind = {}
    for (const e of data.values()) (byKind[e.kind] ||= []).push({ frames: e.frames, values: [Math.round(e.ns), e.n] })
    const out = Object.entries(byKind).map(([kind, cells]) =>
      series('prioby_async', { kind }, { types: [['async_wait', 'nanoseconds'], ['calls', 'count']], period: ['calls', 'count'], cells, startMs: start, durMs: Date.now() - start }))
    const mem = heapCells()
    // duration 0: Parca stores it as a snapshot (gauge), not a delta (upstream/parca pkg/parcacol/querier.go)
    if (mem.length) out.push(series('prioby_memory', {}, { types: [['inuse_space', 'bytes']], period: ['space', 'bytes'], cells: mem, startMs: Date.now(), durMs: 0 }))
    const body = { series: out }
    if (!out.length) return
    try {
      const r = await origFetch(server + '/api/profiles/writeraw', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
      if (!r.ok) warn(`writeraw: ${r.status} ${(await r.text()).slice(0, 200)}`)
    } catch (e) { warn(`writeraw: ${e.message}`) } // drop the batch; never block the app
  }
}

function read(p) { try { return require('node:fs').readFileSync(p, 'utf8') } catch { return '' } }
let warned = 0
function warn(m) { if (Date.now() - warned > 60000) { warned = Date.now(); console.error(`prioby: ${m}`) } }

// --- minimal pprof (profile.proto) encoder: the fields the collector writes ---
function varint(n, o) { while (n > 127) { o.push((n % 128) | 128); n = Math.floor(n / 128) } o.push(n) }
function key(no, wire, o) { varint(no * 8 + wire, o) }
function u(no, n, o) { if (n) { key(no, 0, o); varint(n, o) } }
function bytes(no, b, o) { key(no, 2, o); varint(b.length, o); for (const x of b) o.push(x) }
function packed(no, ns, o) { const t = []; for (const n of ns) varint(n, t); bytes(no, t, o) }
function msg(build) { const o = []; build(o); return o }

function pprof({ types, period, cells, startMs, durMs }) {
  const strings = [''], sidx = new Map([['', 0]])
  const s = (x) => { if (!sidx.has(x)) { sidx.set(x, strings.length); strings.push(x) } return sidx.get(x) }
  const funcs = new Map(), locs = new Map(), out = []
  const valueType = (t, unit) => msg((o) => { u(1, s(t), o); u(2, s(unit), o) })
  for (const [t, unit] of types) bytes(1, valueType(t, unit), out)
  for (const c of cells) {
    const ids = c.frames.map((f) => {
      const lk = `${f.fn}|${f.file}|${f.line}`
      if (!locs.has(lk)) {
        const fk = `${f.fn}|${f.file}`
        if (!funcs.has(fk)) funcs.set(fk, { id: funcs.size + 1, name: s(f.fn), file: s(f.file) })
        locs.set(lk, { id: locs.size + 1, fn: funcs.get(fk).id, line: f.line })
      }
      return locs.get(lk).id
    })
    bytes(2, msg((o) => { packed(1, ids, o); packed(2, c.values, o) }), out)
  }
  for (const l of locs.values()) bytes(4, msg((o) => { u(1, l.id, o); bytes(4, msg((p) => { u(1, l.fn, p); u(2, l.line, p) }), o) }), out)
  for (const f of funcs.values()) bytes(5, msg((o) => { u(1, f.id, o); u(2, f.name, o); u(3, f.name, o); u(4, f.file, o) }), out)
  const pt = valueType(...period)
  for (const x of strings) bytes(6, Buffer.from(x), out)
  u(9, startMs * 1e6, out)
  u(10, durMs * 1e6, out)
  bytes(11, pt, out)
  u(12, 1, out)
  return out
}

if (require.main === module) { // self-check: node sdk/node/index.cjs
  const assert = require('node:assert')
  const o = []; varint(300, o); assert.deepStrictEqual(o, [0xac, 0x02])
  const p = pprof({ types: [['async_wait', 'nanoseconds'], ['calls', 'count']], period: ['calls', 'count'], cells: [{ frames: [{ fn: 'listProducts', file: 'a.ts', line: 3 }], values: [5e6, 2] }], startMs: 1000, durMs: 10000 })
  assert.ok(Buffer.from(p).includes(Buffer.from('listProducts')) && Buffer.from(p).includes(Buffer.from('async_wait')))
  console.log('self-check ok')
}
