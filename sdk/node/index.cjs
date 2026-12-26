'use strict'
// Prioby SDK for Node (docs/sdk/spec.md).
// Load with `node --require prioby app.js`, or `bun --preload prioby app.ts` (memory: heap total only under Bun). Does nothing unless PRIOBY_SDK_ENABLED=1.
// Reports prioby_async: for each async DB (pg, mysql2, ioredis, node-redis 4 to 6, mongodb, postgres.js, Prisma; under Bun also Bun.sql,
// Bun.redis), HTTP (fetch, undici, http/https.request), unary gRPC (@grpc/grpc-js) or file sync (fs fsync/fdatasync) call, the
// stack of the function that STARTED it and the time until it completed, sent to Parca's WriteRaw like the collector does. A library that
// calls one of these later than the app called it (knex, Sequelize, TypeORM, Mongoose, drizzle, got, ...) is hooked for that function alone.
// DB calls also carry a bounded `operation` label ("SELECT orders", "GET", "orders.find").
// Also reports prioby_memory (PRIOBY_MEMORY=0: off): live heap bytes by allocation stack, from V8's sampling heap profiler (in-process inspector),
// and, with PRIOBY_COUNT, prioby_calls: calls and time of the app functions named there.
// Under Bun, also prioby_cpu: JS CPU by stack from JSC's sampling profiler (bun:jsc) at 19 Hz, as eBPF cannot name JSC frames;
// and the functions Bun gives no name (async arrow functions, callbacks) are named from the app's source (sourceNames).
// Never stops the app: every failure of the SDK is caught and logged (at most once a minute).
// shortcut: no gRPC streams; PRIOBY_COUNT reaches top-level function declarations only.
const bun = !!process.versions.bun
const VERSION = '1.4.1'
const FIRST_MS = 2000 // the first upload
const OPS_MAX = 50 // operation labels per process (cardinality)
const JSC_US = 52632 // Bun: JSC sampler interval, 19 Hz like Parca's agent
const STACKS_S = 50 // stacks taken a second in the whole process (pick()): one 40 frames deep costs 0.05 to 0.1 ms. Every call is still timed and counted
const STACKS_MAX = 2000 // different stacks kept per upload window; the calls of more are shared out like those not picked
const TEXTS_MAX = 1000 // SQL texts whose label is kept, and the longest of them
const FILES_MAX = 5000 // files of which about() keeps what their names say
const NONE = [{ fn: '[not unwound]', file: '', line: 0 }] // a series with no stack taken in a window, as the collector names it
const MEM_EVERY_MS = 60000 // heap profile at most once a minute
const MEM_PAUSE_MS = 250 // memory turns itself off before a heap profile would pause the app longer (unless PRIOBY_MEMORY=1)
const MEM_CELLS = 2000 // memory stacks sent; the smaller ones are summed under one frame
// any value but 0 or false turns it on (Bun 1.3.14); without it FTL-inlined functions are credited to their caller
const jscSampling = bun && !/^(0|false)?$/i.test(process.env.BUN_JSC_useSamplingProfiler || '')
// Bun: columns count from 1, but from 0 in an error's stack before Bun 1.4.4; before 1.4.0 they are one short after text
// that is not ASCII on the same line
const older = (v) => bun && Bun.semver.order(Bun.version, v) < 0
const COL0 = older('1.4.4') ? 1 : 0, SHORT = older('1.4.0')
let warned = 0 // before start(): its hooks may warn
// the variable starts JSC's sampler at 1 ms and its traces pile up unread: profile() stops it
const stopJsc = () => { try { require('bun:jsc').profile(() => {}, JSC_US) } catch (e) { console.error(`prioby: JSC sampler not stopped: ${e?.message}`) } }
// a second copy, loaded from another path (the app's package, and one in NODE_OPTIONS), would hook and send all that the first one does again
const ON = Symbol.for('prioby.sdk'), first = globalThis[ON]
if (first === __filename) { /* `bun --hot` runs every file of the app again after an edit, this one too */ }
else if (first) console.error(`prioby: loaded twice, from ${first} and ${__filename}: the first one runs, once is enough`)
else if (process.env.PRIOBY_SDK_ENABLED === '1') {
  globalThis[ON] = __filename
  try { start() } catch (e) { console.error(`prioby: not started: ${e?.message}`); if (bun) stopJsc() }
} else {
  if (jscSampling) stopJsc()
  const on = process.env.PRIOBY_SDK_ENABLED // 0 (false, no, off) or empty: off on purpose
  if (!/^(?:0|false|no|off)?$/i.test(on ?? 'unset') && require.main !== module && require('node:worker_threads').isMainThread) console.error(`prioby: the SDK is loaded but off: PRIOBY_SDK_ENABLED=1 turns it on${on ? ` (it is ${on})` : ''}`)
}
// Bun: Workers load the SDK too (the preload does not reach them), so the sampler the variable starts in each one is
// drained, or stopped when the SDK is off, and a Worker's CPU and waits are named
// (not when this file is gone: `bun build` writes the source path into a bundle, and a Worker given it fails to start)
if (bun && !first && (process.env.PRIOBY_SDK_ENABLED === '1' || jscSampling) && require('node:fs').existsSync(__filename)) {
  const pre = (W) => typeof W !== 'function' ? W : new Proxy(W, {
    construct: (t, [url, o, ...r], nt) => {
      try { return Reflect.construct(t, [url, { ...o, preload: [__filename, ...[].concat(o?.preload || [])] }, ...r], nt) } catch (e) { return Reflect.construct(t, [url, o, ...r], nt) }
    }
  })
  try { globalThis.Worker = pre(globalThis.Worker); const wt = require('node:worker_threads'); wt.Worker = pre(wt.Worker) } catch (e) { console.error(`prioby: Worker: ${e?.message}`) }
}

function start() {
  const { isMainThread } = require('node:worker_threads'), { errorMonitor } = require('node:events'), path = require('node:path'), fs = require('node:fs')
  // its own frames are told from the app's by their file: not when a bundler put both in one
  const at = new Error().stack
  if ((/\n +at /.test(at) && !at.includes(__filename)) || !/^\uFEFF?'use strict'\r?\n\/\/ Prioby SDK/.test(read(__filename))) console.error('prioby: the SDK is bundled into the app, so the stacks are not right: load it with --preload (Node: --require) and leave it out of the bundle')
  const gzip = require('node:util').promisify(require('node:zlib').gzip) // on the thread pool, not the app's thread
  let server = serverUrl(process.env.PRIOBY_SERVER || 'http://parca:7070')
  const flushS = Number(String(process.env.PRIOBY_FLUSH || 10).trim().replace(/s$/, '')) // 10 or 10s, like the other SDKs. NaN, 0, below 0 or above 24.8 days: setInterval fires every 1 ms
  const flushMs = flushS > 0 && flushS <= 86400 ? 1000 * flushS : (console.error(`prioby: PRIOBY_FLUSH=${process.env.PRIOBY_FLUSH} is not seconds between 0 and 86400: using 10`), 10000)
  const headers = { 'content-type': 'application/json' }
  // user:password@ in the address goes as a header: Bun 1.3's fetch leaves it out, and the address a redirect names does not have it
  const login = /^(https?:\/\/)([^/]*)@/i.exec(server)
  if (login) {
    let who = login[2].includes(':') ? login[2] : `${login[2]}:`
    try { who = decodeURIComponent(who) } catch { /* a % that is only a % */ }
    server = login[1] + server.slice(login[0].length)
    headers.authorization = `Basic ${Buffer.from(who).toString('base64')}`
  }
  const token = process.env.PRIOBY_TOKEN?.trim() // a secret made from a file often ends in a newline, which no header takes
  if (token) headers.authorization = `Bearer ${token}`
  const hide = (s) => s.replace(/\/\/.*@/, '//') // no password in the log, also of an address that is none (a / in the password)
  // 1 while the synchronous part of a recorded call runs (runApp): the calls it makes are not recorded again. Not an
  // AsyncLocalStorage: on Node 20 and 22 that turns on promise hooks, which slow every await of the app 2-3x. A pool's own
  // query on its connection, made later from its callback, is caught by carry().
  let depth = 0
  const origFetch = globalThis.fetch
  // Node: not fetch, whose socket stays open for up to 20 s after an abort when the server does not answer at all, and keeps a finished
  // program running. The app's own modules, before they are wrapped, with an agent of their own: the limits and the proxy an app puts on
  // http.globalAgent are for its requests (proxyEnv: Node's own proxy setting, NODE_USE_ENV_PROXY)
  const web = {}
  if (!bun) for (const [k, m] of [['http:', require('node:http')], ['https:', require('node:https')]]) web[k] = { request: m.request, agent: new m.Agent({ proxyEnv: m.globalAgent?.options?.proxyEnv }) }
  // is there nothing left to do but to connect? Standard output and errors are always there. A name not known here: no
  const finished = () => process.getActiveResourcesInfo().every((x) => /^(ConnectWrap|GetAddrInfoReqWrap|CloseReq|PipeWrap|TTYWrap)$/.test(x))
  const send = (to, h, body, signal, last) => bun
    ? origFetch(to, { method: 'POST', headers: h, body, signal, redirect: 'manual' }).then(async (r) => ({ status: r.status, to: r.headers.get('location'), text: await r.text() }))
    : new Promise((ok, no) => {
      const { request, agent } = web[to.protocol]
      request(to, { method: 'POST', headers: { ...h, 'content-length': Buffer.byteLength(body) }, signal, agent }, (r) => {
        let text = ''
        r.setEncoding('utf8').on('data', (d) => { if (text.length < 200) text += d }).on('end', () => ok({ status: r.statusCode, to: r.headers.location, text })).on('error', no)
      }).on('error', no).on('socket', (c) => {
        if (!last) c.unref() // an upload every 10 s does not hold a finished program: beforeExit does, for 2 s
        // unref does not count while it connects (an address behind a firewall that drops): a finished program is let go after 2 s there too
        const held = () => setImmediate(() => { if (c.connecting) finished() ? stop() : c.setTimeout(500, held) })
        c.setTimeout(2000, held)
      }).end(body)
    })
  // follows a redirect, mostly from http to https: sent again as it is (fetch makes a GET of it after a 301 or 302). A 301 or 302 only to the
  // same endpoint on the same host (others are login pages, which take anything and say 200). To another host, with 307 or 308, it goes without
  // the token, and never with it from https to http
  async function post(body, signal, last) {
    let to = new URL(server + '/api/profiles/writeraw'), h = headers, r
    for (let i = 0; i < 5; i++) {
      r = await send(to, h, body, signal, last)
      if (![301, 302, 307, 308].includes(r.status) || !r.to) return r
      const next = new URL(r.to, to), same = next.hostname === to.hostname
      r.text = `moved to ${next.origin}${next.pathname}: set PRIOBY_SERVER to the new address`
      if (!/^https?:$/.test(next.protocol) || r.status < 307 && !(same && next.pathname.endsWith('/api/profiles/writeraw'))) return r
      if (!same || next.protocol < to.protocol) h = { 'content-type': h['content-type'] }
      to = next
    }
    return r
  }
  let since = Date.now()
  let uploading = false // one upload at a time: an upload in flight keeps Node running, so they must not chain
  let stop, hold // ends the upload in flight; the timer that gives it 2 s more when the program ends
  let silent = false // the server did not answer the last upload

  const clock = performance.now.bind(performance), random = Math.random // as they are now: not an app's fake clock or seeded numbers
  // a tally of prioby_async or prioby_calls: ns and n are all its calls since the last upload, stacks those whose stack was taken (stack key ->
  // { frames, ns, n }). calls, p and at are pick()'s
  const all = [], budget = () => ({ calls: 0, p: 1, at: -1 })
  const tally = (kind, op = '', none = NONE) => { const s = { ...budget(), kind, op, none, ns: 0, n: 0, stacks: new Map() }; all.push(s); return s }
  const kinds = {}, kindOf = (kind) => kinds[kind] ||= tally(kind) // the calls without an operation
  const ops = new Map() // operation label -> its tally: the first OPS_MAX get their own, later ones share "other" (cardinality)
  let other, kept = 0 // kept: the stacks in all tallies
  const opOf = (op) => !op ? kindOf('db') : ops.get(op) || (ops.size < OPS_MAX ? ops.set(op, tally('db', op)).get(op) : other ||= tally('db', 'other'))
  const texts = new Map() // SQL text -> its label: an app sends the same ones again and again
  const labelOf = (text) => {
    if (typeof text !== 'string') return ''
    if (text.length > TEXTS_MAX) return sqlOp(text)
    let op = texts.get(text)
    if (op === undefined) { if (texts.size >= TEXTS_MAX) texts.clear(); texts.set(text, op = sqlOp(text)) }
    return op
  }
  const sqlOf = (q) => opOf(labelOf(typeof q === 'string' ? q : q?.text ?? q?.sql)) // pg { text }, mysql2 { sql } or its Query

  // the call sites under a function of ours. The deeper stack only here, so the app's own error stacks keep their limit
  function sites(limit, below) {
    const prep = Error.prepareStackTrace, old = Error.stackTraceLimit
    try {
      Error.prepareStackTrace = (_, cs) => cs
      Error.stackTraceLimit = limit
      const o = {}
      Error.captureStackTrace(o, below)
      return o.stack
    } finally { try { Error.prepareStackTrace = prep; Error.stackTraceLimit = old } catch { /* frozen (--frozen-intrinsics) */ } }
  }
  function capture(w = 1) { // w: how many calls the stack stands for
    try {
      const all = [] // leaf first, like pprof
      let app = false
      for (const c of sites(64, capture)) {
        const file = c.getFileName(), { rt } = about(file)
        if (file === __filename || (app && rt)) continue // the runtime's under another's: trim() would drop it
        app ||= !rt
        all.push(frame(c.getFunctionName() || c.getMethodName(), file, c.getLineNumber(), bun ? c.getColumnNumber() + COL0 : 0))
      }
      const frames = trim(all)
      for (const f of frames) late(f.file)
      if (!frames.length) frames.push(NONE[0]) // only the runtime called it (a bound function in a timer): Parca drops a sample without a stack
      frames.w = w
      return frames
    } catch (e) { warn(`stack: ${e?.message}`); return null }
  }

  // Whether to take this call's stack: 0, or how many calls it stands for. Every call is timed and counted; stacks are taken to a budget for the
  // whole process. In a second with no more than STACKS_S of them every call's is taken: the split between functions is exact. When the last
  // second had more calls, they share the budget: a series with few keeps all its stacks, the busy ones get the same number each, by the same
  // chance for every call. Past the budget (a burst) the chance falls with the calls of this second. A stack counts 1 / chance times, so a
  // function that calls now and then keeps its share next to a burst of another's.
  let second = 0, taken = 0, called = [] // this second, the stacks taken and the series called in it
  function pick(s, t) {
    const now = Math.floor(t / 1000)
    if (now !== second) {
      let left = STACKS_S, n = called.length
      for (const c of called.sort((a, b) => a.calls - b.calls)) {
        const part = Math.min(c.calls, left / n--)
        left -= part
        c.p = part / c.calls
        c.at = second + 1
        c.calls = 0
      }
      second = now; taken = 0; called = []
    }
    if (!s.calls++) { called.push(s); if (s.at !== now) s.p = 1 }
    const p = taken < STACKS_S ? s.p : Math.min(s.p, Math.max(10, STACKS_S / 2 / called.length) / s.calls)
    if (p < 1 && random() >= p) return 0
    taken++
    return 1 / p
  }

  let maker // while a query made earlier runs (drizzle-orm, knex): the stack of the code that made it, or null when that was not taken
  // the stack of the app's call that a library works for (under), or null when that was not taken: kept through the library's awaits, after which
  // the app's function is off the stack. On Node 20 and 22, for the same reason as depth, only in an app with a library that needs it (ctx ||= below)
  const { AsyncLocalStorage } = require('node:async_hooks')
  let ctx = bun || parseInt(process.versions.node, 10) >= 24 ? new AsyncLocalStorage() : undefined
  function take(s, t) { // a call's stack, when it is picked
    if (maker !== undefined) return maker
    const app = ctx?.getStore()
    if (app === null) return null
    const w = pick(s, t)
    if (!w || !app) return w ? capture(w) : null
    // its own when a function of the app's is on it that is not among those that called the library: a hook or a callback of the app's
    const own = app.sure ? null : capture(w * app.w), f = own?.find((f) => !fromLib(f))
    return f && !app.some((g) => g.file === f.file && g.fn === f.fn && (f.fn !== '<anonymous>' || g.line === f.line)) ? own : w === 1 ? app : Object.assign([...app], { w: w * app.w })
  }

  const begin = (s, known) => { const t = clock(), frames = known === undefined ? take(s, t) : known; return { s, frames, t0: frames ? clock() : t } } // without the time the stack took
  // frames null: a call without its stack (not picked, or the capture failed); its time is shared out at the flush
  function end(c) {
    const { s, frames } = c
    if (!s) return // ended before: a callback called twice, an emitter's end after its error
    c.s = null
    try {
      const ns = (clock() - c.t0) * 1e6
      s.ns += ns
      s.n++
      if (!frames) return
      const key = stackKey(frames)
      let e = s.stacks.get(key)
      if (!e) { if (kept >= STACKS_MAX) return; kept++; s.stacks.set(key, e = { frames, ns: 0, n: 0 }) } // past the cap: shared out like the others
      e.ns += ns * frames.w
      e.n += frames.w
    } catch (e) { warn(`record: ${e?.message}`) }
  }

  // runs the app's (or a library's) code with depth d. Its name marks, in a Bun CPU sample, the app's code the SDK runs.
  function runApp(d, fn, self, args) {
    const o = depth
    depth = d
    try { return fn.apply(self, args) } finally { depth = o }
  }

  // what a wrapper stands for shows on it: name, length and what others put there (the path of a gRPC method, fetch.preconnect)
  const keep = (w, fn) => Object.defineProperties(w, Object.getOwnPropertyDescriptors(fn))

  // a pool's connect/getConnection: when a recorded call (pg Pool.query, mysql2 Pool.query) asks for a connection, the
  // query the pool then makes on it, from this callback, is part of the recorded call
  const carry = (fn) => keep(function (...a) {
    const cb = a.length - 1
    if (depth && typeof a[cb] === 'function') { const orig = a[cb]; a[cb] = function (...b) { return runApp(1, orig, this, b) } }
    return fn.apply(this, a)
  }, fn)

  // with Prisma, the queries of its driver adapters are a part of its own recorded calls: told by the file that makes them, a few frames up when
  // OpenTelemetry has wrapped the call
  const adapter = (fn) => { try { return sites(10, fn).some((c) => /[\\/]@prisma[\\/]adapter-/.test(c.getFileName())) } catch { return false } }

  function wrap(kind, fn, seriesOf = () => kindOf(kind)) {
    const w = keep(function (...args) {
      if (depth) return fn.apply(this, args)
      if (prisma && kind === 'db' && maker === undefined && adapter(w)) return runApp(1, fn, this, args)
      let s
      try { s = seriesOf(args) } catch (e) { warn(`operation: ${e?.message}`); s = kindOf(kind) }
      const c = begin(s)
      const cb = typeof args.at(-1) === 'function' ? args.length - 1 : -1
      // the app's callback runs outside the recorded call, so the calls it makes are recorded too
      if (cb >= 0) { const orig = args[cb]; args[cb] = function (...a) { end(c); return runApp(0, orig, this, a) } }
      let r
      try { r = runApp(1, fn, this, args) } catch (e) { end(c); throw e }
      // an emitter (mysql2 or pg query without a callback) ends with 'end', a stream that is not read to its end with 'close', or with 'error'
      // alone, which only a monitor sees without taking it from the app; mysql2's has a then() that throws
      if (cb < 0 && r) {
        if (typeof r.once === 'function') for (const ev of ['end', 'close', errorMonitor]) r.once(ev, () => end(c))
        else if (bun && Bun.peek.status(r) === 'rejected') end(c) // at once (fetch of a bad URL): Bun 1.3 does not report it when nobody handles it, and would report a new promise
        // a new promise, not a handler on the app's: a rejection the app does not handle stays unhandled
        else if (typeof r.then === 'function') return r.then((v) => { end(c); return v }, (e) => { end(c); throw e })
      }
      return r
    }, fn)
    return w
  }

  const wrapSync = (kind, fn) => keep(function (...args) { // a call that blocks the thread until it returns (fs.fsyncSync)
    if (depth) return fn.apply(this, args)
    const c = begin(kindOf(kind))
    try { return fn.apply(this, args) } finally { end(c) }
  }, fn)

  // http/https.request and .get (axios, got, node-fetch, ...): time until the request closes, i.e. the response has
  // ended. Only 'close' is listened to: an 'error' or 'response' listener would change what the app sees.
  const wrapRequest = (fn) => keep(function (...args) {
    if (depth) return fn.apply(this, args)
    const c = begin(kindOf('http')), req = runApp(1, fn, this, args)
    try { req.once('close', () => end(c)) } catch (e) { warn(`http: ${e?.message}`) }
    return req
  }, fn)

  // --- libraries that call their client later, when the app's function has left the stack ---
  // a stack from the app's own function on, without the library's in front of it; undefined when it has none of the app's
  function fromApp(frames) {
    const i = frames ? frames.findIndex((f) => !fromLib(f)) : 0
    return i > 0 ? Object.assign(frames.slice(i), { w: frames.w }) : i < 0 ? undefined : frames
  }
  // runs fn with the stack that the calls it makes get: those before its first await by maker, the later ones by ctx
  function under(frames, fn, self, args) {
    const o = maker
    maker = frames
    try { return ctx ? ctx.run(frames, () => fn.apply(self, args)) : fn.apply(self, args) } finally { maker = o }
  }
  // a query is an object made in the app's call and run when it is awaited, from a microtask: its stack is taken when it is made
  const made = new WeakMap() // query -> that stack, null when it was not taken
  const make = (q, s) => { const f = take(s, clock()); made.set(q, fromApp(f) ?? f) } // one that a library makes for itself: the library's
  const onMake = (C, field, note) => { // its constructor assigns the field: a setter on the prototype sees it, and makes it the object's own
    let v
    const Own = class extends function (o) { return o } { [field] = v } // adds the field to the object it is given: a twentieth of defineProperty's time in V8
    Object.defineProperty(C.prototype, field, { configurable: true, set(x) { v = x; new Own(this); if (!depth) note(this, x) } })
  }
  const marked = (C, field, s = budget()) => onMake(C, field, (q) => make(q, s))
  const runs = (C, k, of = (q) => q) => { // the method that runs the query (of: where to find it, in its object or its arguments)
    const fn = C.prototype[k]
    C.prototype[k] = keep(function (...a) {
      const f = made.get(of(this, a))
      return f === undefined ? fn.apply(this, a) : k === 'then' ? under(f, fn, this, []).then(...a) : under(f, fn, this, a) // then's handlers are the app's
    }, fn)
  }
  // a method with async steps of its own: the first one the app calls gives its stack to all of them. The functions a transaction is given are
  // the app's again
  const enter = (fn, s = budget(), tx = /ransaction$/.test(fn.name)) => keep(function (...args) {
    if (tx) args = args.map((a) => typeof a === 'function' ? function (...b) { return under(undefined, a, this, b) } : a)
    return depth || ctx.getStore() !== undefined ? fn.apply(this, args) : under(fromApp(take(s, clock())), fn, this, args)
  }, fn)
  const Async = (async () => {}).constructor
  const methods = (C) => { // every async one of a class. Without ctx, V8's own `at async` frames name the function that awaits it
    if (ctx) for (const o of [C, C.prototype]) for (const k of Object.getOwnPropertyNames(o)) { const { value } = Object.getOwnPropertyDescriptor(o, k); if (value instanceof Async) o[k] = enter(value) }
  }
  const classes = (x) => { for (const C of Object.values(x)) if (typeof C === 'function' && C.prototype) methods(C) }

  // --- the client libraries: file in node_modules -> [name, hook] ---
  // Hooked as the app loads that file: a library the app does not use costs nothing, and OpenTelemetry finds none of them loaded when it starts
  // after the SDK. Never by a package's main file: Bun does not tell of a file that an ES module imports, only of those it requires
  const libs = new Map(), lib = (name, files, hook) => { for (const f of files.split(' ')) libs.set(f, [name, hook]) } // a hook that finds nothing to hook gives false
  const sql = (P) => ['query', 'execute'].filter((k) => Object.hasOwn(P, k) && (P[k] = wrap('db', P[k], (a) => sqlOf(a[0])))).length > 0 // false: they are in a base class, of another file
  lib('pg', 'pg/lib/client.js', (C) => sql(C.prototype))
  lib('pg', 'pg-pool/index.js', ({ prototype: P }) => { P.connect = carry(P.connect); return sql(P) }) // Pool.query's own Client.query
  // callback API; mysql2/promise calls these with a callback too
  lib('mysql2', 'mysql2/lib/connection.js mysql2/lib/base/connection.js mysql2/lib/pool.js mysql2/lib/base/pool.js', ({ prototype: P }) => { if (Object.hasOwn(P, 'getConnection')) P.getConnection = carry(P.getConnection); return sql(P) })
  const sent = Symbol('prioby') // a command sent again (offline queue at connect, cluster redirect) is timed once, from its first send
  lib('ioredis', 'ioredis/built/Redis.js ioredis/built/redis/index.js ioredis/built/cluster/index.js', ({ default: { prototype: P } }) => {
    const send = P.sendCommand
    P.sendCommand = keep(function (command, ...rest) {
      if (depth || !command || typeof command !== 'object' || command[sent]) return send.call(this, command, ...rest)
      command[sent] = true
      const c = begin(opOf(String(command.name || '').toUpperCase()), made.get(command))
      // the time ends in the command's own resolve or reject, so the app gets ioredis's own promise: what happens to an error nobody
      // handles stays as it is without the SDK (ioredis gives a pipeline's to exec(), and Bun before 1.5 does not report the others)
      for (const k of ['resolve', 'reject']) { const f = command[k]; command[k] = function (v) { end(c); return f.call(this, v) } }
      return runApp(1, send, this, [command, ...rest])
    }, send)
  })
  lib('ioredis', 'ioredis/built/Pipeline.js ioredis/built/pipeline.js', ({ default: { prototype: P } }) => { // enableAutoPipelining: sent after the app's call
    const add = P.sendCommand, s = budget()
    P.sendCommand = keep(function (...a) { if (this.options?.enableAutoPipelining) make(a[0], s); return add.apply(this, a) }, add)
  })
  // every Collection, Db and cursor call goes through executeOperation, read from the module object at each call
  lib('mongodb', 'mongodb/lib/operations/execute_operation.js', (eo, m) => {
    const part = Symbol('prioby') // drivers 4 and 5 run a bulk write as operations inside an operation, each with a copy of its options: only the outer one is recorded
    const old = typeof eo === 'function', run = old ? eo : eo.executeOperation, timed = wrap('db', run, ([, o]) => {
      const n = o.commandName || o.constructor.name.replace(/Operation$/, '').replace(/^./, (c) => c.toLowerCase())
      if (/^(?:insertMany|bulkWrite)/.test(n) && o.options) o.options[part] = true
      const c = typeof o.target === 'string' ? o.target : o.collectionName ?? o.collection?.collectionName ?? o.ns?.collection // target: aggregate's, which countDocuments uses too
      return opOf(c && c !== '$cmd' ? `${c}.${n}` : n)
    })
    const w = keep(function (...a) { return (a[1]?.options?.[part] ? run : timed).apply(this, a) }, run)
    if (old) m.exports = w; else eo.executeOperation = w // old: driver 3
  })
  // Generated clients call a copy of Client.prototype.makeUnaryRequest taken when grpc-js loaded, so the unary methods of each client
  // class are wrapped where the classes are made
  lib('@grpc/grpc-js', '@grpc/grpc-js/build/src/make-client.js', (mc) => {
    const timed = (Ctor) => {
      for (const [name, d] of Object.entries(Ctor?.service || {})) {
        if (d.requestStream || d.responseStream) continue
        for (const n of new Set([name, d.originalName])) if (n && typeof Ctor.prototype[n] === 'function') Ctor.prototype[n] = wrap('grpc', Ctor.prototype[n]) // the reply comes to the callback, the last argument
      }
      return Ctor
    }
    const walk = (o) => { for (const v of Object.values(o || {})) typeof v === 'function' ? timed(v) : v && typeof v === 'object' && !v.format && walk(v); return o }
    const ctor = mc.makeClientConstructor, load = mc.loadPackageDefinition
    mc.makeClientConstructor = function (...a) { return timed(ctor.apply(this, a)) }
    mc.loadPackageDefinition = function (...a) { return walk(load.apply(this, a)) }
  })
  // undici's own API (Elasticsearch 8 and others): request() of every Client, Pool and Agent, and the module's request() and fetch()
  lib('undici', 'undici/index.js', (un) => {
    un.Dispatcher.prototype.request = wrap('http', un.Dispatcher.prototype.request)
    for (const k of ['request', 'fetch']) if (un[k]) un[k] = wrap('http', un[k])
  })
  // node-redis 5 and 6: every command goes through sendCommand(args). 4: each command method (GET and get) calls a private send through
  // commandsExecutor, taken when the class was made, so the methods themselves are wrapped
  lib('redis', '@redis/client/dist/lib/client/index.js', ({ default: { prototype: P } }, m, file) => {
    if (P.commandsExecutor) for (const k of Object.keys(require(path.join(path.dirname(file), 'commands.js')).default)) if (typeof P[k] === 'function') P[k] = wrap('db', P[k], () => opOf(k.toUpperCase()))
    for (const k of ['multiExecutor', '_executeMulti', '_executePipeline']) if (P[k]) P[k] = wrap('db', P[k]) // multi().exec() and pipelines: 4, then 5 and 6
    P.sendCommand = wrap('db', P.sendCommand, (a) => opOf(String(a[0]?.[0] ?? '').toUpperCase()))
  })

  // lazy queries (postgres.js, Bun.sql): the time runs from the first then(), which `await` calls from a microtask, to settling. Its operation
  // takes one of the OPS_MAX labels only when it runs: a query may be a part of another
  const born = new WeakMap(), unborn = budget() // query -> { op, frames }, frames null: timed, no stack
  const bear = (q, text) => { const op = labelOf(Array.isArray(text) ? text.join('?') : text); born.set(q, { op, frames: take(ops.get(op) || unborn, clock()) }) }
  const lazy = (P) => {
    const then = P.then
    P.then = keep(function (ok, no) {
      const b = born.get(this)
      if (!b) return then.call(this, ok, no)
      born.delete(this) // timed once
      const c = { s: opOf(b.op), frames: b.frames, t0: clock() }
      // a handler the app did not pass (.catch(log) passes one only) does what then() does without it, so a rejection the app does not
      // handle stays unhandled
      return then.call(this, (v) => { end(c); return typeof ok === 'function' ? ok(v) : v }, (e) => { end(c); if (typeof no === 'function') return no(e); throw e })
    }, then)
  }
  lib('postgres', 'postgres/src/query.js postgres/cjs/src/query.js', ({ Query }) => { onMake(Query, 'strings', bear); lazy(Query.prototype) })

  // Prisma: every model call and $queryRaw makes a lazy PrismaPromise through the client's own _createPrismaPromise, in the app's call: each new
  // client gets a wrapped one. The stack is taken there, without the runtime's frames; the time runs from the first then()
  let prisma = false // Prisma is timed by its own hook: the driver calls of its adapters (pg, mysql2) are not counted again
  lib('prisma', ['library', 'client', 'binary', 'edge', 'wasm', 'wasm-engine-edge', 'wasm-compiler-edge'].map((f) => `@prisma/client/runtime/${f}.js`).join(' '), (x, m, file) => {
    const known = new WeakSet(), { getPrismaClient } = x, dir = path.dirname(file)
    if (typeof getPrismaClient !== 'function') return false
    const timed = (p, op) => { // op: "Order.findMany"
      if (depth || p?.[Symbol.toStringTag] !== 'PrismaPromise' || known.has(p)) return p // known: a method of the app's on tx returns the promise of one of Prisma's
      known.add(p)
      const { then, requestTransaction: run } = p, s = opOf(op), f = take(s, clock()), frames = f && Object.assign(f.filter((f) => path.dirname(f.file) !== dir), { w: f.w })
      const timer = () => { const c = { s, frames, t0: clock() }; return [(v) => { end(c); return v }, (e) => { end(c); throw e }] }
      return Object.assign(p, {
        // timed once. The app's handlers go on the promise that comes back: V8 finds the `at async` lines of an error's stack through native handlers only
        then(ok, no) { p.then = then; return then.call(this, ...timer()).then(ok, no) },
        catch(no) { return this.then(undefined, no) }, // Prisma's own do not go through then()
        finally(f) { return this.then().finally(f) },
        requestTransaction(...a) { const t = timer(); return run.apply(this, a).then(...t) }, // in $transaction([...])
      })
    }
    // $transaction(async (tx) => ...): Prisma gives tx a _createPrismaPromise of its own, out of reach, so the calls on tx are wrapped
    const timedTx = (tx) => new Proxy(tx, { get(_, k) {
      const v = tx[k]
      if (/^\$(?:query|execute)Raw/.test(String(k))) return (...a) => timed(v.apply(tx, a))
      if (typeof v?.findMany !== 'function') return v
      const model = Object.keys(tx._runtimeDataModel?.models || {}).find((m) => m[0].toLowerCase() + m.slice(1) === k) || k
      // its name: Prisma's error messages give the first place on the stack whose name has no `Proxy.` in it
      return new Proxy(v, { get(_, m, self) { const n = `Proxy.${String(m)}`; return typeof v[m] === 'function' ? { [n]: (...a) => timed(v[m].apply(self, a), `${model}.${String(m)}`) }[n] : v[m] } })
    } })
    const watched = (C) => C.prototype.constructor = new Proxy(C, { construct(t, a, nt) {
      const c = Reflect.construct(t, a, nt) // a proxy of the client: the client is its _originalClient
      try {
        const o = c._originalClient || c, make = o._createPrismaPromise, inTx = o._transactionWithCallback
        if (typeof make === 'function') {
          o._createPrismaPromise = function (cb, meta) { // meta: from Prisma 6 on, for model calls. Prisma's own, with _executeRequest (a query extension's query(args)), is a part of the call that is timed
            const p = make.call(this, cb, meta)
            return !meta && /_executeRequest/.test(cb) ? p : timed(p, meta?.model && meta.action ? `${meta.model}.${meta.action}` : '')
          }
          prisma = true
        }
        if (typeof inTx === 'function') o._transactionWithCallback = function ({ callback, ...a }) { return inTx.call(this, { ...a, callback: (tx) => callback(timedTx(tx)) }) }
      } catch (e) { warn(`prisma: ${e?.message}`) }
      return c
    } })
    // getPrismaClient makes the client's class, of a client in node_modules and of one generated into the app's source. The exports cannot be
    // changed, and an import takes them as they are once the file has run: so replaced now
    m.exports = Object.defineProperties({}, { ...Object.getOwnPropertyDescriptors(x), getPrismaClient: { value: (...a) => watched(getPrismaClient(...a)), enumerable: true } })
  })

  // drizzle-orm: `await db.select()...` calls the driver from the query's then(). Its stack is taken in the constructor: super() looks its class's
  // parent up at each call, so from a class's first query on, one of ours is between
  lib('drizzle-orm', 'drizzle-orm/query-promise.js drizzle-orm/query-promise.cjs', ({ QueryPromise }) => {
    const seen = new WeakSet(), shared = new Map()
    const watch = (C) => { // C: the class of a query
      let A = C, B = Object.getPrototypeOf(C)
      while (Object.getPrototypeOf(B) !== Function.prototype) { A = B; B = Object.getPrototypeOf(B) } // B: the first class of all, A: the one that extends it
      seen.add(C)
      if (A !== C && seen.has(A)) return // ours is there already
      const O = class extends B { constructor(...a) { super(...a); const n = new.target.name; make(this, shared.get(n) || shared.set(n, budget()).get(n)) } }
      seen.add(O)
      Object.setPrototypeOf(A, O)
    }
    runs(QueryPromise, 'then')
    const then = QueryPromise.prototype.then
    QueryPromise.prototype.then = keep(function (ok, no) {
      try { if (!seen.has(this.constructor)) watch(this.constructor) } catch (e) { warn(`drizzle-orm: ${e?.message}`) }
      return then.call(this, ok, no)
    }, then)
  })

  lib('drizzle-orm', ['pg', 'mysql'].flatMap((d) => ['js', 'cjs'].map((x) => `drizzle-orm/${d}-core/query-builders/count.${x}`)).join(' '), (x) => { const [C] = Object.values(x); marked(C, 'queryChunks'); runs(C, 'then') }) // db.$count()

  // the others call one of the clients above, or fetch or http, for the app: only the function that called them is to be found
  lib('knex', 'knex/lib/query/querybuilder.js knex/lib/raw.js knex/lib/schema/builder.js', (C) => marked(C, 'client'))
  lib('knex', 'knex/lib/execution/transaction.js knex/lib/dialects/mysql/transaction.js knex/lib/dialects/mysql2/transaction.js', (C) => { marked(C, 'client'); runs(C, 'query') }) // its BEGIN and COMMIT
  lib('knex', 'knex/lib/execution/runner.js', (C) => {
    runs(C, 'query', (r) => r.builder)
    const get = C.prototype.ensureConnection // a stream's query is sent in its callback
    C.prototype.ensureConnection = keep(function (cb, ...a) { const q = this.builder; return get.call(this, made.has(q) ? (...b) => under(made.get(q), cb, undefined, b) : cb, ...a) }, get)
  })
  lib('objection', 'objection/lib/queryBuilder/QueryBuilder.js', ({ QueryBuilder: C }) => { marked(C, '_modelClass'); runs(C, 'execute') })
  lib('mongoose', 'mongoose/lib/query.js', (C) => { marked(C, '_hooks'); for (const [k, v] of Object.entries(C.prototype)) if (k === 'exec' || k === 'cursor' || v?.name === '_wrappedThunk') runs(C, k) }) // 5 and 6 send it from a thunk, after a callback
  lib('mongoose', 'mongoose/lib/aggregate.js', (C) => { marked(C, '_pipeline'); for (const k of ['exec', 'cursor']) runs(C, k) })
  lib('mongoose', 'mongoose/lib/cursor/queryCursor.js mongoose/lib/cursor/aggregationCursor.js', (C) => {
    const { once } = C.prototype
    methods(C)
    marked(C, 'cursor')
    C.prototype.once = keep(function (ev, f) { const q = made.get(this); return once.call(this, ev, ev === 'cursor' && q !== undefined ? (...a) => under(q, f, this, a) : f) }, once) // its first find is sent in there
  })
  lib('mongoose', 'mongoose/lib/model.js', (C) => {
    const { prototype: P, insertMany, bulkWrite } = C, { save } = P, s = budget()
    methods(C)
    if (!P.$__handleSave) return // up to 8 these go through callbacks, which no `at async` line gets over: the document and the options lead to the stack
    P.save = P.$save = keep(function (...a) { make(this, s); return save.apply(this, a) }, save)
    runs(C, '$__handleSave')
    for (const [k, fn] of Object.entries({ insertMany, bulkWrite })) C[k] = keep(function (docs, o, ...a) { if (typeof o !== 'function') make(o = { ...o }, s); return fn.call(this, docs, o, ...a) }, fn)
  })
  lib('mongoose', 'mongoose/lib/drivers/node-mongodb-native/collection.js', (C) => { for (const k of ['insertMany', 'bulkWrite']) runs(C, k, (_, a) => a[1]) })
  lib('sequelize', 'sequelize/lib/sequelize.js sequelize/lib/model.js sequelize/lib/transaction.js', methods)
  lib('typeorm', ['data-source/DataSource', 'entity-manager/EntityManager', 'repository/Repository', 'persistence/EntityPersistExecutor', 'driver/postgres/PostgresQueryRunner', 'driver/mysql/MysqlQueryRunner',
    ...['', 'Select', 'Insert', 'Update', 'Delete', 'SoftDelete'].map((k) => `query-builder/${k}QueryBuilder`)].map((f) => `typeorm/${f}.js`).join(' '), classes)
  lib('kysely', ['cjs/', 'esm/', ''].flatMap((d) => ['default', 'single'].map((k) => `kysely/dist/${d}driver/${k}-connection-provider.js`)).join(' '), (x) => { // the consumer it is given sends the query, after an await
    const [{ prototype: P }] = Object.values(x), provide = P.provideConnection, s = budget()
    P.provideConnection = keep(function (consumer, ...a) {
      const o = maker
      maker = undefined // in a function that the app gave to connection().execute(): its calls are new ones
      const frames = fromApp(take(s, clock()))
      maker = o
      return provide.call(this, (...b) => under(frames, consumer, undefined, b), ...a)
    }, provide)
  })
  lib('supabase', ['cjs/PostgrestBuilder.js', 'main/PostgrestBuilder.js', 'module/PostgrestBuilder.js', 'index.cjs', 'index.mjs'].map((f) => `@supabase/postgrest-js/dist/${f}`).join(' '), (x) => { // calls fetch after an await
    ctx ||= new AsyncLocalStorage()
    const C = x.PostgrestBuilder || x.default
    marked(C, 'url')
    runs(C, 'then')
  })
  lib('ky', 'ky/distribution/core/Ky.js', ({ Ky }) => { if (ctx) Ky.create = enter(Ky.create) })
  lib('got', 'got/dist/source/core/index.js', ({ default: C }) => { // each try is a request object, sent after an await
    ctx ||= new AsyncLocalStorage()
    const s = budget(), { flush } = C.prototype
    if (flush) C.prototype.flush = keep(function () { make(this, s); return flush.call(this) }, flush) // called where the request is made
    else marked(C, 'requestInitialized', s) // got 11
    runs(C, '_makeRequest')
  })
  // clients of web services: this method of theirs runs in the app's call, and sends the request after an await
  const sends = (name, k, files) => {
    const hook = (x) => {
      const C = Object.values(x).find((C) => Object.hasOwn(C?.prototype || {}, k))
      if (!C) return false
      ctx ||= new AsyncLocalStorage()
      C.prototype[k] = enter(C.prototype[k])
    }
    lib(name, files, hook)
    return hook
  }
  for (const id of ['openai', '@anthropic-ai/sdk']) sends(id, 'request', ['client', 'core'].flatMap((f) => [`${id}/${f}.js`, `${id}/${f}.mjs`]).join(' '))
  sends('stripe', '_request', 'stripe/cjs/RequestSender.js stripe/esm/RequestSender.js')
  sends('gaxios', 'request', 'gaxios/build/cjs/src/gaxios.js gaxios/build/esm/src/gaxios.js gaxios/build/src/gaxios.js') // Google's clients
  if (bun) { // V8 finds the app's function for these by itself
    const axios = sends('axios', '_request', 'axios/dist/node/axios.cjs') // with interceptors
    lib('axios', 'axios/lib/core/dispatchRequest.js', (x, m, file) => axios(require(path.join(path.dirname(file), 'Axios.js'))))
    sends('@aws-sdk', 'send', '@smithy/core/dist-cjs/submodules/client/index.js @smithy/smithy-client/dist-cjs/index.js')
    lib('@google/genai', '@google/genai/dist/node/index.mjs @google/genai/dist/node/index.cjs', classes)
  }
  lib('superagent', 'superagent/lib/node/index.js', ({ Request: C }) => { marked(C, 'method'); runs(C, 'end') })

  const libOf = (file) => {
    const i = file.lastIndexOf('node_modules')
    if (i >= 0) return libs.get(file.slice(i + 13).replaceAll('\\', '/'))
    const copy = /[\\/]runtime[\\/]([\w-]+\.js)$/.exec(file)?.[1] // of Prisma's runtime, next to a client generated into an output folder
    return copy && libs.get('@prisma/client/runtime/' + copy)
  }
  const done = new Map(), hooked = new Set() // files with their exports, before and after the hook; names of libraries
  // the startup line comes a second after the start, or at the end of a shorter program: with the libraries the app has loaded by then
  let told // how many of them the log has named
  const tell = () => {
    const names = [...hooked].slice(told || 0)
    if (told === undefined) console.error(`prioby: sdk ${VERSION} on, sending to ${hide(server)}; hooks: ${[...names, ...builtins].join(', ') || 'none'}; memory: ${heap}`)
    else if (names.length) console.error(`prioby: also hooked: ${names.join(', ')}`)
    told = hooked.size
  }
  function loaded(file, m) {
    const l = libOf(file)
    if (!l || done.get(file)?.includes(m.exports)) return // else it is new, or loaded again with new exports (`bun --hot`)
    const was = m.exports
    done.set(file, [was])
    try { if (l[1](was, m, file) === false) return } catch (e) { console.error(`prioby: ${l[0]} is not hooked: ${e?.message}`); return } finally { done.set(file, [was, m.exports]) }
    if (hooked.has(l[0])) return
    hooked.add(l[0])
    if (told !== undefined) setTimeout(tell, 1000).unref()
  }
  const use = (file) => { try { loaded(file, { exports: require(file) }) } catch { /* none, or an ES module on Node before 20.19 */ } }
  // a library that was loaded as an ES module, which nothing tells of (kysely, got, ky, supabase): hooked when a file of it is first on a stack, so
  // from its second call on
  function late(f) {
    const a = about(f)
    if (a.seen) return
    a.seen = true
    if (!libOf(f)) return
    const file = f.startsWith('file:') ? require('node:url').fileURLToPath(f) : f
    if (!done.has(file)) { use(file); if (!done.has(file)) done.set(file, []) }
  }

  const M = require('node:module')
  // PRIOBY_COUNT=fn1,fn2: calls and time of the app's own functions with these names (spec §6). Each of the app's files
  // (not node_modules) gets, for a declaration `function NAME(` at the start of a line, `NAME = timed(NAME)` put in
  // front of its first line: declared functions exist before a file's first line runs, so every caller, and every
  // route registered with the function, gets the timed one. Same line numbers: the text goes on line 1.
  const listed = (process.env.PRIOBY_COUNT || '').split(',').map((s) => s.trim()).filter(Boolean)
  let countNames = listed.filter((s) => /^[\p{ID_Start}_$][\p{ID_Continue}$]*$/u.test(s))
  const left = listed.filter((s) => !countNames.includes(s)) // such as Repo.save, which the other SDKs take
  if (left.length && !bun && isMainThread) console.error(`prioby: PRIOBY_COUNT: not counted: ${left.join(', ')} (Node counts only functions declared at the top level of a file, by their plain names)`)
  if (bun) {
    // its runtime plugins load every file they match as an ES module, which breaks CommonJS files, and Node's module hooks do not run
    if (listed.length && isMainThread) console.error('prioby: PRIOBY_COUNT is not available under Bun')
    countNames = []
    const js = M._extensions['.js']
    M._extensions['.js'] = function (m, file) { const r = runApp(depth, js, this, [m, file]); loaded(file, m); return r }
  } else {
    const compile = M.prototype._compile // of every CommonJS file, also one that an ES module imports
    M.prototype._compile = function (content, file, ...rest) {
      try { if (countNames.length && !file.includes('node_modules')) content = countSrc(content, file, countNames) } catch (e) { warn(`count: ${e?.message}`) }
      const r = compile.call(this, content, file, ...rest)
      loaded(file, this)
      return r
    }
  }
  const found = new Set() // of countNames
  if (countNames.length) try {
    globalThis[Symbol.for('prioby.count')] = (fn, name, file, line) => { found.add(name); return counted(fn, { fn: name, file: place(file), line }) }
    const esm = (url, src) => url.startsWith('file:') && !url.includes('/node_modules/') ? countSrc(typeof src === 'string' ? src : new TextDecoder().decode(src), url, countNames) : src
    if (M.registerHooks) { // ES modules, in this thread (Node >= 22.15)
      M.registerHooks({ load(url, ctx, next) { const r = next(url, ctx); return r.format === 'module' ? { ...r, source: esm(url, r.source) } : r } })
    } else { // Node 20, 22.0-22.14: hooks run in a loader thread, so it gets its own copy of countSrc
      M.register('data:text/javascript,' + encodeURIComponent(`let names; export function initialize(d) { names = d }
        ${countSrc}
        export async function load(url, ctx, next) { const r = await next(url, ctx)
          if (r.format !== 'module' || !url.startsWith('file:') || url.includes('/node_modules/')) return r
          return { ...r, source: countSrc(typeof r.source === 'string' ? r.source : new TextDecoder().decode(r.source), url, names) } }`), { data: countNames })
    }
  } catch (e) { warn(`count: ${e?.message}`); countNames = [] }
  for (const [file, m] of Object.entries(require.cache)) if (m?.loaded) loaded(file, m) // loaded before the SDK

  // What no hook sees in time is loaded now, when the app has it: the ES modules of drizzle-orm (its classes take a copy of then() as they load)
  // and of postgres.js (no call of it is on a stack taken here), and under Bun Prisma's runtime, which a client in the app's source imports.
  // The app's packages are looked up from the entry file, the cwd, and the packages of a monorepo linked there: with pnpm and Bun's
  // isolated installs each has its own. In Bun only where a node_modules folder is there or above: elsewhere it installs a package it
  // cannot find from npm (seconds at startup, and the package then loads into the app)
  const roots = []
  const root = (dir) => {
    let d = dir
    while (!fs.existsSync(path.join(d, 'node_modules')) && d !== path.dirname(d)) d = path.dirname(d)
    if (!fs.existsSync(path.join(d, 'node_modules'))) { if (bun) return; d = dir } // Node: Yarn's PnP has none
    if (roots.includes(d)) return
    roots.push(d)
    const linked = (nm) => { // the real paths of the links in a node_modules folder and its @scope folders
      try { return fs.readdirSync(nm, { withFileTypes: true }).flatMap((e) => { const p = path.join(nm, e.name); try { return e.isSymbolicLink() ? fs.realpathSync(p) : e.name[0] === '@' ? linked(p) : [] } catch { return [] } }) } catch { return [] }
    }
    for (const p of linked(path.join(d, 'node_modules'))) if (!/[\\/]node_modules[\\/]/.test(p)) root(p)
  }
  let entry = (bun && Bun.main) || process.argv[1] || ''
  try { entry = fs.realpathSync(entry); if (fs.statSync(entry).isDirectory()) entry = path.join(entry, 'index.js') } catch { /* no such file: given without its extension, or bun -e */ } // `node apps/api`, or a link to the file
  if (path.isAbsolute(entry) && !/[\\/]node_modules[\\/]/.test(entry)) root(path.dirname(entry)) // not a tool that starts the app (next, pm2)
  root(process.cwd())
  const first = (id, files) => {
    let at
    try { at = require.resolve(id, { paths: roots }) } catch (e) { at = e?.path } // its package.json, when an image has only the files that are used (Next.js standalone, Nitro) and so no main file
    if (at) for (const f of files) use(path.join(at.slice(0, at.lastIndexOf(id) + id.length), f))
  }
  const before = hooked.size
  if (roots.length) {
    first('drizzle-orm', ['query-promise.js', 'query-promise.cjs']) // the copies that import and require() load
    first('postgres', ['cjs/src/query.js', 'src/query.js'])
    if (bun) first('@prisma/client', ['runtime/library.js', 'runtime/client.js'])
  }
  // after an edit `bun --hot` runs the libraries again too, with new classes: nothing tells of the ES modules among them
  if (bun && process.execArgv.includes('--hot')) setInterval(() => {
    for (const file of done.keys()) use(file)
    module.children?.splice(0) // Bun adds each new copy here, and would never free the old ones; a bundle has none
  }, 1000).unref()
  const early = new Set([...hooked].slice(before))

  // --- the runtime's own clients ---
  const builtins = []
  if (bun) {
    try { // Bun.sql: its Query keeps its strings in class fields (no setter runs), so the sql functions are wrapped instead;
      // `import { sql, SQL } from "bun"` reads Bun.sql and Bun.SQL as they are when the app's import runs
      const tag = (fn, file) => new Proxy(fn, {
        apply(t, self, a) { const q = Reflect.apply(t, self, a); if (typeof q?.then === 'function' && !depth) bear(q, file ? '' : a[0]); return q },
        get(t, k) {
          const v = Reflect.get(t, k)
          if (typeof v !== 'function') return v
          if (k === 'unsafe' || k === 'file') return tag(v.bind(t), k === 'file')
          if (k === 'begin' || k === 'transaction' || k === 'savepoint') return (...a) => v.apply(t, a.map((x) => typeof x === 'function' ? (tx, ...r) => x(tag(tx), ...r) : x))
          if (k === 'reserve') return (...a) => v.apply(t, a).then(tag)
          return v
        },
      })
      const S = Bun.SQL, q = new S('postgres://x@127.0.0.1:1/x')`select 1` // never awaited: never connects
      Bun.SQL = new Proxy(S, { construct: (t, a, nt) => tag(Reflect.construct(t, a, nt)), apply: (t, self, a) => tag(Reflect.apply(t, self, a)) })
      Bun.sql = tag(Bun.sql)
      lazy(Object.getPrototypeOf(q))
      builtins.push('Bun.sql')
    } catch (e) { warn(`Bun.sql: ${e?.message}`) }
    try { // Bun.redis / RedisClient: every command is its own native method
      const P = Bun.RedisClient.prototype, skip = new Set(['constructor', 'connect', 'close', 'duplicate', 'subscribe', 'unsubscribe', 'psubscribe', 'punsubscribe'])
      for (const k of Object.getOwnPropertyNames(P)) { const d = Object.getOwnPropertyDescriptor(P, k); if (!skip.has(k) && typeof d.value === 'function') P[k] = wrap('db', d.value, (a) => opOf((k === 'send' ? String(a[0]) : k).toUpperCase())) }
      builtins.push('Bun.redis')
    } catch (e) { warn(`Bun.redis: ${e?.message}`) }
    for (const id of ['undici', 'node-fetch']) try { // Bun has its own of these two
      const m = require(id)
      for (const k of ['request', 'fetch', 'default']) if (typeof m[k] === 'function') m[k] = wrap('http', m[k])
      if (typeof m === 'function') (require.cache[id].exports = m.default).default = m.default // node-fetch: require() gives the function
    } catch (e) { warn(`${id}: ${e?.message}`) }
  }
  if (origFetch) { globalThis.fetch = wrap('http', origFetch); builtins.push('fetch') } // undici: does not go through http.request
  // Next.js sets this symbol and then a fetch of its own, which calls ours after an await, from the app's bundle: its functions look like the app's
  let next
  Object.defineProperty(globalThis, Symbol.for('next-patch'), { configurable: true, get: () => next, set(v) {
    next = v
    if (v) queueMicrotask(() => {
      ctx ||= new AsyncLocalStorage() // as Next.js has several
      const { fetch } = globalThis, s = budget()
      globalThis.fetch = keep(function (...a) {
        const f = depth || ctx.getStore() !== undefined ? undefined : fromApp(take(s, clock()))
        return f === undefined ? fetch.apply(this, a) : under(f && Object.assign([...f], { w: f.w, sure: true }), fetch, this, a)
      }, fetch)
    })
  } })
  for (const name of ['http', 'https']) {
    try {
      const m = require(`node:${name}`)
      m.request = wrapRequest(m.request)
      m.get = wrapRequest(m.get) // calls the module's own request, not the export: not counted twice
      builtins.push(name)
    } catch (e) { warn(`${name}: ${e?.message}`) }
  }
  try { // file syncs: the callback, Sync and FileHandle (fs/promises) forms; Bun: the collector counts them but cannot name JSC frames
    const open = fs.promises.open
    for (const m of ['fsync', 'fdatasync']) { fs[m] = wrap('fs', fs[m]); fs[m + 'Sync'] = wrapSync('fs', fs[m + 'Sync']) }
    let fh = false // FileHandle is not exported: its prototype is wrapped when the first one is opened
    fs.promises.open = keep(function (...a) {
      return open.apply(this, a).then((h) => {
        try { if (!fh) { fh = true; const P = Object.getPrototypeOf(h); for (const m of ['sync', 'datasync']) if (typeof P[m] === 'function') P[m] = wrap('fs', P[m]) } } catch (e) { warn(`fs: ${e?.message}`) }
        return h
      })
    }, open)
    builtins.push('fs')
  } catch (e) { warn(`fs: ${e?.message}`) }
  try { M.syncBuiltinESMExports() } catch { /* Bun: ESM imports read the same objects */ } // `import { request } from 'node:http'`
  if (countNames.length) builtins.push(`count ${countNames.join(' ')}`)

  const Native = (async () => {})().constructor // what an async function gives, also when the app has put another Promise in its place
  function counted(fn, self) {
    const call = (that, args, nt) => nt ? Reflect.construct(fn, args, nt) : fn.apply(that, args)
    const s = tally('call', '', [self]) // a call without its stack: under the function alone
    return keep(function (...args) { // Express reads length (error handlers)
      const c = begin(s)
      if (c.frames) c.frames = Object.assign([self, ...c.frames], { w: c.frames.w }) // the stack is the caller's: the counted function is its leaf
      let r
      try { r = call(this, args, new.target) } catch (e) { end(c); throw e }
      // a new promise, not a handler on the app's: a rejection the app does not handle stays unhandled. Real promises only: a query builder
      // (knex, Bun.sql) has a then() too, and calling it runs the query before the caller has finished it. With what the app put on it (cancel())
      if (r?.constructor === Promise || r?.constructor === Native) return Object.assign(r.then((v) => { end(c); return v }, (e) => { end(c); throw e }), r)
      end(c)
      return r
    }, fn)
  }

  // V8 sampling heap profiler: samples one allocation per ~32 KiB and keeps only objects still alive (in-use). The main thread's: a series has
  // room for one heap
  const memory = process.env.PRIOBY_MEMORY // 0: off; 1: on whatever the pause; unset: on until a pause over MEM_PAUSE_MS
  let session = null, heap = memory === '0' ? 'off' : bun ? 'heap total only' : 'on' // Bun's inspector has no HeapProfiler.startSampling
  if (heap === 'on' && isMainThread) try {
    session = new (require('node:inspector').Session)()
    session.connect()
    session.post('HeapProfiler.startSampling', { samplingInterval: 32768 }, (err) => { if (err) { session = null; heap = `off (${err.message})` } })
  } catch (e) { session = null; heap = `off (${e?.message})` }

  if (isMainThread) { setTimeout(tell, 1000).unref(); process.once('exit', tell) } // one line, not one per Worker
  // a name that no file has (a typing mistake) is said once, after a minute or at the end. Not by a tool that starts the app (npm, pm2), which loads
  // none of its files, not beside a Worker, which may have loaded the file, and not by the primary process of a cluster, whose workers load it
  if (isMainThread && countNames.length && !/[\\/]node_modules[\\/]/.test(entry)) {
    const missing = () => {
      clearTimeout(minute)
      process.off('exit', missing)
      const names = countNames.filter((n) => !found.has(n))
      if (names.length && !worker && !require('node:cluster').settings?.exec) console.error(`prioby: PRIOBY_COUNT: nothing counted for ${names.join(', ')}: no JavaScript file that this process has loaded so far has "function ${names[0]}(" at the start of a line`)
    }
    const minute = setTimeout(missing, 60_000).unref()
    let worker = false
    process.on('worker', (w) => { worker ||= w.constructor.name !== 'InternalWorker' }) // that one is Node's own: it runs the hooks of M.register
    process.once('exit', missing)
  }

  let jsc = null
  if (bun) {
    try {
      jsc = require('bun:jsc')
      jsc.profile(() => {}, JSC_US) // sets the interval, which startSamplingProfiler keeps
      jsc.startSamplingProfiler()
      if (!jscSampling && isMainThread) console.error('prioby: BUN_JSC_useSamplingProfiler=1 is not set: inlined functions are credited to their caller')
      if (!/^(0|false|no)$/i.test(process.env.BUN_JSC_useTailCalls || '') && isMainThread) console.error('prioby: BUN_JSC_useTailCalls=0 is not set: Bun drops a function that ends in `return other()` from the stack, so its time goes to its caller')
    } catch (e) { jsc = null; warn(`cpu: ${e?.message}`) }
  }

  setTimeout(flush, Math.min(FIRST_MS, flushMs), false, true).unref() // an app that fails at its start ends by process.exit() or an error, which sends nothing
  setInterval(flush, flushMs).unref()
  // the last batch, at most 2 s, when the program ends by itself, and on SIGTERM when the app handles SIGTERM itself
  // (a SIGTERM listener of ours alone would make SIGTERM wait for a busy event loop: an app stuck in a loop would
  // then wait for SIGKILL). Not on process.exit() or other signals.
  const ended = [] // the last batches of Workers: an upload of its own would hold a Worker for up to 2 s
  let gone = false
  const bye = () => {
    if (gone) return
    gone = true
    if (isMainThread && told === undefined) tell() // before an upload that fails
    if (bun || isMainThread) return flush(true)
    const ch = new BroadcastChannel('prioby')
    ch.postMessage(waitCells())
    ch.close()
  }
  process.once('beforeExit', bye)
  if (!bun) {
    let ch
    if (isMainThread) process.on('worker', () => { if (!ch) { ch = new BroadcastChannel('prioby'); ch.onmessage = (e) => ended.push(...e.data); ch.unref() } })
    // what is done at beforeExit makes Node say it once more: the app's listeners hear only the second one. Bun does not call this emit
    const emit = process.emit
    process.emit = function (ev, ...a) {
      if (ev !== 'beforeExit' || gone) return emit.call(this, ev, ...a)
      bye()
      setImmediate(() => {})
      return true
    }
  }
  if (isMainThread) {
    // ours comes first, so the app's are still there when it runs. It goes when the last of the app's does (execa and others take theirs away
    // when done): SIGTERM then ends the program as without the SDK, also one stuck in a loop
    const onTerm = () => { if (process.listenerCount('SIGTERM')) flush(true); else process.kill(process.pid, 'SIGTERM') }
    let adding = false
    const front = () => { adding = true; process.off('SIGTERM', onTerm); if (process.listenerCount('SIGTERM')) process.prependOnceListener('SIGTERM', onTerm); adding = false }
    const alone = () => { if (!adding && process.listeners('SIGTERM').every((f) => f === onTerm)) process.off('SIGTERM', onTerm) }
    front()
    if (bun) setInterval(alone, 1000).unref() // its process does not tell of a listener taken away
    else process.on('removeListener', (ev) => { if (ev === 'SIGTERM') alone() })
    process.on('newListener', (ev) => { if (ev === 'SIGTERM' && !adding) queueMicrotask(front) })
  }

  const comm = read('/proc/self/comm').trim() || 'node', container = identity(read)
  // one series per turn of the event loop (setImmediate between them), so an upload never holds the app's thread long
  async function series(name, extra, prof) {
    await new Promise((ok) => setImmediate(ok))
    const labels = { __name__: name, comm, pid: String(process.pid), sdk_version: VERSION, ...container, ...extra }
    if (process.env.PRIOBY_VERSION) labels.version = process.env.PRIOBY_VERSION
    if (process.env.PRIOBY_SERVICE) labels.service = process.env.PRIOBY_SERVICE
    return {
      labels: { labels: Object.keys(labels).sort().map((name) => ({ name, value: labels[name] })) },
      samples: [{ rawProfile: (await gzip(Buffer.from(pprof(prof)))).toString('base64') }],
    }
  }

  // the cells of each series of prioby_async and prioby_calls since the last upload: the stacks taken, each with its share of every call of its
  // tally (calls not picked, and picked ones past STACKS_MAX, are shared out in proportion); a tally with no stack taken keeps its time
  // under its `none` frames
  function waitCells() {
    const groups = {}, add = (g) => (groups[g.kind + '\0' + g.op] ||= { kind: g.kind, op: g.op, cells: [] }).cells
    for (const s of all) {
      if (!s.n) continue
      const es = s.stacks.size ? [...s.stacks.values()] : [{ frames: s.none, ns: 1, n: 1 }]
      const n = shares(s.n, es.map((e) => e.n)), ns = shares(Math.round(s.ns), es.map((e) => e.ns))
      add(s).push(...es.map((e, i) => ({ frames: e.frames, values: [ns[i], n[i]] })))
      s.ns = s.n = 0
      s.stacks = new Map()
    }
    kept = 0
    for (const g of ended.splice(0)) add(g).push(...g.cells)
    return Object.values(groups)
  }

  let memNext = flushMs > FIRST_MS ? Date.now() + 2 * FIRST_MS : 0 // when the heap profile may be taken (again): not with the first upload, while the app starts
  let msPerMB = 1 // pause per MB of used heap, learned from each heap profile; the first guess is one CPU's
  const memOff = (why) => {
    // V8 has one heap sampler per process. Stopped under another profiler (Pyroscope, Datadog, Google Cloud: native add-ons), it makes that one
    // throw from its timer, which ends the app: then it runs on
    const other = Object.keys(require.cache).find((f) => f.endsWith('.node') && /prof/i.test(f))
    if (!other) try { session.disconnect() } catch { /* stopped anyway */ } // stops sampling; stopSampling would run the full GC once more
    session = null
    console.error(`prioby: memory turned off: ${why} (V8 runs a full garbage collection for it); PRIOBY_MEMORY=1 keeps it on, taken less often${other ? `. V8's heap sampler runs on for the other profiler in this app (${other})` : ''}`)
  }
  function heapCells() {
    if (memory === '0') return []
    if (bun) { // JSC's live bytes as of its last collection, one frame: no stacks. One series per process: main thread only
      try { const h = isMainThread && require('bun:jsc').heapSize(); return h ? [{ frames: [{ fn: '[JS heap]', file: '', line: 0 }], values: [h] }] : [] } catch (e) { warn(`memory: ${e?.message}`); return [] }
    }
    if (!session || Date.now() < memNext) return []
    // V8 runs a full garbage collection before it answers, on the app's thread (1-5 ms per MB of used heap on one CPU):
    // taken at most once a minute, so that the pause is at most 0.5% of the time, and not when it would pause too long
    const mb = require('node:v8').getHeapStatistics().used_heap_size / 1e6
    if (memory !== '1' && mb * msPerMB > MEM_PAUSE_MS) { memOff(`a heap profile of ${Math.round(mb)} MB would pause the app about ${Math.round(mb * msPerMB)} ms`); return [] }
    let profile
    const t = performance.now()
    session.post('HeapProfiler.getSamplingProfile', (err, r) => { if (!err) profile = r.profile }) // in-process: answers synchronously
    const ms = performance.now() - t
    msPerMB = ms / Math.max(mb, 1)
    memNext = Date.now() + Math.max(MEM_EVERY_MS, 200 * ms)
    if (memory !== '1' && ms > MEM_PAUSE_MS) memOff(`the heap profile paused the app ${Math.round(ms)} ms`)
    const cells = [], stack = [] // the stack of the node walked, root first
    const walk = (n) => {
      const c = n.callFrame, own = c.functionName !== '(root)'
      if (own) stack.push({ fn: c.functionName || '<anonymous>', file: place(c.url), line: c.lineNumber + 1 })
      if (n.selfSize) cells.push({ frames: stack.slice().reverse(), values: [n.selfSize] })
      for (const k of n.children) walk(k)
      if (own) stack.pop()
    }
    if (profile) walk(profile.head)
    if (cells.length <= MEM_CELLS) return cells
    // the biggest MEM_CELLS stacks; the rest summed under one frame, so the total stays
    cells.sort((a, b) => b.values[0] - a.values[0])
    const rest = cells.splice(MEM_CELLS).reduce((a, c) => a + c.values[0], 0)
    return [...cells, { frames: [{ fn: '[smaller stacks]', file: '', line: 0 }], values: [rest] }]
  }

  function cpuCells() { // JSC's traces since the last read (reading empties its buffer), counted by stack
    const cells = new Map()
    try {
      for (const t of jsc ? jsc.samplingProfilerStackTraces().traces : []) {
        const frames = cpuFrames(t.frames)
        if (!frames) continue
        const k = stackKey(frames)
        const c = cells.get(k) || cells.set(k, { frames, values: [0, 0] }).get(k)
        c.values[0]++
        c.values[1] += JSC_US * 1000
      }
    } catch (e) { warn(`cpu: ${e?.message}`) }
    return [...cells.values()]
  }

  // A client library inside a bundle, or one the SDK does not know, is not hooked, and no number would tell: said once, when this process has a
  // connection to a database's port (Linux) and no client for it is hooked
  const clients = { 5432: 'pg postgres prisma', 6432: 'pg postgres prisma', 3306: 'mysql2 prisma', 6379: 'ioredis redis', 27017: 'mongodb prisma', 1433: 'prisma' }
  let looks = isMainThread && process.platform === 'linux' ? 12 : 0, asked = false // flushes that look: two minutes; whether a database call was seen
  async function unhooked(waits) {
    looks--
    asked ||= waits.some((g) => g.kind === 'db')
    // of those that were loaded before the app did it (early), only a call tells that the app uses them, as of Bun's own
    const fine = (port) => clients[port].split(' ').some((l) => hooked.has(l) && (asked || looks || !early.has(l))) || (bun && asked)
    const { readFile, readlink } = fs.promises, ports = new Map() // a socket's inode -> the port it is connected to
    for (const f of ['tcp', 'tcp6']) for (const [, hex, inode] of (await readFile(`/proc/self/net/${f}`, 'latin1').catch(() => '')).matchAll(/^ *\d+: \S+ \S+:(\w{4}) 01(?: +\S+){5} +(\d+) /gm)) {
      const port = parseInt(hex, 16)
      if (clients[port] && !fine(port)) ports.set(`socket:[${inode}]`, port)
    }
    if (ports.size) for (const fd of fs.readdirSync('/proc/self/fd')) { // the file lists every process of the container or pod
      const port = ports.get(await readlink(`/proc/self/fd/${fd}`).catch(() => ''))
      if (!port) continue
      looks = 0
      console.error(`prioby: the app is connected to port ${port}, but no client library for it is hooked: it is inside a bundle (keep it in node_modules: --packages=external, in Next.js serverExternalPackages), or not one the SDK knows`)
      return
    }
  }

  const missed = [] // the CPU cells of a first upload that reached nobody; its waits are in ended
  async function flush(last, first) { // first: the early one. It never rejects: a rejected promise from a timer would end the app
    if (uploading) { if (last) hold ||= setTimeout(() => stop?.(), 2000); return } // the data waits for the next flush. At the end, the upload in flight gets 2 s more
    if (last && silent) return // and a server that did not answer is not waited for once more
    uploading = true
    const start = since, end = Date.now()
    let waits = [], cpu = []
    const again = () => { // Parca may start after the app: the next upload has this one's data too. Not when the server is only silent: it may have stored it
      if (!first || silent) return ''
      ended.push(...waits)
      missed.push(...cpu)
      since = start
      return '; trying again with the next upload'
    }
    try {
      waits = waitCells()
      since = end
      const traces = cpuCells() // taken now: JSC's traces up to this flush
      if (bun) {
        const fresh = [...new Set(waits.flatMap((g) => g.cells).map((c) => c.frames))].filter((f) => !f.named) // a stack may be used again: by the next call of the same library
        const found = sourceNames([...fresh, ...traces.map((c) => c.frames)].flat())
        await (last ? Promise.race([found, new Promise((ok) => setTimeout(ok, 100).unref())]) : found) // the last batch cannot wait for a big file
        for (const f of fresh) { named(f); f.named = true }
        for (const c of traces) c.frames = trim(named(c.frames))
      }
      cpu = [...traces, ...missed.splice(0)]
      const out = []
      for (const { kind, op, cells } of waits) {
        out.push(await (kind === 'call'
          ? series('prioby_calls', {}, { types: [['call_time', 'nanoseconds'], ['calls', 'count']], period: ['calls', 'count'], cells, startMs: start, durMs: end - start })
          : series('prioby_async', op ? { kind, operation: op } : { kind }, { types: [['async_wait', 'nanoseconds'], ['calls', 'count']], period: ['calls', 'count'], cells, startMs: start, durMs: end - start })))
      }
      const mem = last ? [] : heapCells() // at the end: no upload for memory alone
      // duration 0: Parca stores it as a snapshot (gauge), not a delta (upstream/parca pkg/parcacol/querier.go)
      if (mem.length) out.push(await series('prioby_memory', {}, { types: [['inuse_space', 'bytes']], period: ['space', 'bytes'], cells: mem, startMs: Date.now(), durMs: 0 }))
      if (cpu.length) out.push(await series('prioby_cpu', {}, { types: [['samples', 'count'], ['cpu', 'nanoseconds']], period: ['cpu', 'nanoseconds'], periodValue: JSC_US * 1000, cells: cpu, startMs: start, durMs: end - start }))
      if (looks > 0 && !last && !first) unhooked(waits).catch(() => { looks = 0 }) // first: the app may be connected, and not have asked yet
      if (!out.length) return
      const ctl = new AbortController(), timer = setTimeout(stop = () => { silent = true; ctl.abort(new Error('no answer from the server')) }, last || (bun && first) ? 2000 : 10000).unref() // Bun's fetch holds a program that has ended
      const r = await post(JSON.stringify({ series: out }), ctl.signal, last).finally(() => clearTimeout(timer))
      silent = false
      // 502, 503: of a proxy whose Parca has not started
      if (r.status > 299) warn(`writeraw: ${hide(server)} answers ${r.status} ${r.text.slice(0, 200)}${r.status === 401 || r.status === 403 ? ' (PRIOBY_TOKEN)' : r.status === 502 || r.status === 503 ? again() : ''}`)
      else if (!/^\s*\{/.test(r.text)) warn(`writeraw: ${hide(server)} answers ${r.status}, but it is not Parca: set PRIOBY_SERVER to Parca's address`) // a login page, the port of the Prioby page
    } catch (e) { // drop the batch; never block the app
      warn(`writeraw: nothing sent to ${hide(server)}: ${hide(fetchError(e))}${again()}`)
    } finally {
      uploading = false
      if (hold) { clearTimeout(hold); hold = undefined; flush(true) } // the program has ended: its last batch
    }
  }
}

// prioby_cpu: a JSC trace (leaf first) without the SDK's own work, which is not the app's CPU
function appFrames(fr) {
  const sdk = (f) => f.sourceURL === __filename
  if (!fr.length || sdk(fr.at(-1))) return [] // the SDK's timers and callbacks (flush, a call's end)
  // at the leaf, only builtins below an SDK frame (captureStackTrace, hrtime) are the SDK's own work: dropped up to the
  // outermost SDK frame around them. A call the SDK runs for the app (fetch, a query) has runApp below it.
  let i = fr.findIndex(sdk)
  if (fr[i]?.name === 'runApp' || fr.slice(0, Math.max(i, 0)).some((f) => f.sourceURL)) i = -1
  for (let k = i + 1; i >= 0 && k < fr.length && (sdk(fr[k]) || !fr[k].sourceURL); k++) if (sdk(fr[k])) i = k
  return fr.slice(i + 1).filter((f) => !sdk(f))
}

// prioby_cpu: the frames of one JSC trace, or null when none is JavaScript: native time with no JavaScript on the stack
// (Bun's HTTP server, GC) is in the agent's CPU
function cpuFrames(tr) {
  const fr = appFrames(tr)
  if (!fr.some((f) => f.sourceURL)) return null
  const out = fr.map((f) => ({ ...frame(f.name || (f.sourceURL ? '' : '(native)'), f.sourceURL, f.line >= 0xffffffff ? 0 : f.line, f.column), raw: f.name, block: String(f.location || '').split(':')[0] }))
  // one name twice in a row, in two code blocks: a function over its wrapper, or two functions? Their places tell (named)
  out.forEach((f, i) => { const g = out[i - 1]; if (f.raw && f.raw === g?.raw && f.file && f.file === g.file && f.block !== g.block) { g.col = g.c; f.col = f.c } })
  return out
}

// The frames of a stack (leaf first) with the names of the functions found at their places (f.at, from sourceNames), and without
// wrappers: JSC runs an async function that has an await as two, its body over a wrapper made when it is called. The wrapper's frame,
// the one under the body's, is dropped; every other one is a caller and stays. Without a source to read, a wrapper is a frame with the
// body's name.
function named(frames) {
  const out = []
  let called = false, whole = false // of the last frame put out: one of the app's is above it, so it is no wrapper itself; its wrapper was there
  for (const f of frames) {
    let at = f.at
    const g = out.at(-1), near = !!g?.file && g.file === f.file && !(f.block && f.block === g.block), idle = !!at?.f && !at.call && !at.waited // idle: nothing is called at that place
    if (near && idle && f.block && !g.line && g.fn === '<anonymous>' && (at.past || at.f).waits) { // an async function that just starts has no place: its wrapper has
      out[out.length - 1] = Object.assign(f, { at: { f: at.past || at.f, body: true }, fn: (at.past || at.f).fn })
      whole = true
      continue
    }
    const x = near && (g.at?.f || (g.fn !== '<anonymous>' && around(at?.f, g.fn))) // the function that f called
    if (near && f.block && !whole && !(g.raw && !f.raw) && (x // a wrapper has a name when the body has one
      ? x.waits && (g.at?.body ?? true) && ((at?.f && (at.past === x || (idle && inside(at.f, x)))) || ((g.raw ? f.raw === g.raw : !f.raw || is(x, f.raw)) && (called || !at?.f)))
      : f.raw && f.raw === g.raw && (!at?.f || at.f.waits))) {
      if (f.raw && g.fn.startsWith('<anonymous>')) g.fn = f.raw // a name it was given as it ran
      whole = true
      continue
    }
    // A function called where it is made, in the source or because Bun moves one that is used once into its call: for its caller Bun
    // often gives the last thing in that function that has a place. So the place of a caller inside the function it called, where
    // nothing is called, is no place of the caller's: that is the function around it
    if (x?.up && at && (at.tail || inside(at.f, x) || (at.end && at.f.up === x.up))) at = at.tail || x.spot || (idle && !at.text) ? { f: x.up, body: true } : at.call && at
    else if (at?.tail || (near && idle && (at.end || (!x && !at.tag && g.fn === '<anonymous>')))) at = null
    // right after the end of an async function is where its wrapper is (Bun 1.4 on). It can be the function around it as well at the leaf,
    // or where that calls it
    else if (f.block && at?.past && x !== at.past && !(at.call && g?.raw && is(at.past, g.raw))) at = idle && g?.file ? { f: at.past } : null
    const n = (f.at = at || null)?.f
    // own: a function JSC names itself; for a frame without a name, the place is not that function's
    if (n && (f.fn === '<anonymous>' ? !n.own : n.fn.startsWith(f.fn + ' /') || (n.fn === 'default' && DEFAULT.test(f.fn)))) f.fn = n.fn
    else if (f.fn.startsWith('@#')) f.fn = f.fn.slice(1) // Bun 1.5's name for a #private method with a decorator
    called ||= !!g?.file; whole = false
    out.push(f)
  }
  return out
}
const inside = (b, a) => b.id >= a.first && b.id <= a.last // the function b is a, or one made in it
const around = (a, fn) => a && (is(a, fn) ? a : around(a.up, fn)) // the function that has the name fn, of a and those around it
const is = (a, raw) => a.fn === raw || a.fn.endsWith('.' + raw) || a.fn.startsWith(raw + ' /') // the name JSC has for the function a

// What the name of a frame's file says, kept by that name: a stack has 40 frames, of the same files again and again. name: without the source
// text of a data: URL and the query of an import; rt: the runtime's own; lib: not the app's, but a package's or the runtime's; id: for stackKey
const about = (file) => files.get(file) || learn(file), files = new Map()
let ids = 0
function learn(file) {
  const name = !file ? '' : file.startsWith('data:') ? 'data:' : file.startsWith('file:') ? file.replace(/[?#].*/s, '') : file
  const rt = !name || name === '[native code]' || name === '[unknown]' || /^(?:node|bun|internal|builtin):/.test(name)
  const a = { name, rt, lib: rt || /[\\/]node_modules[\\/]|^\[(?!eval)/.test(name), id: ++ids, seen: false }
  if (files.size >= FILES_MAX) files.clear()
  files.set(file, a)
  return a
}

// col: only for a frame whose function is to be looked up in the source: one with no name, with an HTTP method's, which
// Bun.serve({ routes: { '/orders': { GET() {} } } }) gives to many, or Bun's for `export default function () {}`. Bun only: Node names
// them itself. c: every frame's
function place(file) { return about(file).name }
function frame(name, file, line, col) { return { fn: name || '<anonymous>', file: place(file), line: line || 0, col: bun && (!name || HTTP.test(name) || DEFAULT.test(name)) ? col : undefined, c: col } }
function stackKey(frames) { return frames.map((f) => `${f.fn}|${about(f.file).id}|${f.line}|${f.col ?? ''}`).join('\n') }

// A stack (leaf first) without the runtime's own frames (no file, Bun's [native code] and [unknown], node: modules) when
// it has a frame of the app's, so they do not outrank its functions. No time is lost: it stays with the frames kept. A
// named leaf stays: the builtin the app called (fetch, JSON.parse).
function trim(frames) {
  const rt = (f) => about(f.file).rt
  return frames.every(rt) ? frames : frames.filter((f, i) => !rt(f) || (i === 0 && f.fn !== '(native)' && f.fn !== '<anonymous>'))
}

const fromLib = (f) => about(f.file).lib

// --- Bun: names for the functions it gives none ---
// JavaScriptCore has no name for an async arrow function, an async function expression or a callback; the source has:
// `const quote = async () => {`. Each position Bun gave is marked in the source, Bun's own parser prints the file back in
// one fixed layout without types, JSX and comments, and the function around the mark is named by the text before it:
// quote, or for a callback the call it is given to, `app.get("/orders", ...)`. It runs in the upload, not in the app's
// calls. No name is better than a wrong one: whatever does not fit stays <anonymous>.
const known = new Map() // file -> { at: Map of line:col -> what namesAt found, or null, next: not looked up before, bad: its text is of no use }
let built // when the bundle that runs was written, if it is one: its source map leads to files that may have been edited since
async function sourceNames(frames) {
  const files = new Map()
  frames.forEach((f, i) => { // what a nameless one called, and what is under it, may be parts of it: named() needs their places too
    const g = frames[i - 1]
    if (g?.file !== f.file) return
    if (f.fn === '<anonymous>') g.col ??= g.c
    else if (f.block && g.fn === '<anonymous>') f.col ??= f.c
  })
  // /$bunfs/: the code inside a `bun build --compile` executable, which it can read itself. Not file: that is code from eval() or
  // new Function(), and the file only the one that called it
  for (const f of frames) if (f.col !== undefined && /^(?!file:).*\.[cm]?[jt]sx?$|^\/\$bunfs\//s.test(f.file)) (files.get(f.file) || files.set(f.file, []).get(f.file)).push(f)
  for (const [file, fs] of files) {
    try {
      const k = known.get(file) || known.set(file, { at: new Map() }).get(file), at = (f) => `${f.line}:${f.col}`
      if (!k.bad) {
        const { stat, readFile } = require('node:fs/promises'), s = await stat(file)
        built ??= await Bun.file(Bun.main).slice(0, 200).text().then((t) => /^(?:#![^\n]*\n)?\/\/ @bun/.test(t) ? Bun.file(Bun.main).lastModified : Infinity, () => Infinity)
        const fresh = [...new Map(fs.filter((f) => !k.at.has(at(f))).map((f) => [at(f), f])).values()]
        if (s.ctimeMs > performance.timeOrigin || (s.mtimeMs > built && file !== Bun.main && !/[\\/]node_modules[\\/]/.test(file))) { // not the code that runs: its places are other functions'
          k.bad = true
          k.at.clear()
          if (!known.told) { known.told = true; console.error(`prioby: ${file} changed after the app started${s.mtimeMs > built ? ' or after its bundle was built' : ''}: in such a file the functions that Bun gives no name show as <anonymous> until a restart${s.mtimeMs > built ? ' or a new build' : ''}`) }
        } else if (fresh.length && !(performance.now() < k.next)) {
          const t0 = performance.now()
          const free = Math.min(5e8, (process.constrainedMemory?.() || Infinity) - process.memoryUsage.rss()) // parsing takes up to 25 times a file's size
          if (s.size * 25 > Math.max(free, 5e6)) { k.bad = true; console.error(`prioby: ${file} is too big (${Math.round(s.size / 1e6)} MB) to be read for the names of its functions${free < 5e8 ? ` with ${Math.round(free / 1e6)} MB of memory left` : ''}: those that Bun gives no name show as <anonymous>`) }
          const names = k.bad ? [] : await namesAt(await readFile(file, 'utf8'), /\.[cm]?ts$/.test(file) ? 'ts' : file.endsWith('.tsx') ? 'tsx' : 'jsx', fresh).catch(() => { k.bad = true; return [] }) // not tried again
          fresh.forEach((f, i) => k.at.set(at(f), names[i] || null))
          // a second in all, then at most 1% of the time: a bundle of 15 MB takes a second or more each time (and a busy app's own work, meanwhile, does not count)
          k.next = Math.max(k.next ?? -Infinity, t0 - 1e5) + 100 * Math.min(performance.now() - t0, 20 + s.size / 1e4)
        }
      }
      for (const f of fs) f.at = k.at.get(at(f))
    } catch { /* no such file here: a source map's path */ }
  }
}

const MARK = 'prioby$', HTTP = /^(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/, DEFAULT = /^starDefault$|_default$/
const PATH = /(?:\bnew )?(?:\??\.)?[\p{ID_Continue}$#]+(?:\??\.[\p{ID_Continue}$#]+)*(?:\?\.)?$/u // a.b.c at the end of a text
const RESERVED = /^(?:async|await|break|case|catch|class|const|continue|debugger|default|delete|do|else|enum|export|extends|finally|for|function|if|in|instanceof|let|new|return|static|switch|throw|try|typeof|var|void|while|with|yield)$/
const KEY = /^[\p{ID_Continue}$.:/ *+-]{1,80}$/u // a quoted key that reads as a name: others (an e-mail address) are not sent
const ROUTE = /^(?:prioby\$\d+_, )?(["`])(\/(?:[^"`\\?#$]|\$(?!\{)|\\\\|\\u[\dA-F]{4}){0,150})(?:\1|[?#])/ // a string that is a path, up to its query: whole or not at all
const pathOf = (s) => { const m = ROUTE.exec(s); return m ? JSON.parse(`"${m[2]}"`) : '' }

// the place of a mark for a column (from 1) on the line that starts at `from`
function markAt(src, from, col, raw) {
  let i = from + col - 1
  if (raw) { // JSC's own place: right after what is called or read
    const word = /[\p{ID_Continue}$]+$/u.exec(src.slice(Math.max(from, i - 200), i))?.[0], m = word && markOn(src, from, i - word.length)
    if (m) return m
    if (src[i] === '(') return { i: i + 1, end: /^\s*\)/.test(src.slice(i + 1, i + 200)) ? '' : ',' } // (0, f)(...), f[0](...): the mark is the first argument
  } else if (SHORT && /[^\x00-\x7f]/.test(src.slice(from, i + 1))) i++
  return markOn(src, from, i)
}
// in front of the identifier at i, or of the one the keyword there is about (new Order(): Order)
function markOn(src, from, i) {
  const starts = (i) => i >= from && /[\p{ID_Start}$_#]/u.test(src[i] || '') && !/[\p{ID_Continue}$#]/u.test(src[i - 1] || '')
  if (!starts(i)) {
    if (i >= from && /["'`\d]/.test(src[i] || '') && !/[\p{ID_Continue}$]/u.test(src[i - 1] || '')) return { i, end: '+' } // handlers["a"](): a literal
    if (src[i] === '(' && src[i - 1] === ')') i-- // (async () => {...})(): from Bun 1.5 on, the ( after it
    if (i < from) return null
    // the ) of a call, the { or [ of an object or a list given to one: often the place of a CPU sample. The mark is one more argument, or the first item
    const prev = src.slice(Math.max(0, i - 200), i).trimEnd()
    if (src[i] === ')') return { i, pre: /[(,]$/.test(prev) ? '' : ',', end: '' }
    if (src[i] === '[' || src[i] === '{') return { i: i + 1, end: src[i] === '[' || /(?:[(,[=?:&|$]|(?:^|[^\p{ID_Continue}$.])(?:return|yield|await|typeof|in|of|const|let|var|default))$/u.test(prev) ? ',' : ';' }
    const tag = /^<(?:>|[\p{ID_Continue}$.:-]+(?=[\s/>]))/u.exec(src.slice(i, i + 200))?.[0] // <Page a="b">: one more attribute, or child
    return tag ? tag === '<>' ? { i: i + 2, pre: '{', end: '}' } : { i: i + tag.length, pre: ' {...', end: '} ' } : null
  }
  if (src[i - 1] !== '.' || src[i - 2] === '.') { // not x.delete()
    let kw = /^(?:new(?![\p{ID_Continue}$])\s*\(*\s*|(?:await|return|throw|typeof|void|delete|yield|case|else|do|const|let|var|in|instanceof)(?![\p{ID_Continue}$])\s*|of\s+|(?:if|while|switch|for)\s*\(\s*)*/u.exec(src.slice(i, i + 200))[0]
    if (!kw && src.startsWith('of[', i) && /\bfor\s*(?:await\s*)?\([^;]*[\s\]}]$/.test(src.slice(Math.max(from, i - 200), i))) kw = 'of' // minified: for(let x of[a,b])
    i += kw.length
    if (kw && (/[[(]/.test(src[i]) || (src[i] === '{' && !/(?:else|do)\s*$/.test(kw)))) return { i: i + 1, end: ',' } // return {...}: the mark is its first item
    if (kw && /["'`\d]/.test(src[i])) return { i, end: '+' }
    const own = /^async\s*(?:function\s*\*?\s*[\p{ID_Continue}$]*\s*)?\(/u.exec(src.slice(i, i + 200)) // an async function's own start: the mark is a parameter
    if (own) return { i: i + own[0].length, end: ',' }
    if (RESERVED.test(/^[\p{ID_Continue}$]*/u.exec(src.slice(i, i + 12))[0])) return null
  }
  if (src[i] === '#') { // this.#load(): `this` is marked, a private name has to stay one the class has
    const m = /(?:^|[^\p{ID_Continue}$.#]|\.\.\.)([\p{ID_Continue}$]+(?:\??\.#?[\p{ID_Continue}$]+)*\??\.)$/u.exec(src.slice(Math.max(from, i - 200), i))
    if (!m) return null
    i -= m[1].length
  }
  // <Page> and </Page>: a mark would break the tag
  return !starts(i) || (src[i - 1] === '<' && !/[\p{ID_Continue}$)\]]/u.test(src[i - 2])) || (src[i - 1] === '/' && src[i - 2] === '<') ? null : { i, end: '' }
}

// for each { line, col } of the file, what is there or undefined: { f: the function, body: not in its parameters, end: the last word in it,
// call: it is called there, waited: what an await waits for, text: a literal, which Bun may have moved from there into x[...](), past: right after the end of this function, which has a wrapper }, or
// { tail: true }: the end of something, where nothing can be called. A function: { fn: its name, own: it has one of its own, id: its number
// in the file, first and last: the numbers of those in it, waits: JSC runs it under a wrapper, up: the function around it, spot: called where it is made }
async function namesAt(src, loader, at) {
  const raw = /^(?:#![^\n]*\n)?\/\/ @bun/.test(src) // a bundle, which Bun runs as it is
  // the same length: without the mark of a bundle, which would make the parser return nothing, and with a macro's import as a plain
  // one: the app's macros never run here
  src = src.replace(/^(#![^\n]*\n)?\/\/ @bun/, '$1//  bun').replace(/\b(?:with|assert)\s*\{\s*type\s*:\s*["']macro["']\s*\}/g, (m) => m.replace(/\S/g, ' '))
  let experimentalDecorators = true
  const parse = (text) => new Bun.Transpiler({ loader, macro: false, deadCodeElimination: false, tsconfig: { compilerOptions: { experimentalDecorators } } }).transform(text)
  const lines = [0], names = []
  if (/\r(?!\n)|[\u2028\u2029]/.test(src)) for (const end = /\r\n?|[\n\u2028\u2029]/g; end.test(src);) lines.push(end.lastIndex) // these end a line too
  else for (let i = src.indexOf('\n'); i >= 0; i = src.indexOf('\n', i + 1)) lines.push(i + 1)
  const marks = at.map((p, k) => ({ k, ...markAt(src, lines[p.line - 1] ?? Infinity, p.col, raw) })).filter((m) => m.i !== undefined).sort((a, b) => a.i - b.i)
  at.forEach((p, k) => { const i = (lines[p.line - 1] ?? Infinity) + p.col - 1; if (/^(?:[\]}/!~+-]|(?:return|break|continue)(?![\p{ID_Continue}$]))/u.test(src.slice(i, i + 9))) names[k] = { tail: true } })
  for (let tries = 0; marks.length && tries < 12; tries++) { // a mark that breaks the parse is dropped, the others tried again
    let text = '', last = 0
    for (const m of marks) { text += `${src.slice(last, m.i)}${m.pre || ''}`; m.at = text.length; text += `${MARK}${m.k}_${m.end}`; last = m.i }
    text += src.slice(last)
    let js
    try { js = await parse(text) } catch (e) {
      if (!tries && !await parse(src).then(() => 1, () => 0)) { // the file itself cannot be parsed with the older decorators: @dec #private, accessor
        const plain = src.replace(/\baccessor(?=[ \t]+[\p{ID_Start}$_#["'])/gu, '        ') // the same length
        if (await parse(plain).then(() => 1, () => 0)) src = plain
        else { experimentalDecorators = false; await parse(src) } // throws: nothing in it is named
        continue
      }
      const stop = Buffer.from(text).subarray(0, (e.errors?.[0] ?? e).position?.offset ?? 0).toString().length // the parser stopped at that mark, or just after it
      marks.splice(Math.max(0, marks.findLastIndex((m) => m.at <= stop)), 1)
      continue
    }
    await scan(js, names)
    break
  }
  return names
}

const CALL = /^(?:[\p{ID_Continue}$#]+(?:\??\.#?[\p{ID_Continue}$]+)*| ?\+ ?(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'))?[)\]]*(?:\?\.)?\(/u // the marked word is called
const LAST = /^(?: ?\+ ?(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`[^`]*`|[\d.\w]+)|[\p{ID_Continue}$]*)[\s)\]};,]*$/u // nothing but brackets after the marked word

// js, as Bun prints it: names[mark] = what the mark is in
async function scan(js, names) {
  const st = [{ c: '', m: [] }] // what is open: brackets (c: the closing one) and functions (fn: where one starts); m: marks not yet in a function
  const top = () => st[st.length - 1], before = (i, n = 200) => js.slice(Math.max(0, i - n), i)
  const route = (key, k) => { const p = HTTP.test(key) && st[k].c === '}' && pathOf(/"(?:[^"\\]|\\.)*(?=": $)/.exec(before(st[k].i, 250)) + '"'); return p ? `${key} ${p}` : key }
  const given = (i, k) => { // the name that what starts at i, inside st[k], is given: x = , x: , export default
    const h = before(i, 250), v = /((?:[\p{ID_Continue}$.#]|\["(?:[^"\\]|\\.)*"\])+) (?:\?\?|\|\||&&)?= $/u.exec(h)
    if (v && [...v[1].matchAll(/\["((?:[^"\\]|\\.)*)"\]/g)].some((m) => !KEY.test(m[1]))) return ''
    if (v) return v[1].replace(/^(?:this|undefined|null|exports|module\.exports)\.(?=.)/, '').replace(/\.prototype(?=\.)/, '') // Bun prints a module's own `this` as undefined
    if (/\bexport default $/.test(h)) return 'default'
    const p = /(?:("(?:[^"\\]|\\.)*")(?::| =)|([\p{ID_Continue}$#]+):) $/u.exec(h) // a ?: has a space before its colon
    return p ? route(p[2] || pathOf(p[1]) || (KEY.test(p[1].slice(1, -1)) ? p[1].slice(1, -1) : ''), k) : ''
  }
  // a minifier's --keep-names (bun build, esbuild) puts a function's own name next to it: keep(async () => {...}, "list")
  const DP = 'Object.defineProperty', KEEP = ', "name", { value'
  let keep // its fixed part is looked for first: over a whole file the expression takes the square of the longest run of letters (data in hex or base64)
  for (let i = -1; !keep && (i = js.indexOf(KEEP, i + 1)) >= 0;) keep = /([\w$]+) = \(([\w$]+), [\w$]+\) => \(?[\w$.]+\((?:Object\()?\2\)?$/.exec(before(i))?.[1]
  const kept = (e, i) => { // e: a function that ends at i
    const h = before(e.fn), m = h.endsWith(`${DP}(`) ? /^\}?, "name", \{ value: "([^"\\]+)"/ : keep && h.endsWith(`${keep}(`) && /^\}?, "([^"\\]+)"\)/
    return m && m.exec(js.slice(i, i + 200))?.[1]
  }
  const path = (i) => pathOf(js.slice(i + 1, i + 250)) // of a call's strings, only a path that is its first
  const call = (i, k) => { // the call that what starts at i is an argument of, as the source has it
    const o = st[k], callee = o.c === ')' && /(?:\(|, )$/.test(before(i, 2)) && PATH.exec(before(o.i))?.[0]
    if (!callee) return ''
    if (callee === keep || callee === DP || /^__runInitializers_\w{8}$/.test(callee)) return given(o.i - callee.length, k - 1)
    if (/^__\w+_\w{8}$/.test(callee)) return /^[^"]{0,40}"(#?[\p{ID_Continue}$]+)", /u.exec(js.slice(o.i + 1, o.i + 150))?.[1] ?? '' // Bun's own: __decorateElement_ab12cd34(init, 17, "#load", ...)
    const text = `${callee.replace(/^\??\./, '')}(${path(o.i) ? `"${path(o.i)}", ` : ''}...)`
    if (path(o.i)) return text
    let s = o.i - callee.length // the start of the whole a.b(...).c(
    for (let e; /[)\]]/.test(js[s - 1]) && (e = st[k - 1].closed?.get(s - 1)) !== undefined;) {
      const c = PATH.exec(before(e))?.[0] ?? ''
      if (c && js[e] === '(' && s - e < 250 && ROUTE.exec(js.slice(e + 1, s - 1))?.[0].length === s - e - 2) return `${c.replace(/^\??\./, '')}("${path(e)}").${text}` // router.route("/orders").get(...), not get("/orders", ...).post(...)
      s = e - c.length
    }
    const to = given(s, k - 1), name = to === 'children' ? '' : to, outer = name ? '' : call(s, k - 1) // children: what is between two JSX tags
    return name ? `${name}${js[s - 2] === ':' ? ':' : ' ='} ${text}` : outer ? outer.replace(/\.\.\.(\)+)$/, (_, end) => text + end) : text
  }
  const nameOf = (k, i) => { // the function st[k], which ends at i
    const e = st[k], called = e.c === '}' && js[i + 1] === '(' // on the spot: what it returns is what is given
    const own = e.name ?? (called ? '' : given(e.fn, k - 1) || kept(e, i))
    if (own) return own
    if (e.fn === 1 && js.startsWith('(function(exports, require, module, __filename, __dirname) {')) return '(module)' // a CommonJS bundle's own
    e.loose = true // no name of its own: `in` the next one around it that has one, known when all is read
    return (!called && call(e.fn, k - 1)) || '<anonymous>'
  }
  const spot = (k, i) => { // whether the function st[k], which ends at i, is called right there: (async () => {...})()
    const o = st[k - 1], end = js[i] === '}' ? i + 1 : i
    return js[end] === '(' || (o.c === ')' && /^(?:, prioby\$\d+_)*\)\(/.test(js.slice(end, end + 60)) && !/[\p{ID_Continue}$)\]]$/u.test(before(o.i, 1)))
  }
  const after = [], past = [] // mark -> where the text after it starts, the function that ends right in front of it
  const loose = []
  let gone // the function that ended last
  const make = (e, i) => { // of the function e, the innermost one, which ends at i
    if (e.f) return e.f
    const cls = e.name === 'constructor' && st.at(-2).cls // JSC has its class's name for it, but not always
    const fn = cls || nameOf(st.length - 1, i).replace(/prioby\$\d+_,? ?/g, ''), up = st.findLast((x) => x !== e && (x.fn !== undefined || x === st[0]))
    e.f = { fn, own: e.name !== undefined && !cls, id: e.id, first: e.first, last: ids, waits: e.async && !!e.waits, spot: e.name === undefined && spot(st.length - 1, i) }
    ;(up.kids ||= []).push(e.f)
    if (e.loose) loose.push(e.f)
    return e.f
  }
  const pop = (i) => { // the innermost one ends at i; a mark outside any function of a class body is a field's: no name
    const e = top()
    if (e.fn !== undefined && (e.m.length || e.kids)) {
      const f = make(e, i)
      e.m.forEach((k, j) => {
        const word = before(after[k] - MARK.length - String(k).length - 1, 60) // up to the mark
        const rest = js.slice(after[k], Math.min(i, after[k] + 1e4)), end = LAST.test(rest) && !/\bnew [\p{ID_Continue}$.]*$/u.test(word), tag = /^[\p{ID_Continue}$.]+(?=`)/u.exec(rest)?.[0]
        // await sql`...` is more likely the last thing in a function than one that calls itself, unless it has that name
        names[k] = { f, body: j >= e.params, end, call: CALL.test(rest) || tag === f.fn, tag, waited: !tag && /\bawait [\p{ID_Continue}$.]*$/u.test(word), text: !end && /^ ?\+/.test(rest), past: past[k] }
      })
      for (const k of e.kids || []) k.up = f
    }
    st.pop()
    if (e.fn === undefined) { if (!e.cls) top().m.push(...e.m) } else gone = Object.assign(e, { at: i })
    return e
  }
  const ended = (i) => { while (st.length > 1 && top().c === '') pop(i) } // arrow functions without braces
  const close = (c, i) => { ended(i); if (top().c !== c || st.length < 2) throw new Error(`names: ${c}`); const e = pop(i); (top().closed ||= new Map()).set(i, e.i) }
  const template = (i) => { // from i in a template: the index of its end, or of the { of a ${
    for (; i < js.length; i++) { if (js[i] === '\\') i++; else if (js[i] === '`') return i; else if (js[i] === '$' && js[i + 1] === '{') { st.push({ c: '`', i: i + 1, m: [] }); return i + 1 } }
    return i
  }
  let next = js.indexOf(MARK), ids = 0
  for (let i = 0, pause = 1e5; i < js.length; i++) {
    if (i > pause) { pause = i + 1e5; await new Promise((ok) => setImmediate(ok)) } // about 1 ms of the app's thread at a time
    while (next >= 0 && next < i) next = js.indexOf(MARK, next + 1) // it was in a string
    const c = js[i]
    if (i === next) { const k = parseInt(js.slice(i + MARK.length, i + 20), 10); top().m.push(k); if (gone?.async && gone.waits && /^\}?(?:, prioby\$\d+_)*(?:, )?$/.test(js.slice(gone.at, Math.min(i, gone.at + 200)))) { st.push(gone); past[k] = make(gone, gone.at); st.pop() } i += MARK.length + String(k).length; after[k] = i + 1 }
    else if (c === '"' || c === "'") { while (++i < js.length && js[i] !== c) if (js[i] === '\\') i++ }
    else if (c === '`') i = template(i + 1)
    else if (c === '/') {
      if (js[i + 1] === '/' || js[i + 1] === '*') { const line = js[i + 1] === '/', e = js.indexOf(line ? '\n' : '*/', i + 2); i = e < 0 ? js.length : line ? e : e + 1 }
      else if (!/(?:[\p{ID_Continue}$)\]}"'`]|\+\+|--) ?$/u.test(before(i, 3)) || /(?:^|[^\p{ID_Continue}$.])(?:return|typeof|case|in|await|yield|void|delete|throw|else|do|default) ?$/u.test(before(i, 9))) { // a regular expression, not a division
        for (let set = false; ++i < js.length && (js[i] !== '/' || set);) { if (js[i] === '\\') i++; else if (js[i] === '[') set = true; else if (js[i] === ']') set = false }
      }
    }
    else if (c === '(') st.push({ c: ')', i, m: [], first: ids + 1 })
    else if (c === '[') st.push({ c: ']', i, m: [] })
    else if (c === '{') {
      const cls = /(?:^|[\s(=,:])(class(?: ([\p{ID_Continue}$]+))?(?: extends (?:[^;{}"'`]|"[^"]*")*)? )$/u.exec(before(i))
      st.push({ c: '}', i, m: [], cls: cls && (cls[2] || given(i - cls[1].length, st.length - 1) || '<anonymous>') })
    }
    else if (c === ']') close(c, i)
    else if (c === '}') { ended(i); if (top().c === '`') { pop(i); i = template(i + 1) } else close(c, i) }
    else if (c === ')') {
      ended(i)
      const e = top(), h = before(e.i), arrow = js.startsWith(' => ', i + 1)
      const f = arrow || !js.startsWith(' {', i + 1) || /\b(?:if|for|while|switch|catch|with|await) $|\bextends [\p{ID_Continue}$.]+$|\.[\p{ID_Continue}$]+$/u.test(h) ? null
        : /(async )?function\*? ?([\p{ID_Continue}$]*)$/u.exec(h) || /(async(?: |(?=[#*"[])))?\*? ?(?:(#?[\p{ID_Continue}$]+)|"((?:[^"\\]|\\.)*)"|\])$/u.exec(h)
      if (e.c !== ')' || (!arrow && !f)) { close(c, i); continue }
      st.pop() // a function: its parameters are part of it
      const async = arrow ? h.endsWith('async ') : !!f[1] && !f[0].includes('*'), start = e.i - (arrow ? (async ? 6 : 0) : f[0].length)
      i += arrow ? 4 : 2
      const block = !arrow || js[i + 1] === '{'
      if (arrow && block) i++
      st.push({ c: block ? '}' : '', i, m: e.m, kids: e.kids, params: e.m.length, id: ++ids, first: e.first, fn: start, async, name: arrow || /function\*? ?$/.test(f[0]) ? undefined : f[2] === 'input_default' ? 'default' : route(f[2] || f[3] || '', st.length - 1) }) // input_default: `export default function () {}` as Bun before 1.5 prints it
    }
    else if (c === 'a' && js.startsWith('await', i) && !/[\p{ID_Continue}$.]/u.test(js[i - 1]) && !/[\p{ID_Continue}$]/u.test(js[i + 5])) { const f = st.findLast((e) => e.fn !== undefined); if (f) f.waits = true; i += 4 }
    else if (c === ',') ended(i)
    else if (c === ';') { ended(i); top().closed = undefined }
    else if ((c === '?' || c === ':') && js[i - 1] === ' ' && js[i + 1] === ' ') { // x ? () => a : b: the function ends at the colon
      if (c === '?') top().q = (top().q || 0) + 1
      else { while (!top().q && top().c === '' && st.length > 1) pop(i); if (top().q) top().q-- }
    }
  }
  ended(js.length)
  if (st.length > 1) throw new Error('names: brackets')
  const f = { fn: '(module)', id: 0, first: 0, last: Infinity }
  for (const k of st[0].m) names[k] = { f, body: true, call: CALL.test(js.slice(after[k], after[k] + 1e4)), past: past[k] }
  for (const k of st[0].kids || []) k.up = f
  const inside = loose.map((f) => { let u = f.up; while (u.fn === '<anonymous>') u = u.up; return u.up ? ` in ${u.fn}` : '' })
  loose.forEach((f, i) => { f.fn += inside[i] })
  for (const { f } of Object.values(names)) for (let u = f; u && u.fn.length > 200; u = u.up) u.fn = u.fn.slice(0, 199) + '…'
}

// a total in whole shares, each in proportion to its weight: the running sum is rounded, so they add up to the total and none is off by more than one
function shares(total, weights) {
  const all = weights.reduce((a, w) => a + w, 0) || 1
  let seen = 0, given = 0
  return weights.map((w, i) => {
    seen += w
    const n = (i === weights.length - 1 ? total : Math.round(total * seen / all)) - given
    given += n
    return n
  })
}

// PRIOBY_SERVER as the collector's PARCA takes it: host:port gets http://, a trailing / goes (a // path gets a redirect)
function serverUrl(s) { s = s.trim(); return (/^https?:\/\//i.test(s) ? s : `http://${s}`).replace(/\/+$/, '') }

// fetch's own message is only "fetch failed": its cause says why (a certificate, a refused connection)
function fetchError(e) {
  const c = e?.cause, code = c?.code || e?.code || ''
  if (code === 'EPROTO') return 'the TLS handshake failed (a server without TLS has an http:// address)' // OpenSSL's own text says less, in more words
  const why = c ? `${e.message}: ${c.code || c.message}` : String(e?.message || code) // localhost with two addresses: only a code
  return `${why} (${/CERT|SIGNATURE|ISSUER/.test(code) ? 'a private CA: start the app with NODE_EXTRA_CA_CERTS=/path/to/ca.pem' : "PRIOBY_SERVER is to be Parca's address as this program reaches it: in a container, localhost is the container"})`
}

// the labels that join the data to its container (docs/sdk/spec.md, section 5): the container's id, or in a Kubernetes pod on cgroup v2, where
// nothing names it, the pod, the namespace and the container's name; outside a container its systemd service, or the user who started it
function identity(read, env = process.env, host = require('node:os').hostname()) {
  const cgroup = read('/proc/self/cgroup'), id = cgroup.match(/[0-9a-f]{64}/g)?.at(-1), mounts = read('/proc/self/mountinfo')
  if (id) return { container_id: id }
  const container = /\/pods\/[^/\s]+\/containers\/([^/\s]+)\//.exec(mounts)?.[1], own = /containers\/([0-9a-f]{64})\//.exec(mounts)?.[1]
  if (!container) {
    const unit = own || cgroup.match(/(?<=\/)(?!user@)[^/\s]+\.service(?=[/\s])/g)?.at(-1) || /user-\d+\.slice/.exec(cgroup)?.[0]
    return unit ? { container_id: unit } : {}
  }
  const namespace = read('/var/run/secrets/kubernetes.io/serviceaccount/namespace').trim()
  return { container, pod: env.POD_NAME || env.HOSTNAME || host, ...(namespace && { namespace }) }
}

// "SELECT orders": the statement's first word and its table, never a value: no data leaves. The rule, the same in every SDK, is in docs/sdk/spec.md
// (section 5), its examples in sdk/testdata/labels.tsv. Read by character: a statement with its values in it is new at every call, and an ORM's
// starts with hundreds of characters of columns.
const BEFORE = { SELECT: 'FROM', DELETE: 'FROM', INSERT: 'INTO', REPLACE: 'INTO', UPDATE: '' } // what stands in front of the table
const PASSED = { SELECT: /^ONLY$/i, DELETE: /^ONLY$/i, UPDATE: /^(?:ONLY|LOW_PRIORITY|IGNORE|OR|ROLLBACK|ABORT|FAIL|REPLACE)$/i } // and what may stand between
const LETTERS = /[\p{ID_Continue}$]+/uy
function wordEnd(s, i) { // of the word that starts at i; i when none does
  for (;; i++) {
    const c = s.charCodeAt(i)
    if ((c > 96 && c < 123) || (c > 64 && c < 91) || (c > 47 && c < 58) || c === 95 || c === 36) continue
    if (!(c > 127)) return i
    LETTERS.lastIndex = i
    return LETTERS.test(s) ? LETTERS.lastIndex : i
  }
}
function sqlOp(s) {
  let verb = '', name = '', last = '', level = 0 // last: the word or sign before this one
  let want = false, fresh = true // want: the table comes next; fresh: a query starts here, the brackets in front of it do not count
  for (let i = s[0] === '\ufeff' ? 1 : 0, n = 0, e; i < s.length && n < 2000; i = e, n++) { // shortcut: a table after 2,000 words and signs is not named
    const c = s[i]
    if ((e = wordEnd(s, i)) > i) {
      const tag = c === '$' && !want && /^\$(?!\d)\w*\$/.exec(s.slice(i, e))?.[0]
      if (tag) { // $tag$ text $tag$
        if ((e = s.indexOf(tag, i + tag.length)) < 0) return verb
        e += tag.length
        last = ''
        continue
      }
      fresh = false
      const w = !verb || want || e - i === 4 || e - i === 8 || e - i === 1 ? s.slice(i, e) : '' // others are of no interest: FROM, INTO, DISTINCT, q
      if (!verb) {
        verb = /^[A-Z]*/.exec(w.toUpperCase())[0].slice(0, 80)
        if (BEFORE[verb] === undefined) return verb
        want = verb === 'UPDATE'
      } else if (want) {
        if (name && !name.endsWith('.')) break
        if (name || !PASSED[verb]?.test(w)) name += w
      } else {
        const up = w.toUpperCase()
        want = up !== '' && up === BEFORE[verb] && level === 0 && last !== '.' && last !== 'DISTINCT'
        last = up
      }
      continue
    }
    e = i + 1
    if (c === '"' || c === "'" || c === '`') {
      const end = s.indexOf(c, e)
      let b = end
      while (b > e && s[b - 1] === '\\') b--
      if (end < 0 || (c !== '`' && (end - b) % 2) || (c === "'" && last === 'Q')) return verb // it can be read in two ways
      if (want && c !== "'") name += s.slice(e, end)
      else if (want || name) break
      e = end + 1
      last = ''
      continue
    }
    const code = s.charCodeAt(i), next = s[e]
    if (code === 32 || (code > 8 && code < 14) || (code > 127 && /\s/.test(c)) || (c === '-' && next === '-') || (c === '/' && next === '*')) { // space or a comment
      if (c === '/') { if ((e = s.indexOf('*/', i + 2) + 2) < 2) break } else if (c === '-') { if ((e = s.indexOf('\n', i)) < 0) e = s.length }
      if (name) break
      continue
    }
    if (want && c === '[') {
      if ((e = s.indexOf(']', i)) < 0) return verb
      name += s.slice(i + 1, e++)
      continue
    }
    if (want && c === '.') name += c
    else if (name && !name.endsWith('.')) break
    else if (c === '(') { if (want) { level = 0; want = false; fresh = true } else if (!fresh) level++ }
    else if (c === '[') level++
    else if ((c === ')' || c === ']') && verb && --level < 0) return verb
    else if (c === ';' && verb) return verb
    else if (c === '#' && next !== '>' && next !== '-') return verb
    last = c
  }
  return (name && !/^\d+$/.test(name) ? `${verb} ${name}` : verb).slice(0, 80)
}

// PRIOBY_COUNT: the text put on line 1 of a file that declares a listed function at the start of a line. Self-contained:
// the loader thread gets a copy. 'use strict' and #! stay first.
function countSrc(src, file, names) {
  if (src.includes('Symbol.for("prioby.count")')) return src // already: Node 20 runs a --require file in its loader thread too, which then has two hooks
  let pre = ''
  for (const n of names) {
    const m = new RegExp(`^(?:export\\s+(?:default\\s+)?)?(?:async\\s+)?function\\s*\\*?\\s*${n.replace(/\$/g, '\\$')}\\s*\\(`, 'm').exec(src)
    if (m) pre += `try{if(typeof ${n}==="function")${n}=globalThis[Symbol.for("prioby.count")](${n},${JSON.stringify(n)},${JSON.stringify(file)},${src.slice(0, m.index).split('\n').length})}catch{}`
  }
  return pre ? src.replace(/^(#![^\n]*\n)?((?:\s|\/\/[^\n]*(?:\n|$)|\/\*(?:[^*]|\*(?!\/))*\*\/)*(['"])use strict\3;?)?/, (h) => `${h};${pre}`) : src
}

function read(p) { try { return require('node:fs').readFileSync(p, 'utf8') } catch { return '' } }
function warn(m) { if (Date.now() - warned > 60000) { warned = Date.now(); console.error(`prioby: ${m}`) } }

// --- minimal pprof (profile.proto) encoder: the fields the collector writes ---
function varint(n, o) { while (n > 127) { o.push((n % 128) | 128); n = Math.floor(n / 128) } o.push(n) }
function key(no, wire, o) { varint(no * 8 + wire, o) }
function u(no, n, o) { if (n) { key(no, 0, o); varint(n, o) } }
function bytes(no, b, o) { key(no, 2, o); varint(b.length, o); for (const x of b) o.push(x) }
function packed(no, ns, o) { const t = []; for (const n of ns) varint(n, t); bytes(no, t, o) }
function msg(build) { const o = []; build(o); return o }

function pprof({ types, period, periodValue = 1, cells, startMs, durMs }) {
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
  u(12, periodValue, out)
  return out
}

// for the self-checks: a protobuf's fields as [number, varint or bytes], packed varints, and a profile's stacks (leaf first)
function fields(b) {
  let i = 0
  const f = [], v = () => { let n = 0, m = 1, x; do { x = b[i++]; n += (x & 127) * m; m *= 128 } while (x & 128); return n }
  while (i < b.length) { const k = v(), n = v(); f.push([Math.floor(k / 8), k % 8 === 2 ? b.subarray(i, (i += n)) : n]) }
  return f
}
function varints(b) { const o = []; for (let i = 0; i < b.length;) { let n = 0, m = 1, x; do { x = b[i++]; n += (x & 127) * m; m *= 128 } while (x & 128); o.push(n) } return o }
function stacksOf(b) {
  const f = fields(b), all = (no) => f.filter(([n]) => n === no).map(([, v]) => v), get = (b, no) => fields(b).find(([n]) => n === no)?.[1]
  const names = all(6).map((x) => Buffer.from(x).toString()), fns = new Map(all(5).map((x) => [get(x, 1), names[get(x, 2)]])), locs = new Map(all(4).map((x) => [get(x, 1), fns.get(get(get(x, 4), 1))]))
  return all(2).map((x) => varints(get(x, 1)).map((id) => locs.get(id)).join(' < '))
}

if (require.main === module && process.versions.bun) { // self-check under Bun: bun sdk/node/index.cjs
  const assert = require('node:assert'), fs = require('node:fs'), path = require('node:path'), os = require('node:os')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prioby-check-')) // no node_modules: no package is looked up (or installed)
  fs.writeFileSync(path.join(dir, 'app.cjs'), `const got = []
    Math.random = () => 0 // pick(): every call's stack is taken
    const srv = Bun.serve({ port: 0, async fetch(q) { if (new URL(q.url).pathname === '/api/profiles/writeraw') got.push(...(await q.json()).series); return new Response('') } })
    process.env.PRIOBY_SERVER = '127.0.0.1:' + srv.port + '/' // no scheme, a trailing /
    if (process.env.NOREDIS) Bun.RedisClient = undefined // a hook that fails at start must not stop the others
    require(${JSON.stringify(__filename)})
    const { busyLoop } = require('./lib.cjs')
    const w = new Worker('./worker.cjs') // a Worker gets the SDK: its CPU is named
    async function asyncBusy() { for (const end = Date.now() + 1000; Date.now() < end;) busyLoop() }
    asyncBusy()
    async function saveOrder() { // file syncs, timed under the caller (kind fs)
      const fs = require('node:fs'), fd = fs.openSync('disk.txt', 'w'); fs.fsyncSync(fd); await new Promise((ok) => fs.fdatasync(fd, ok)); fs.closeSync(fd)
      const h = await require('node:fs/promises').open('disk.txt', 'w'); await h.sync(); await h.close()
    }
    saveOrder()
    const calls = Promise.all([import(process.env.NAMES || './names.ts'), new Promise((ok) => { w.onmessage = ok })])
    if (process.env.TOUCH) setTimeout(() => require('node:fs').appendFileSync('names.ts', '\\n'), 100)
    Bun.gc(true)
    if (process.env.PRIOBY_SDK_ENABLED !== '1') { console.log(require('bun:jsc').samplingProfilerStackTraces().traces.length); process.exit() }
    calls.finally(() => setTimeout(() => { console.log(JSON.stringify(got)); srv.stop(true); w.terminate() }, 800))`)
  fs.writeFileSync(path.join(dir, 'lib.cjs'), 'function busyLoop() { let x = 0; for (let i = 0; i < 1e5; i++) x += Math.sqrt(i); return x }\nmodule.exports = { busyLoop }')
  fs.writeFileSync(path.join(dir, 'worker.cjs'), 'function workerBusy() { let x = 0; for (let i = 0; i < 1e5; i++) x += Math.sqrt(i); return x }\nfor (const end = Date.now() + 1500; Date.now() < end;) workerBusy()\npostMessage(1)\nsetInterval(() => {}, 1000)')
  // functions JSC gives no name: each one makes a request through hit, which only BUN_JSC_useTailCalls=0 keeps on the stack
  fs.writeFileSync(path.join(dir, 'names.ts'), `type Id = string // a type, "a string, { and a /regex[/] must not confuse the reader
    const hit = () => fetch('http://' + process.env.PRIOBY_SERVER)
    const quote = async (id: Id): Promise<void> => { const re = /[/"'{(]/g, s = \`a \${id} } {\`; await hit() }
    class Repo { find = async <T,>(x?: T) => { await hit() }; #load = async function () { await hit() }; load() { return this.#load() } }
    const repo = { 'by-id': async () => { await hit() } }, auth = (role: string) => async () => { await hit() }
    const app = { get: (path: string, fn: () => Promise<void>) => fn() }
    const srv = Bun.serve({ port: 0, routes: { '/orders/:id': { GET: async () => { await hit(); return new Response('') }, POST() { hit(); return new Response('') } } } })
    const price = async () => { let x = 0; for (const end = Date.now() + 200; Date.now() < end;) x += Math.sqrt(x + 1); return x }
    await quote('1'); await new Repo().find(); await new Repo().load(); await repo['by-id'](); await auth('admin')(); await price()
    await app.get('/orders', async () => { await hit() }); await Promise.all([1].map(async (n) => { await hit() }))
    for (const method of ['GET', 'POST']) await (await fetch(srv.url + 'orders/1', { method })).text()
    // called on the spot, a constructor, another alphabet, a path that is not ASCII, a function that gives its name to nothing
    const onSpot = async () => { const r = (async () => { await hit() })(); await r }
    class Order { sent: Promise<unknown>; constructor() { this.sent = hit() } }
    const größe = async (maß: number) => { const x = maß / 2; await hit(); return x / 2 }
    const nested = async () => { await app.get('/a/🚀?x=1', async () => { await app.get('/b', async () => { await hit() }) }) }
    await onSpot(); await new Order().sent; await größe(2); await nested(); await (await import('./default.ts')).default()
    await hit(); srv.stop(true)`)
  fs.writeFileSync(path.join(dir, 'default.ts'), `export default async function () { await fetch('http://' + process.env.PRIOBY_SERVER) }`)
  const run = (env) => require('node:child_process').spawnSync(process.execPath, ['app.cjs'], { cwd: dir, encoding: 'utf8',
    env: { ...process.env, PRIOBY_FLUSH: '0.3', BUN_JSC_useSamplingProfiler: '1', BUN_JSC_useTailCalls: '0', ...env } })
  require('node:child_process').spawnSync(process.execPath, ['build', '--target=bun', 'names.ts', '--outfile=bundle.js'], { cwd: dir })
  const bundle = run({ PRIOBY_SDK_ENABLED: '1', NAMES: './bundle.js' })
  const r = run({ PRIOBY_SDK_ENABLED: '1' }), off = run({ PRIOBY_SDK_ENABLED: '0' }), noRedis = run({ PRIOBY_SDK_ENABLED: '1', NOREDIS: '1', BUN_JSC_useTailCalls: '1', TOUCH: '1' }), memOff = run({ PRIOBY_SDK_ENABLED: '1', PRIOBY_MEMORY: '0' })
  fs.rmSync(dir, { recursive: true })
  assert.ok(r.status === 0, `app stopped: ${r.status} ${r.stderr}`)
  assert.match(r.stderr, /hooks: Bun.sql, Bun.redis, fetch, http, https, fs; memory: heap total only/)
  assert.match(noRedis.stderr, /prioby: Bun.redis: .*\n[^]*hooks: Bun.sql, fetch, http, https, fs;/, noRedis.stderr)
  assert.doesNotMatch(r.stderr, /is not set/)
  assert.match(noRedis.stderr, /BUN_JSC_useTailCalls=0 is not set/)
  assert.match(memOff.stderr, /; memory: off$/m)
  assert.ok(!memOff.stdout.includes('prioby_memory') && memOff.stdout.includes('prioby_cpu'), 'PRIOBY_MEMORY=0 under Bun')
  assert.match(noRedis.stderr, /names\.ts changed after the app started/)
  const sent = (name) => { const ss = JSON.parse(r.stdout).filter((s) => s.labels.labels.some((l) => l.name === '__name__' && l.value === name)); return Buffer.concat(ss.map((s) => require('node:zlib').gunzipSync(Buffer.from(s.samples[0].rawProfile, 'base64')))) }
  const prof = sent('prioby_cpu')
  for (const fn of ['busyLoop', 'asyncBusy', 'workerBusy', 'samples']) assert.ok(prof.includes(fn), `prioby_cpu: no ${fn}`)
  const waits = ({ stdout }) => JSON.parse(stdout).filter((s) => s.labels.labels.some((l) => l.name === 'kind' && l.value === 'http')).flatMap((s) => stacksOf(require('node:zlib').gunzipSync(Buffer.from(s.samples[0].rawProfile, 'base64'))))
  for (const [http, what] of [[waits(r), 'Bun'], [waits(bundle), 'a bundle']]) {
    for (const stack of ['quote < (module)', 'find < (module)', '#load < load < (module)', 'by-id < (module)', '<anonymous> in auth < (module)', 'app.get("/orders", ...) < get < (module)', 'Promise.all(map(...)) < (module)',
      'GET /orders/:id', 'POST /orders/:id', '<anonymous> in onSpot < onSpot < (module)', 'Order < (module)', 'app.get("/b", ...) in app.get("/a/🚀", ...) < get < app.get("/a/🚀", ...) in nested < get < nested < (module)', '(module)']) {
      assert.ok(http.includes('hit < ' + stack), `${what}: no stack hit < ${stack} in ${http.join('; ')}`)
    }
    if (what === 'Bun') for (const stack of ['hit < größe < (module)', 'default < (module)']) assert.ok(http.includes(stack), `no stack ${stack} in ${http.join('; ')}`) // a bundler gives them names of its own
    assert.ok(!http.some((x) => /<anonymous>(?! in )/.test(x)), `${what}: a function without a name in ${http.join('; ')}`)
  }
  assert.ok(prof.includes('price'), 'prioby_cpu: no price')
  assert.ok(sent('prioby_memory').includes('[JS heap]'), 'no heap total in prioby_memory')
  const fsSeries = JSON.parse(r.stdout).filter((s) => s.labels.labels.some((l) => l.name === 'kind' && l.value === 'fs'))
  assert.ok(fsSeries.some((s) => require('node:zlib').gunzipSync(Buffer.from(s.samples[0].rawProfile, 'base64')).includes('saveOrder')), 'no kind=fs under saveOrder')
  assert.strictEqual(off.stdout.trim(), '0', `SDK off: the JSC sampler still runs: ${off.stdout} ${off.stderr}`)
} else if (require.main === module) { // self-check: node sdk/node/index.cjs
  const assert = require('node:assert')
  const o = []; varint(300, o); assert.deepStrictEqual(o, [0xac, 0x02])
  const jf = (s) => s.split(' < ').map((x) => { const [name, u] = x.split('@'); return { name, sourceURL: u === 'sdk' ? __filename : u } }) // JSC frames, leaf first
  const af = (s) => appFrames(jf(s)).map((f) => f.name).join(' < ')
  assert.strictEqual(af('fetch < runApp@sdk < prioby@sdk < pay@a.ts < (module)@a.ts'), 'fetch < pay < (module)')
  assert.strictEqual(af('getFileName < @sdk < filter < capture@sdk < prioby@sdk < map < pay@a.ts'), 'map < pay')
  assert.strictEqual(af('bigint < prioby@sdk < pay@a.ts'), 'pay')
  assert.strictEqual(af('captureStackTrace < capture@sdk < prioby@sdk < cb@a.ts < runApp@sdk < @sdk < emit@node:events'), 'cb < emit')
  assert.strictEqual(af('join < add@sdk < done@sdk < @sdk'), '')
  // cpuFrames: JSC frames as Bun gives them (name@file:line#codeblock), leaf first
  const cf = (s) => trim(named(cpuFrames(s.split(' < ').map((x) => { const [, name, u, line, b] = /^(.*?)@(.*?):(\d+)#?(.*)$/.exec(x); return { name, sourceURL: u, line: +line, location: b && `#${b}:DFG:bc#1` } })))).map((f) => `${f.fn}:${f.line}`).join(' < ')
  assert.strictEqual(cpuFrames([{ name: '', line: 4294967295 }]), null) // native time with no JavaScript: the agent's CPU has it
  assert.strictEqual(cf('fib@a.ts:6#F < fib@a.ts:6#F < handleOrder@a.ts:9#B < handleOrder@a.ts:8#W < processTicksAndRejections@:0 < @:0'), 'fib:6 < fib:6 < handleOrder:9')
  assert.strictEqual(cf('fetch@:4294967295 < chargePayment@a.ts:7#C < chargePayment@a.ts:7#X < handleOrder@a.ts:10#B'), 'fetch:0 < chargePayment:7 < handleOrder:10')
  assert.strictEqual(cf('@:4294967295 < pay@a.ts:3#P'), 'pay:3') // an unnamed native leaf: its time is the caller's
  assert.strictEqual(cf('emit@node:events:5 < @:0'), 'emit:5 < (native):0') // no frame of the app's: kept whole
  // named: "name#block" leaf first, ~ in front of the name: Bun gave it none; after /, what the source says: w (has an await: JSC
  // runs it under a wrapper) or n, and which function of the file it is (2 and 3 are inside 1)
  const uw = (t) => named(t.split(' < ').map((x) => { const [, no, fn, b, , w, id] = /^(~?)(.*?)#(\w+)(\/(w|n)(\d))?$/.exec(x); return { fn, raw: no ? '' : fn, file: 'a.ts', block: b, at: w ? { body: true, f: { fn, waits: w === 'w', id: +id, first: +id, last: id === '1' ? 3 : +id } } : null } })).map((f) => f.fn).join(' < ')
  assert.strictEqual(uw('~quote#B/w1 < quote#W < ~pay#P/n2'), 'quote < pay') // a wrapper has the name of what the function is assigned to
  assert.strictEqual(uw('hit#H < ~map(...)#B/w1 < ~map(...)#W/n1 < ~pay#P/w2 < pay#X < main#M'), 'hit < map(...) < pay < main') // or none, Bun 1.3: only the wrapper goes, not the caller too
  assert.strictEqual(uw('~retry(...)#B/n1 < ~withRetry#C/w2 < withRetry#W < main#M'), 'retry(...) < withRetry < main') // no await, no wrapper
  assert.strictEqual(uw('~retry(...)#W/w1 < ~withRetry#C/n4'), 'retry(...) < withRetry') // the wrapper itself on the CPU
  assert.strictEqual(uw('~save(...)#B/w1 < ~helper#W/n2 < ~pay#P/n4'), 'save(...) < pay') // Bun 1.5: the wrapper's place, the function's end, is in the last function inside it
  assert.strictEqual(uw('score#A/n1 < score#B/n2 < score#C/n3 < main#M'), 'score < score < score < main') // repository < service < controller
  assert.strictEqual(uw('score#A/w1 < score#W/w1 < score#B/w2 < score#X/w2'), 'score < score')
  assert.strictEqual(uw('score#A < score#W < main#M'), 'score < main') // no source to read
  assert.strictEqual(uw('score#A < score#B/n2 < main#M'), 'score < score < main') // one place found: score has no await
  assert.strictEqual(uw('@#load#B < main#M'), '#load < main') // Bun 1.5: a #private method with a decorator
  // places that are not the function's own: [name Bun gave, block, what is at its place, line]. spot (id 2) and quote (3) are made in pay (1)
  const pay = { fn: 'pay', id: 1, first: 1, last: 3 }, spot = { fn: '<anonymous> in pay', id: 2, first: 2, last: 2, waits: true, up: pay }, quote = { fn: 'quote', id: 3, first: 3, last: 3, waits: true, up: pay }
  const pl = (...fr) => named(fr.map(([fn, block, at, line = 1]) => ({ fn: fn || '<anonymous>', raw: fn, file: 'a.ts', line, block, at }))).map((f) => f.fn).join(' < ')
  assert.strictEqual(pl(['', 'B', null, 0], ['', 'W', { f: pay, past: quote }], ['', 'P', { f: pay, body: true, call: true }]), 'quote < pay') // it just starts and has no place: its wrapper's is past its end
  assert.strictEqual(pl(['hit', 'H'], ['', 'B', { f: quote, body: true, call: true }], ['quote', 'W', { f: pay, past: quote }], ['', 'P', { f: pay, body: true, call: true }]), 'hit < quote < pay')
  assert.strictEqual(pl(['hit', undefined], ['', undefined, { f: spot, body: true, call: true }], ['', undefined, { f: spot, body: true, end: true }]), 'hit < <anonymous> in pay < pay') // called on the spot: its caller's place is the last one in it
  // trim (prioby_async stacks under Bun): the runtime's frames go, the app's stay
  assert.deepStrictEqual(trim([{ fn: 'pay', file: '/a.ts' }, { fn: '<anonymous>', file: '[native code]' }, { fn: 'processTicksAndRejections', file: '[unknown]' }]).map((f) => f.fn), ['pay'])
  // names from the source: a mark in a file as Bun prints it
  const nm = (js, what = (x) => x.f.fn) => { const n = []; scan(js, n); return n.map(what).join(' | ') } // short: done before scan's first await
  assert.strictEqual(nm('const a = async (x) => {\n  prioby$0_f(/[/"{]/g, "}", `${b(() => prioby$1_g())} {`);\n}, c = x ? () => prioby$2_h() : prioby$3_i();\n'), 'a | b(...) in a | <anonymous> | (module)')
  assert.strictEqual(nm('r = { list: t.input(z(1)).query(async () => {\n  prioby$0_f();\n}), GET: function() {\n  prioby$1_g();\n}() };\n'), 'list: query(...) | <anonymous>')
  // a name in any alphabet, before a division too; a method called async...; a class's constructor; Bun's name for a default export; decorators
  assert.strictEqual(nm('const größe = (maß) => {\n  prioby$0_use(maß / 2, "/");\n  prioby$1_use(maß / 2);\n}, q = {\n  asyncLoad() {\n    prioby$2_f();\n  }\n};\n', (x) => `${x.f.fn} ${x.f.id}`), 'größe 1 | größe 1 | asyncLoad 2')
  assert.strictEqual(nm('class Order extends Base {\n  constructor() {\n    super(() => prioby$0_g());\n    prioby$1_f();\n  }\n}\nexport default function input_default() {\n  prioby$2_f();\n}\n'), 'super(...) in Order | Order | default')
  assert.strictEqual(nm('__decorateElement_ggs2dd8p(_init, 17, "#load", _dec, async function() {\n  prioby$0_f();\n});\n'), '#load')
  // whether JSC runs it under a wrapper: async with an await of its own, not a generator, and not from its parameters
  assert.strictEqual(nm('const a = async (x = prioby$0_now()) => {\n  prioby$1_f(() => prioby$2_g());\n  await x;\n}, b = async () => {\n  prioby$3_f(async () => {\n    await prioby$4_h();\n  });\n}, c = async function* () {\n  await prioby$5_f();\n};\n', (x) => `${x.f.fn} ${x.f.id} ${x.f.waits && x.body}`),
    'a 1 false | a 1 true | f(...) in a 2 false | b 3 false | f(...) in b 4 true | c 5 false')
  assert.strictEqual(nm('const half = (of) => {\n  prioby$0_use(of / 2, of);\n}, q = () => prioby$1_f(4 / 2);\n'), 'half | q') // a variable named of
  assert.strictEqual(nm('router.route("/orders").get(async () => {\n  prioby$0_f();\n}).post(async () => {\n  prioby$1_f();\n});\n'), 'router.route("/orders").get(...) | router.route("/orders").post(...)')
  assert.strictEqual(nm('t.input(z(1)).hook("onRequest", async () => {\n  prioby$0_f();\n});\napp.get("/gr\\u00F6\\u00DFe/\\uD83D\\uDE80/:id", async () => {\n  prioby$1_f();\n});\napp.get("/a\\\\d", () => prioby$2_f());\n'), 'hook(...) | app.get("/größe/🚀/:id", ...) | app.get("/a\\d", ...)')
  assert.strictEqual(nm(`app.get("/${'x'.repeat(151)}", () => prioby$0_f());\n`), 'app.get(...)') // whole or not at all
  // no text of the source but names, keys that read as names, and paths without their query
  assert.strictEqual(nm('post(prioby$0_, "/hooks/a?key=secret", async () => {\n  prioby$1_f();\n});\nm = { "eve@example.com": () => prioby$2_f(), "by-id": () => prioby$3_f() };\nu["eve@example.com"] = () => prioby$4_f();\n'), '(module) | post("/hooks/a", ...) | <anonymous> | by-id | <anonymous>')
  assert.strictEqual(nm('var k = (f, value) => (Reflect.defineProperty(Object(f), "name", { value }), f);\nvar a = k(async (x) => {\n  prioby$0_f(() => prioby$1_g());\n}, "list"), b = Object.defineProperty(async () => prioby$2_f(), "name", { value: "find" }), c = t(async () => {\n  prioby$3_f();\n}, "x");\n'), 'list | f(...) in list | find | c = t(...)') // minified, names kept
  // a bundle runs as it is: JSC's place is the ( or ` after what is called; the name of a callback given to it is not the caller's
  const at = (src, col) => { const m = markAt(src, 0, col, true); return m && `${src.slice(0, m.i)}^${m.end}${src.slice(m.i)}` }
  assert.strictEqual(at('await inTx(async (tx) => {', 11), 'await ^inTx(async (tx) => {')
  assert.strictEqual(at('(0, show)(async () => {', 10), '(0, show)(^,async () => {')
  assert.strictEqual(at('await tx.sql`select`', 13), 'await tx.^sql`select`')
  assert.strictEqual(at('for(let o of[a,b]){', 11), 'for(let o of[^,a,b]){')
  assert.strictEqual(at('return a.b+c', 9), 'return ^a.b+c')
  assert.strictEqual(nm('router.get("/orders", wrap(async (q) => {\n  prioby$0_f();\n  verify("sk_secret", () => prioby$1_g());\n}));\n'), 'router.get("/orders", wrap(...)) | verify(...) in router.get("/orders", wrap(...))')
  const p = pprof({ types: [['async_wait', 'nanoseconds'], ['calls', 'count']], period: ['calls', 'count'], cells: [{ frames: [{ fn: 'listProducts', file: 'a.ts', line: 3 }], values: [5e6, 2] }], startMs: 1000, durMs: 10000 })
  assert.ok(Buffer.from(p).includes(Buffer.from('listProducts')) && Buffer.from(p).includes(Buffer.from('async_wait')))
  // forced failures: unreachable server, a `pg` that throws on load, stack capture that throws. The app must run to the end.
  const fs = require('node:fs'), path = require('node:path'), os = require('node:os')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prioby-check-'))
  fs.mkdirSync(path.join(dir, 'node_modules', 'pg'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'node_modules', 'pg', 'index.js'), 'throw new Error("broken pg")')
  const app = `
    const limit = Error.stackTraceLimit
    process.on('unhandledRejection', () => console.log('unhandled kept')) // the hooks must not handle the app's rejections
    fetch('http://127.0.0.1:1/')
    const srv = require('node:http').createServer((q, s) => s.end('ok')).listen(0, async () => {
      await new Promise((ok) => require('node:http').get({ port: srv.address().port }, (r) => { r.resume(); r.on('end', ok) }))
      await fetch('http://127.0.0.1:1/').catch(() => {})
      if (Error.stackTraceLimit !== limit) throw new Error('stackTraceLimit changed')
      await new Promise((ok) => setTimeout(ok, 1500)) // uploads fail meanwhile
      Error.captureStackTrace = () => { throw new Error('boom') }
      await fetch('http://127.0.0.1:1/').catch(() => {})
      console.log('app ok'); srv.close()
    })`
  const r = require('node:child_process').spawnSync(process.execPath, ['--require', __filename, '-e', app], { cwd: dir, encoding: 'utf8',
    env: { ...process.env, PRIOBY_SDK_ENABLED: '1', PRIOBY_SERVER: 'http://127.0.0.1:1', PRIOBY_FLUSH: '0.3' } })
  fs.rmSync(dir, { recursive: true })
  assert.ok(r.status === 0 && r.stdout.includes('app ok'), `app stopped: ${r.status} ${r.stderr}`)
  assert.ok(r.stdout.includes('unhandled kept'), 'an unhandled fetch rejection was swallowed')
  assert.match(r.stderr, /^prioby: sdk 1\.4\.1 on, sending to http:\/\/127\.0\.0\.1:1; hooks: fetch, http, https, fs; memory: on$/m)
  assert.match(r.stderr, /prioby: writeraw: nothing sent to http:\/\/127\.0\.0\.1:1: connect ECONNREFUSED/)
  // PRIOBY_SERVER and fetch's errors as they are logged; PRIOBY_MEMORY=0
  assert.strictEqual(serverUrl(' parca:7070/ '), 'http://parca:7070')
  assert.strictEqual(serverUrl('HTTPS://p.example:443//'), 'HTTPS://p.example:443')
  assert.match(fetchError(Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('self-signed certificate'), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' }) })),
    /^fetch failed: DEPTH_ZERO_SELF_SIGNED_CERT \(a private CA: start the app with NODE_EXTRA_CA_CERTS=/)
  assert.match(fetchError(Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('x'), { code: 'ECONNREFUSED' }) })), /^fetch failed: ECONNREFUSED \(PRIOBY_SERVER is to be Parca's address/)
  assert.match(fetchError(Object.assign(new Error('write EPROTO 80:error:0A00010B:SSL routines\n'), { code: 'EPROTO' })), /^the TLS handshake failed \(a server without TLS has an http:\/\/ address\)$/)
  const memOff = require('node:child_process').spawnSync(process.execPath, ['--require', __filename, '-e', 'setTimeout(() => {}, 100)'], { encoding: 'utf8',
    env: { ...process.env, PRIOBY_SDK_ENABLED: '1', PRIOBY_SERVER: 'http://127.0.0.1:1', PRIOBY_MEMORY: '0' } })
  assert.match(memOff.stderr, /; memory: off$/m)
  // memory turns itself off with a large heap; V8's one heap sampler runs on for another profiler in the app, which would end it otherwise
  for (const other of [true, false]) {
    const r = require('node:child_process').spawnSync(process.execPath, ['--require', __filename, '-e', `
      if (${other}) require.cache['/app/node_modules/@datadog/pprof/prebuilds/node-137.node'] = {}
      globalThis.big = Array.from({ length: 300 }, () => new Array(131072).fill(1.5))
      const s = new (require('node:inspector').Session)()
      s.connect()
      setTimeout(() => s.post('HeapProfiler.getSamplingProfile', (e) => { console.log(e ? 'stopped' : 'sampling'); process.exit() }), 1500)`],
    { encoding: 'utf8', env: { ...process.env, PRIOBY_SDK_ENABLED: '1', PRIOBY_SERVER: 'http://127.0.0.1:1', PRIOBY_FLUSH: '0.3' } })
    assert.match(r.stderr, /memory turned off: a heap profile of 3\d\d MB/)
    assert.strictEqual(r.stdout, other ? 'sampling\n' : 'stopped\n')
    assert.strictEqual(/runs on for the other profiler in this app \(.*pprof/.test(r.stderr), other)
  }
  const bad = require('node:child_process').spawnSync(process.execPath, ['--require', __filename, '-e', 'setTimeout(() => {}, 300)'], { encoding: 'utf8',
    env: { ...process.env, PRIOBY_SDK_ENABLED: '1', PRIOBY_SERVER: 'http://127.0.0.1:1', PRIOBY_FLUSH: 'x' } })
  assert.match(bad.stderr, /PRIOBY_FLUSH=x is not seconds/)
  assert.doesNotMatch(bad.stderr, /writeraw/, 'PRIOBY_FLUSH=x: uploads every 1 ms')

  // the last batch: sent when the program ends by itself, and on SIGTERM when the app handles it; with no handler of
  // the app's, SIGTERM still ends a program stuck in a loop at once
  const ends = (env) => {
    const out = path.join(os.tmpdir(), `prioby-end-${process.pid}-${env.TERM_IT || 0}${env.TERM_ALONE || 0}`)
    const r = require('node:child_process').spawnSync(process.execPath, ['-e', `const fs = require('node:fs')
      const srv = require('node:http').createServer((q, s) => { let b = ''; q.on('data', (c) => { b += c }); q.on('end', () => { if (q.url.includes('writeraw')) fs.appendFileSync(${JSON.stringify(out)}, b); s.setHeader('connection', 'close'); s.end() }) })
      srv.listen(0, async () => {
        srv.unref()
        process.env.PRIOBY_SERVER = 'http://127.0.0.1:' + srv.address().port
        require(${JSON.stringify(__filename)})
        async function lastCall() { await fetch(process.env.PRIOBY_SERVER + '/x') }
        await lastCall()
        if (process.env.TERM_IT) { process.on('SIGTERM', () => setTimeout(() => process.exit(0), 1500)); setInterval(() => {}, 1000); process.kill(process.pid, 'SIGTERM') }
        if (process.env.TERM_ALONE) { setTimeout(() => {}, 10); const t = Date.now(); require('node:child_process').exec('kill -TERM ' + process.pid); while (Date.now() - t < 4000); }
      })`], { encoding: 'utf8', timeout: 10000, env: { ...process.env, PRIOBY_SDK_ENABLED: '1', PRIOBY_FLUSH: '60', ...env } })
    const sent = read(out); fs.rmSync(out, { force: true })
    return { r, sent }
  }
  const end1 = ends({}), end2 = ends({ TERM_IT: '1' }), t3 = Date.now(), end3 = ends({ TERM_ALONE: '1' }), took3 = Date.now() - t3
  assert.ok(end1.r.status === 0 && end1.sent.includes('prioby_async'), `at the end: ${end1.r.status} ${end1.r.stderr} ${end1.sent}`)
  assert.ok(end2.r.status === 0 && end2.sent.includes('prioby_async'), `on SIGTERM, the app's handler: ${end2.r.status} ${end2.r.signal} ${end2.r.stderr}`)
  assert.ok(end3.r.signal === 'SIGTERM' && took3 < 3500, `SIGTERM in a busy loop, no handler: ${end3.r.signal} after ${took3} ms`)

}
if (require.main === module) { // both: hooks, operation labels and (Node) PRIOBY_COUNT, against fakes shaped like mysql2 3.27, ioredis 6.2,
  // mongodb 7.10, node-redis 4.7 and Prisma 6.19 and 7.10, and a local server that takes the uploads
  const assert = require('node:assert'), fs = require('node:fs'), path = require('node:path'), os = require('node:os')
  assert.strictEqual(sqlOp('/* x */ select a from "public"."orders" where id = $1'), 'SELECT public.orders')
  assert.strictEqual(sqlOp('INSERT INTO items(a) VALUES ($1)'), 'INSERT items')
  assert.strictEqual(sqlOp('  UPDATE `carts` SET n = 1'), 'UPDATE carts')
  assert.strictEqual(sqlOp('BEGIN'), 'BEGIN')
  assert.strictEqual(sqlOp('(SELECT * FROM a) UNION (SELECT 1)'), 'SELECT a')
  assert.strictEqual(sqlOp("SELECT 'hello from alice@x' AS note"), 'SELECT') // no word of a value
  assert.strictEqual(sqlOp("SELECT extract(epoch FROM at), count(*) FILTER (WHERE title LIKE '%from bob%') FROM posts"), 'SELECT posts')
  assert.strictEqual(sqlOp("SELECT a -- the customer's note\n, 'a gift from anna' FROM orders"), 'SELECT orders')
  assert.strictEqual(sqlOp("SELECT /* don't */ 'a gift from anna' AS note"), 'SELECT')
  assert.strictEqual(sqlOp("SELECT 1 # don't\n, 'a gift from anna' FROM orders"), 'SELECT')
  assert.strictEqual(sqlOp('SELECT b IS DISTINCT FROM 4711, substring(lower(c) from 4711) FROM ONLY größe'), 'SELECT größe')
  assert.deepStrictEqual(['file:///app/a.mjs?token=x', 'data:text/javascript,secret', '/app/a?b.js'].map((f) => frame('f', f, 1, 1).file), ['file:///app/a.mjs', 'data:', '/app/a?b.js'])
  assert.deepStrictEqual([shares(3, [1, 1, 1, 1, 1, 1]), shares(100, [1, 2, 1]), shares(5, [0, 0])], [[1, 0, 1, 0, 1, 0], [25, 50, 25], [0, 5]])
  const boxed = performance.now() // a comment drawn as a box, or never closed: no time to be lost over it
  assert.strictEqual(sqlOp('-'.repeat(48)), '') // the rule of 1.2.0 took 20 s for these
  assert.strictEqual(sqlOp(`/${'*'.repeat(1e5)}\n${'-- x\n'.repeat(1e4)}`), '')
  assert.ok(performance.now() - boxed < 5000, 'sqlOp: slow on a long comment')
  // the examples all SDKs share (not in the npm package)
  const examples = (f) => read(path.join(__dirname, '../testdata', f)).split('\n').filter((l) => l && l[0] !== '#').map((l) => l.split('\t').map((x) => x.replace(/\\([\\nt])/g, (_, c) => ({ n: '\n', t: '\t' })[c] || c)))
  for (const [text, label] of examples('labels.tsv')) assert.strictEqual(sqlOp(text), label, text)
  for (const [what, cgroup, mountinfo, POD_NAME, HOSTNAME, namespace, labels] of examples('identity.tsv')) {
    const got = identity((f) => f.endsWith('cgroup') ? cgroup : f.endsWith('mountinfo') ? mountinfo : namespace, { POD_NAME, HOSTNAME })
    assert.deepStrictEqual(got, Object.fromEntries(labels.split(',').filter(Boolean).map((x) => x.split('='))), what)
  }
  assert.strictEqual(countSrc("'use strict';\r\nfunction a() {}\r\n", 'x.js', ['a']).split('\r\n')[0].replace(/try\{.*/, 'try'), "'use strict';;try") // CRLF
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'prioby-check-'))
  // shaped like Prisma's: lazy promises with a tag, whose catch() and finally() do not go through then(); an export that cannot be changed
  const prismaRuntime = `const lazy = (cb) => { let p; const run = () => p ??= cb(); return { then: (a, b) => run().then(a, b), catch: (b) => run().catch(b), finally: (f) => run().finally(f), requestTransaction: () => run(), [Symbol.toStringTag]: 'PrismaPromise' } }
    class PrismaClient { _originalClient = this; _createPrismaPromise = lazy
      constructor() { const c = this, call = (action, cb) => (args) => c._createPrismaPromise(cb || (() => c._request()), { action, model: 'Order', args }); this.order = { findMany: call('findMany'), delete: call('delete', async () => { await 0; throw new Error('no order') }) }; return new Proxy(this, {}) }
      _request() { return new Promise((ok) => setTimeout(() => ok([]), 3)) }
      _executeRequest() { return this._request() }
      _runtimeDataModel = { models: { Order: {} } }
      _transactionWithCallback({ callback }) { return callback(new Proxy({}, { get: (_, k) => k === 'order' ? { findMany: () => lazy(() => this._request()), create: () => lazy(() => this._request()), draft() { return this.create() } } : this[k] })) }
      $transaction(a) { return Array.isArray(a) ? Promise.all(a.map((p) => p.requestTransaction())) : this._transactionWithCallback({ callback: a }) }
      $extends(all) { const c = this; return { order: { findMany: (args) => c._createPrismaPromise(() => all({ args, query: () => c._createPrismaPromise(() => c._executeRequest()) }), { action: 'findMany', model: 'Order', args }) } } }
      $queryRawUnsafe(q) { return this._createPrismaPromise(() => this._request()) } }
    const define = Object.defineProperty; define(exports, 'getPrismaClient', { get: () => () => PrismaClient, enumerable: true })
    0 && (module.exports = { getPrismaClient })` // as esbuild writes it: Node's import finds the names in the text
  const files = {
    'node_modules/mysql2/lib/base/connection.js': `const E = require('node:events')
      module.exports = class BaseConnection { query(sql, values, cb) {
        if (typeof values === 'function') cb = values
        if (!cb) { const e = new E(); e.then = () => { throw new Error('mysql2: not a promise') }; setTimeout(() => sql.includes('nofrom') ? e.emit('error', new Error('no table')) : e.emit('end'), 5); return e }
        setTimeout(() => { cb(null, [1]); if (sql.includes('twice')) cb(null, [1]) }, 5) }
        execute(...a) { return this.query(...a) } }`,
    'node_modules/mysql2/lib/connection.js': `module.exports = class Connection extends require('./base/connection.js') {}`,
    'node_modules/mysql2/lib/pool.js': `const Connection = require('./connection.js')
      module.exports = class Pool { getConnection(cb) { setImmediate(() => cb(null, new Connection())) }
        query(sql, values, cb) { if (typeof values === 'function') { cb = values; values = [] } this.getConnection((e, c) => c.query(sql, values, cb)) }
        execute(...a) { return this.query(...a) } }`,
    'node_modules/mysql2/index.js': `module.exports = { Connection: require('./lib/connection.js'), Pool: require('./lib/pool.js') }`,
    'node_modules/pg/lib/client.js': `module.exports = class Client { query(text, values, cb) {
        if (typeof values === 'function') cb = values
        const p = new Promise((ok) => setTimeout(() => ok({ rows: [] }), 3)); if (!cb) return p; p.then((r) => cb(null, r)) } }`,
    'node_modules/pg-pool/index.js': `const Client = require('pg/lib/client.js')
      module.exports = class Pool { connect(cb) { setImmediate(() => cb(null, new Client())) } // pg-pool: query() gets a client, then queries it
        query(text, values, cb) { let ok; const p = new Promise((r) => { ok = r }); this.connect((e, c) => c.query(text, values, (e, r) => cb ? cb(e, r) : ok(r))); return cb ? undefined : p } }`,
    'node_modules/pg/package.json': '{"main": "lib/index.js"}',
    'node_modules/pg/lib/index.js': `module.exports = { Client: require('./client.js'), Pool: require('pg-pool') }`,
    'node_modules/mysql2/package.json': '{"main": "index.js", "exports": {".": "./index.js", "./promise": "./promise.js"}}',
    'node_modules/mysql2/promise.js': `const core = require('./index.js')
      exports.createConnection = async () => { const c = new core.Connection(); return { query: (s, v) => new Promise((ok, no) => c.query(s, v, (e, r) => e ? no(e) : ok([r]))) } }`,
    'node_modules/ioredis/package.json': '{"main": "built/index.js"}',
    'node_modules/ioredis/built/index.js': `module.exports = require('./Redis.js').default`,
    'node_modules/ioredis/built/Pipeline.js': `exports.default = class Pipeline { options = { enableAutoPipelining: true }; queue = []; sendCommand(c) { this.queue.push(c); return this } }`,
    'node_modules/ioredis/built/Redis.js': `const { default: Pipeline } = require('./Pipeline.js')
      class Command { constructor(name) { this.name = name; this.promise = new Promise((ok, no) => { this.resolve = ok; this.reject = no }) } }
      class Redis { // commands sent before the connection is up wait in a queue and are sent again from the connect event
        constructor() { this.queue = []; setTimeout(() => { this.up = true; for (const c of this.queue) this.sendCommand(c) }, 20) }
        sendCommand(c) { if (!this.up) this.queue.push(c); else setTimeout(() => c.name === 'bad' ? c.reject(new Error('ERR')) : c.resolve('OK'), 3); return c.promise }
        exec() { const c = new Command('bad'), out = c.promise.catch((e) => e.message); this.sendCommand(c); return out } // a pipeline takes its commands' errors itself
        get(k) { const c = new Command('get'), p = this.sendCommand(c); if (p !== c.promise) throw new Error("not ioredis's own promise"); return p }
        incr(k) { const c = new Command('incr'), p = new Pipeline().sendCommand(c); setImmediate(() => p.queue.forEach((c) => this.sendCommand(c))); return c.promise } } // as with enableAutoPipelining
      exports.default = Redis`,
    'node_modules/stripe/package.json': '{"main": "cjs/RequestSender.js"}',
    'node_modules/stripe/cjs/RequestSender.js': `exports.RequestSender = class RequestSender { _request() { return new Promise((ok) => setImmediate(() => fetch('http://127.0.0.1:1').catch(ok))) } }`,
    'node_modules/@grpc/grpc-js/package.json': '{"main": "build/src/index.js"}',
    'node_modules/@grpc/grpc-js/build/src/index.js': `const make = require('./make-client.js'); Object.defineProperty(exports, 'makeClientConstructor', { enumerable: true, get: () => make.makeClientConstructor })`,
    'node_modules/@grpc/grpc-js/build/src/make-client.js': `exports.makeClientConstructor = (service) => { class C {} C.service = service
      for (const [n, d] of Object.entries(service)) C.prototype[n] = Object.assign((m, cb) => { setTimeout(() => cb(null, m), 3) }, d)
      return C }
      exports.loadPackageDefinition = (d) => d`,
    'node_modules/undici/index.js': `class Dispatcher { request(opts, cb) { if (!cb) return new Promise((ok, no) => this.request(opts, (e, d) => e ? no(e) : ok(d))); setTimeout(() => cb(null, { statusCode: 200 }), 3) } }
      class Pool extends Dispatcher {}
      exports.Dispatcher = Dispatcher; exports.Pool = Pool
      exports.fetch = async function fetch() {}
      exports.request = (url, opts) => new Pool().request({ ...opts, path: '/' })`,
    'node_modules/redis/index.js': `module.exports = require('@redis/client')`,
    'node_modules/@redis/client/package.json': '{"main": "dist/index.js"}',
    'node_modules/@redis/client/dist/lib/client/commands.js': 'exports.default = { HGETALL: {}, hGetAll: {} }',
    'node_modules/@redis/client/dist/index.js': `const RedisClient = require('./lib/client/index.js').default
      exports.createClient = () => new RedisClient()`,
    'node_modules/@redis/client/dist/lib/client/index.js': `const commands = require('./commands.js').default
      class RedisClient { // node-redis 4: each command method calls commandsExecutor, taken when the class was made
        async commandsExecutor(command, args) { return this.#send(args) }
        sendCommand(args) { return this.#send(args) }
        _executeMulti(commands) { return this.#send(commands) } // 5 and 6
        #send(args) { return new Promise((ok) => setTimeout(() => ok('OK'), 3)) } }
      const executor = RedisClient.prototype.commandsExecutor
      for (const name of Object.keys(commands)) RedisClient.prototype[name] = function (...args) { return executor.call(this, commands[name], args, name) }
      exports.default = RedisClient`,
    'node_modules/postgres/package.json': '{"main": "cjs/src/index.js", "exports": {"import": "./src/index.js", "default": "./cjs/src/index.js"}}',
    'node_modules/postgres/cjs/src/index.js': '',
    'node_modules/postgres/src/package.json': '{"type": "module"}',
    'node_modules/postgres/src/index.js': `import { Query } from './query.js'
      export default () => (strings) => new Query(strings, (q) => setTimeout(() => q.resolve([]), 3))`,
    'node_modules/postgres/src/query.js': `export class Query extends Promise {
      constructor(strings, handler) { let resolve; super((ok) => { resolve = ok }); this.strings = strings; this.handler = handler; this.resolve = resolve }
      static get [Symbol.species]() { return Promise }
      then(...a) { this.handler(this); return super.then(...a) } }`,
    // under `bun --hot`: after an edit all of these run again, the SDK too, in the same process
    'hot.mjs': `import pg from 'pg'
      import postgres from 'postgres'
      import { appendFileSync } from 'node:fs'
      globalThis.runs = (globalThis.runs || 0) + 1
      if (runs === 1) {
        globalThis.got = []
        const srv = Bun.serve({ port: 0, async fetch(q) { got.push(...(await q.json()).series); return new Response('{}') } })
        process.env.PRIOBY_SERVER = '127.0.0.1:' + srv.port
      }
      require(${JSON.stringify(__filename)})
      await Bun.sleep(1200)
      await new pg.Client().query('SELECT * FROM hot')
      await postgres()\`SELECT * FROM hot\`
      if (runs < 3) appendFileSync('hot.mjs', '//'); else setTimeout(() => { console.log(JSON.stringify(got)); process.exit() }, 1000)`,
    // a query builder: its query is sent by a runner, after an await
    'node_modules/knex/package.json': '{"main": "knex.js"}',
    'node_modules/knex/knex.js': `exports.Builder = require('./lib/query/querybuilder.js')`,
    'node_modules/knex/lib/query/querybuilder.js': `const Runner = require('../execution/runner.js')
      module.exports = class Builder { constructor(client) { this.client = client } from(t) { this.table = t; return this } then(ok, no) { return new Runner(this).run().then(ok, no) } }`,
    'node_modules/knex/lib/execution/runner.js': `module.exports = class Runner { constructor(b) { this.builder = b } ensureConnection(cb) { return new Promise((ok) => setTimeout(() => cb().then(ok), 1)) } // from a callback: V8 cannot follow it
      run() { return this.ensureConnection(() => this.query('SELECT * FROM ' + this.builder.table)) } query(sql) { return this.builder.client.query(sql) } }`,
    'node_modules/sequelize/package.json': '{"main": "lib/index.js"}',
    'node_modules/sequelize/lib/index.js': `exports.Model = require('./model.js')`,
    'node_modules/sequelize/lib/model.js': `module.exports = class Model { static async findAll() { await null; return this.select() } static async select() { await new Promise((ok) => setTimeout(ok, 1)); return this.client.query('SELECT * FROM sequelized') } }`,
    // an ES module that calls the driver for the app: nothing tells the SDK that it is loaded
    'node_modules/kysely/package.json': '{"type": "module", "exports": "./dist/esm/driver/default-connection-provider.js"}',
    'node_modules/kysely/dist/esm/driver/default-connection-provider.js': `export class DefaultConnectionProvider { constructor(client) { this.client = client } async provideConnection(consumer) { await new Promise((ok) => setTimeout(ok, 1)); return await consumer(this.client) } }`,
    'node_modules/drizzle-orm/package.json': '{"main": "index.cjs"}',
    'node_modules/drizzle-orm/query-promise.cjs': `exports.QueryPromise = class QueryPromise { then(ok, no) { return this.execute().then(ok, no) } catch(no) { return this.then(undefined, no) } }`,
    'node_modules/drizzle-orm/index.cjs': `const { QueryPromise } = require('./query-promise.cjs')
      class Typed {}
      class SelectBase extends Typed { client; constructor(client, table) { super(); this.client = client; this.table = table } }
      class Select extends SelectBase { execute() { return this.table === 'nowhere' ? Promise.reject(new Error('no table')) : this.client.query('SELECT * FROM ' + this.table) } }
      for (const k of ['then', 'catch']) Object.defineProperty(Select.prototype, k, Object.getOwnPropertyDescriptor(QueryPromise.prototype, k)) // drizzle's applyMixins
      class Insert extends QueryPromise { constructor(client) { super(); this.client = client } execute() { return this.client.query('INSERT INTO drizzled') } }
      exports.drizzle = (client) => ({ select: () => ({ from: (t) => new Select(client, t) }), insert: () => new Insert(client), transaction: async () => { await null; await new Insert(client) } })`,
    'node_modules/@prisma/client/package.json': '{"main": "default.js"}',
    'node_modules/@prisma/client/default.js': `module.exports = { ...require('./generated.js') }`,
    'node_modules/@prisma/client/generated.js': `exports.PrismaClient = require('./runtime/library.js').getPrismaClient()`,
    'node_modules/@prisma/client/runtime/library.js': prismaRuntime,
    'seven/node_modules/@prisma/client/package.json': '{"main": "default.js"}',
    'seven/node_modules/@prisma/client/default.js': `throw new Error('no client in node_modules')`,
    'seven/node_modules/@prisma/client/runtime/client.js': prismaRuntime,
    'seven/node_modules/.prisma/client/schema.prisma': '', // left there by an older generator
    'seven/node_modules/pg/lib/client.js': `console.error('pg is loaded')`, // installed, and not used by this app
    'seven/node_modules/pg/package.json': '{"main": "lib/client.js"}',
    'seven/node_modules/drizzle-orm/package.json': '{"main": "index.cjs"}', // and no index.cjs: an image with only the files that are used
    'seven/node_modules/drizzle-orm/query-promise.js': 'exports.QueryPromise = class { then() {} }',
    'seven/out/runtime/library.js': prismaRuntime, // a client generated into a folder of the app's, with a runtime of its own
    'seven/out/index.js': `require('mysql2/lib/connection.js'); exports.PrismaClient = require('./runtime/library.js').getPrismaClient()`,
    'seven/node_modules/mysql2/lib/connection.js': `module.exports = class Connection {}`, // of a version that has its query() elsewhere
    'seven/generated.mjs': `import * as runtime from '@prisma/client/runtime/client.js'
      export const PrismaClient = runtime.getPrismaClient()`,
    'seven/app.mjs': `import { PrismaClient } from './generated.mjs'
      import net from 'node:net'
      if (process.platform === 'linux') for (const port of [5432, 6379]) { // with a server of its own, when nobody listens there
        const go = () => net.connect(port).on('error', () => {}).unref()
        net.createServer((c) => c.unref()).on('error', go).listen(port, go).unref()
      }
      import out from './out/index.js'
      async function sevenOrders() { await new PrismaClient().order.findMany({}) }
      async function outOrders() { await new out.PrismaClient().order.findMany({}) }
      await sevenOrders(); await outOrders()`,
    'node_modules/@prisma/adapter-mariadb/index.js': `exports.run = (conn) => new Promise((ok) => conn.query('SELECT * FROM adapter', ok))`,
    'node_modules/mongodb/package.json': '{"main": "lib/index.js"}',
    'node_modules/mongodb/lib/operations/execute_operation.js': `exports.executeOperation = async (client, op) => { await new Promise((ok) => setTimeout(ok, 3)); return op.run ? op.run() : [] }`,
    'node_modules/mongodb/lib/index.js': `const eo = require('./operations/execute_operation.js')
      class FindOperation { constructor(c) { this.ns = { db: 'shop', collection: c } } get commandName() { return 'find' } }
      class InsertOneOperation { constructor(c) { this.ns = { db: 'shop', collection: c } } }
      class AggregateOperation { constructor(c) { this.ns = { db: 'shop' }; this.target = c } get commandName() { return 'aggregate' } }
      class FindAndModifyOperation { constructor(c) { this.ns = { db: 'shop', collection: '$cmd' }; this.collection = { collectionName: c } } get commandName() { return 'findAndModify' } }
      class InsertOperation { constructor(c, o) { this.ns = { db: 'shop', collection: c }; this.options = o } }
      class InsertManyOperation { constructor(c, o) { this.collection = { collectionName: c }; this.options = o } run() { return (0, eo.executeOperation)(null, new InsertOperation(this.collection.collectionName, { ...this.options })) } } // drivers 4 and 5
      class Collection { constructor(n) { this.n = n }
        find() { return (0, eo.executeOperation)(null, new FindOperation(this.n)) }
        async insertOne() { return (0, eo.executeOperation)(null, new InsertOneOperation(this.n)) }
        async insertMany(docs, o) { return (0, eo.executeOperation)(null, new InsertManyOperation(this.n, { ...o })) }
        async findOneAndUpdate() { return (0, eo.executeOperation)(null, new FindAndModifyOperation(this.n)) }
        async countDocuments() { return (0, eo.executeOperation)(null, new AggregateOperation(this.n)) } }
      exports.Collection = Collection`,
    // mongoose 5 to 8: from callbacks, which V8 cannot follow
    'node_modules/mongoose/package.json': '{"main": "index.js"}',
    'node_modules/mongoose/index.js': `exports.Model = require('./lib/model.js'); exports.Query = require('./lib/query.js')`,
    'node_modules/mongoose/lib/drivers/node-mongodb-native/collection.js': `const { Collection } = require('mongodb')
      module.exports = class NativeCollection { find() { return new Collection('moose').find() } insertOne() { return new Collection('moose').insertOne() } insertMany(docs, o) { return new Collection('moose').insertMany(docs, o) } bulkWrite() {} }`,
    'node_modules/mongoose/lib/model.js': `const NativeCollection = require('./drivers/node-mongodb-native/collection.js'), later = (f) => new Promise((ok) => setTimeout(() => f().then(ok), 1))
      const Model = module.exports = function Model() {}
      Model.prototype.$__handleSave = () => new NativeCollection().insertOne()
      Model.prototype.save = async function save() { await later(() => this.$__handleSave()) }
      Model.insertMany = async function insertMany(docs, o) { await later(() => new NativeCollection().insertMany(docs, o)) }
      Model.bulkWrite = async function bulkWrite() {}`,
    'node_modules/mongoose/lib/query.js': `const NativeCollection = require('./drivers/node-mongodb-native/collection.js')
      const Query = module.exports = function Query() { this._hooks = {} }
      Query.prototype.exec = function exec() { return new Promise((ok) => setTimeout(() => this._find().then(ok), 1)) }
      Query.prototype._find = (() => function _wrappedThunk() { return new NativeCollection().find() })()`,
    'lib.cjs': `// header
      'use strict'
      function priced(n) { return n * 2 }
      async function slowTotal(n) { await new Promise((ok) => setTimeout(ok, 20)); return n }
      function onError(err, req, res, next) {}
      function deco() { const p = new Promise((ok) => setTimeout(ok, 20)); p.cancel = () => 'cancelled'; return p }
      function unfinished() { return { where: () => 1, then() { throw new Error('the query ran before its where()') } } }
      const strict = (function () { return this })() === undefined
      module.exports = { priced, slowTotal, onError, deco, unfinished, strict, nodeFetch: process.versions.bun && require('node-fetch') }`,
    'app.mjs': `import lib from './lib.cjs'
      import mysql from 'mysql2'
      import mysqlp from 'mysql2/promise'
      import Redis from 'ioredis'
      import grpc from '@grpc/grpc-js'
      import { Collection } from 'mongodb'
      import mongoose from 'mongoose'
      import { request, Pool, fetch as undiciFetch } from 'undici'
      import postgres from 'postgres'
      import knex from 'knex'
      import { Model } from 'sequelize'
      import { DefaultConnectionProvider } from 'kysely'
      import pg from 'pg'
      import { createClient } from 'redis'
      import { RequestSender } from 'stripe'
      import { PrismaClient } from '@prisma/client'
      import adapter from '@prisma/adapter-mariadb'
      import { drizzle } from 'drizzle-orm'
      import { openSync, closeSync, fsyncSync, fdatasync } from 'node:fs'
      import { open } from 'node:fs/promises'
      export function shipQuote() { return 1 }
      if (lib.onError.length !== 4 || !lib.strict || lib.unfinished().where() !== 1) throw new Error('count changed the function')
      const conn = new mysql.Connection(), pool = new mysql.Pool()
      if (conn.query.name !== 'query' || conn.query.length !== 3 || fetch.name !== 'fetch' || openSync.name !== 'openSync') throw new Error('a hooked function looks changed')
      function cbOrders() { return new Promise((ok) => conn.query('SELECT * FROM orders WHERE id = ?', [1], () => conn.query('UPDATE orders SET n = 1', ok))) }
      await cbOrders()
      await new Promise((ok) => pool.query('INSERT INTO items VALUES (1)', ok)) // the pool's own conn.query is not counted again
      await new Promise((ok) => conn.query('DELETE FROM carts').once('end', ok)) // no callback: an emitter
      await new Promise((ok) => conn.query('SELECT * FROM nofrom').once('error', ok)) // ends with an error alone
      await new Promise((ok) => conn.query('SELECT * FROM twice', [], ok)) // calls its callback twice
      async function pgCarts() { await new pg.Pool().query('SELECT * FROM carts WHERE id = $1', [1]); await new pg.Client().query('SELECT * FROM carts') }
      await pgCarts() // the pool's own query on its client is not counted again
      // a burst past the stack budget: every call counted, a share of the stacks taken
      function burstA() { return new Promise((ok) => conn.query('SELECT * FROM burst', [], ok)) }
      function burstB() { return new Promise((ok) => conn.query('SELECT * FROM burst', [], ok)) }
      const { captureStackTrace } = Error
      let taken = 0
      Error.captureStackTrace = (...a) => { if (Error.stackTraceLimit === 64) taken++; return captureStackTrace(...a) }
      await Promise.all(Array.from({ length: 2000 }, (_, i) => i % 4 ? burstA() : burstB()))
      Error.captureStackTrace = captureStackTrace
      if (taken < 50 || taken > 500) throw new Error(taken + ' stacks taken of 2000 calls at once')
      // in a second of its own, 20 and 20 at once: every stack is taken
      await new Promise((ok) => setTimeout(ok, 1010 - performance.now() % 1000))
      function halfA() { return new Promise((ok) => conn.query('SELECT * FROM halves', [], ok)) }
      function halfB() { return new Promise((ok) => conn.query('SELECT * FROM halves', [], ok)) }
      await Promise.all(Array.from({ length: 40 }, (_, i) => i % 2 ? halfA() : halfB()))
      Model.client = new pg.Client()
      async function knexed() { await new knex.Builder(Model.client).from('knexed') }
      async function sequelized() { await Model.findAll() }
      const provider = new DefaultConnectionProvider(Model.client)
      async function kyselyed() { await provider.provideConnection((c) => c.query('SELECT * FROM kyselyed')) }
      await knexed(); await sequelized(); await kyselyed(); await kyselyed()
      const sql = postgres()
      async function postgresed() { await sql\`SELECT * FROM postgresed\` }
      await postgresed()
      async function promiseOrders() { const [rows] = await (await mysqlp.createConnection()).query('select 1', []); return rows }
      await promiseOrders()
      const redis = new Redis()
      async function cartRedis() { await Promise.all([redis.get('a'), redis.get('b')]) } // queued, sent again at connect
      await cartRedis()
      async function autoRedis() { await redis.incr('n') }
      await autoRedis()
      if (await redis.exec() !== 'ERR') throw new Error('a pipeline lost its error') // and nothing is left unhandled: that would end the app
      const Greeter = grpc.makeClientConstructor({ sayHello: { path: '/shop/SayHello' } })
      async function grpcHello() { await new Promise((ok) => new Greeter().sayHello(1, ok)) }
      await grpcHello()
      if (Greeter.prototype.sayHello.path !== '/shop/SayHello') throw new Error('the gRPC method lost its path')
      const orders = new Collection('orders')
      async function mongoOrders() { await orders.find(); await orders.insertOne({}); await orders.countDocuments(); await orders.insertMany([{}]); await orders.findOneAndUpdate() }
      await mongoOrders()
      async function moosed() { const o = {}; await new mongoose.Model().save(); await mongoose.Model.insertMany([], o); if (Reflect.ownKeys(o).length) throw new Error('changed'); await new mongoose.Query().exec() }
      await moosed()
      async function searchUndici() { await undiciFetch('http://search/'); await request('http://search/'); await new Promise((ok) => new Pool().request({ path: '/' }, ok)) }
      if (!process.versions.bun) await searchUndici() // Bun has an undici of its own
      async function builtins() { // Bun's own clients: nobody listens on port 1
        await new Bun.SQL('postgres://x@127.0.0.1:1/x')\`SELECT * FROM bunsql\`.catch(() => {})
        await new Bun.RedisClient('redis://127.0.0.1:1', { autoReconnect: false }).hget('a', 'b').catch(() => {})
        await lib.nodeFetch('http://127.0.0.1:1').catch(() => {})
        // and answered, by the least of a Postgres and of a Redis that they accept
        const { createServer } = await import('node:net'), msg = (t, b = '') => { const m = Buffer.from(t + '\\0\\0\\0\\0' + b); m.writeInt32BE(b.length + 4, 1); return m }
        const serve = (answer) => new Promise((ok) => { const s = createServer((c) => c.on('data', (d) => answer(d, c))).listen(0, '127.0.0.1', () => ok('127.0.0.1:' + s.unref().address().port)) })
        const done = msg('C', 'SELECT 0\\0'), ready = msg('Z', 'I'), says = { P: [msg('1')], D: [msg('t', '\\0\\0'), msg('n')], B: [msg('2')], E: [done], Q: [done, ready], S: [ready] }
        process.env.POSTGRES_URL = 'postgres://x@' + await serve((d, c) => {
          if (!d[0]) return c.write(Buffer.concat([msg('R', '\\0\\0\\0\\0'), ready])) // the first message has no type
          for (let i = 0; i < d.length; i += 1 + d.readInt32BE(i + 1)) for (const m of says[String.fromCharCode(d[i])] || []) c.write(m)
        }) + '/x?sslmode=disable'
        await Bun.sql\`SELECT * FROM bundefault\`
        await Bun.sql.unsafe('SELECT * FROM bununsafe')
        await Bun.sql.begin(async function inTx(tx) { await tx\`SELECT * FROM buntx\` })
        await Bun.sql.close()
        const redis = new Bun.RedisClient('redis://' + await serve((d, c) => { for (const [, cmd] of String(d).matchAll(/^\\*\\d+\\r\\n\\$\\d+\\r\\n(\\w+)/gm)) c.write(cmd === 'HELLO' ? '%1\\r\\n+proto\\r\\n:3\\r\\n' : '+OK\\r\\n') }))
        if (await redis.send('TOUCH', ['a']) !== 'OK') throw new Error('Bun.redis lost its answer')
        redis.close()
      }
      if (process.versions.bun) await builtins()
      async function cartRedis4() { const c = createClient(); await c.hGetAll('a'); await c.HGETALL('b'); await c.sendCommand(['SET', 'k', 'v']); await c._executeMulti([]) }
      await cartRedis4()
      class Db extends PrismaClient {}
      const db = new Db()
      async function prismaOrders() { const q = db.order.findMany({}); await q; await q; await db.$queryRawUnsafe('SELECT 1') }
      await prismaOrders()
      async function prismaBatch() { await db.$transaction([db.order.findMany({}), db.order.findMany({})]) }
      await prismaBatch()
      async function prismaTx() { await db.$transaction(async (tx) => { await tx.order.create({}); await tx.order.draft(); return tx }) }
      await prismaTx()
      async function prismaChained() { await db.order.findMany({}).catch(() => {}); await db.order.findMany({}).finally(() => {}) }
      await prismaChained()
      const logged = db.$extends(function everyQuery({ args, query }) { return query(args) }) // its query(args) is a part of the app's call
      async function prismaExtended() { await logged.order.findMany({}) }
      await prismaExtended()
      async function prismaFails() { await db.order.delete({}) }
      const at = await prismaFails().catch((e) => e.stack)
      if (!process.versions.bun && !/at async prismaFails/.test(at)) throw new Error("the stack of Prisma's error lost its caller: " + at)
      if (db.order.findMany({}).then.name !== 'then' || new PrismaClient().constructor !== PrismaClient) throw new Error('Prisma looks changed')
      const dz = drizzle(new pg.Client())
      async function drizzled() { for (let i = 0; i < 3; i++) { await dz.select().from('drizzled'); await dz.insert() } } // from its own stack from the second query of a kind on
      await drizzled()
      await dz.insert().catch(() => { throw new Error('not rejected') })
      await new Promise((ok) => dz.transaction().then(() => ok())) // no function of the app is on the stack of drizzle's own query
      await new Promise((ok) => setTimeout(conn.query.bind(conn), 1, 'SELECT * FROM timer', ok)) // nor here: only the runtime's
      if (await dz.select().from('nowhere').catch((e) => e.message) !== 'no table') throw new Error('.catch() of a lazy query was not called')
      await adapter.run(conn) // Prisma's driver adapter: its query is Prisma's, not counted again
      await adapter.run(pool)
      async function saveOrder() {
        const fd = openSync('disk.txt', 'w'); fsyncSync(fd); await new Promise((ok) => fdatasync(fd, ok)); closeSync(fd)
        const h = await open('disk.txt', 'w'); await h.sync(); await h.datasync(); await h.close()
      }
      await saveOrder()
      async function striped() { for (let i = 0; i < 2; i++) await new RequestSender()._request() } // under Bun from the second call on
      await striped()
      const ours = fetch // as Next.js 15 and 16 have it in the app's bundle
      globalThis[Symbol.for('next-patch')] = true
      globalThis.fetch = function fetch(...a) { return new Promise((ok, no) => setImmediate(() => ours(...a).then(ok, no))) }
      await 1
      async function nextShipping() { await fetch('http://127.0.0.1:1').catch(() => {}) }
      await nextShipping()
      lib.priced(1); lib.priced(2); lib.priced(3); await lib.slowTotal(1); shipQuote(); shipQuote()
      const given = lib.deco(); if (given.cancel?.() !== 'cancelled') throw new Error('count took what the app put on its promise'); await given
      const P = globalThis.Promise; globalThis.Promise = class extends P {}; const mine = lib.slowTotal(1); globalThis.Promise = P; await mine // an app's own Promise
      for (let i = 0; i < 60; i++) await new Promise((ok) => conn.query('SELECT * FROM t' + i, ok)) // more than 50 operations`,
  }
  for (const [f, src] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir2, f)), { recursive: true }); fs.writeFileSync(path.join(dir2, f), src.replace(/^\s+/gm, '')) }
  const runner = `const got = [], http = require('node:http')
    const moves = [[301, '/again/api/profiles/writeraw'], [308, 'http://localhost:']], tokens = [] // the first upload is sent on twice: on the same host, then to another
    const srv = http.createServer((q, s) => { let b = ''; q.on('data', (c) => { b += c }); q.on('end', () => {
      if (tokens.length < 3) tokens.push(q.headers.authorization || 'none')
      const [status, to] = moves.shift() || []
      if (to) s.writeHead(status, { location: to[0] === '/' ? to : to + srv.address().port + q.url }); else got.push(...JSON.parse(b).series)
      s.end('{}') }) })
    srv.listen(0, async () => {
      process.env.PRIOBY_SERVER = '127.0.0.1:' + srv.address().port + '/' // as the collector's PARCA: no scheme; a trailing /
      const https = require('node:https'); https.globalAgent = Object.assign(new https.Agent(), { protocol: 'http:' }) // as https-proxy-agent's, set before the SDK
      require(${JSON.stringify(__filename)})
      http.globalAgent.addRequest = () => { throw new Error('an upload took the agent of the app') }
      await import('./app.mjs?token=zqx')
      setTimeout(() => { if (tokens.join() !== 'Bearer t,Bearer t,none') { console.error('tokens: ' + tokens); process.exitCode = 3 } console.log(JSON.stringify(got)); srv.close() }, 1200)
    })`
  const run = (cwd, args = ['-e', runner]) => { // what the app in this folder sent: "name kind operation" -> { strings, value, calls }, summed over uploads
    const r = require('node:child_process').spawnSync(process.execPath, args, { cwd, encoding: 'utf8', timeout: 120_000,
      env: { ...process.env, PRIOBY_SDK_ENABLED: '1', PRIOBY_FLUSH: '0.3', PRIOBY_TOKEN: 't\n', BUN_JSC_useTailCalls: '0', PRIOBY_COUNT: 'priced,slowTotal,onError,shipQuote,deco,unfinished,nothere,Repo.save' } })
    assert.ok(r.status === 0, `app stopped: ${r.status} ${r.stderr}`)
    const got = {}
    for (const s of JSON.parse(r.stdout)) {
      const l = Object.fromEntries(s.labels.labels.map((x) => [x.name, x.value]))
      const raw = require('node:zlib').gunzipSync(Buffer.from(s.samples[0].rawProfile, 'base64')), f = fields(raw), stacks = stacksOf(raw)
      const g = got[`${l.__name__} ${l.kind || ''} ${l.operation || ''}`.trim()] ||= { strings: new Set(), value: 0, calls: 0, by: {} } // by: calls of each stack
      for (const [n, b] of f) if (n === 6) g.strings.add(Buffer.from(b).toString())
      assert.ok(![...g.strings].some((x) => x.includes('zqx')), `the query of an import: ${JSON.stringify(l)}`)
      for (const [n, b] of f) if (n === 2) assert.ok(fields(b).some(([k, v]) => k === 1 && v.length), `a sample without a stack: ${JSON.stringify(l)}`)
      for (const [n, b] of f) if (n === 2) { const [value, calls] = varints(fields(b).find(([k]) => k === 2)[1]), st = stacks.shift(); g.value += value; g.calls += calls; g.by[st] = (g.by[st] || 0) + calls }
    }
    return { got, log: r.stderr }
  }
  const { got, log } = run(dir2), seven = run(path.join(dir2, 'seven')) // Prisma 7: no client in node_modules, one generated into the app's source
  if (bun) {
    const hot = run(dir2, ['--hot', 'hot.mjs'])
    assert.ok(hot.got['prioby_async db SELECT hot']?.calls === 6 && !hot.log.includes('loaded twice'), `after two edits: ${hot.got['prioby_async db SELECT hot']?.calls} of 6 calls: ${hot.log}`)
    fs.writeFileSync(path.join(dir2, 'whole.mjs'), `import ${JSON.stringify(__filename)}\nsetTimeout(() => { console.log('[]'); process.exit() }, 1500)`)
    require('node:child_process').spawnSync(process.execPath, ['build', '--target=bun', 'whole.mjs', '--outfile=whole.js'], { cwd: dir2 })
    assert.match(run(dir2, ['--hot', 'whole.js']).log, /the SDK is bundled/) // and the app runs on
  }
  fs.rmSync(dir2, { recursive: true })
  assert.match(log, /on, sending to http:\/\/127\.0\.0\.1:\d+; hooks: /)
  assert.match(log, bun ? /PRIOBY_COUNT is not available under Bun/ : /PRIOBY_COUNT: not counted: Repo\.save \([^]*PRIOBY_COUNT: nothing counted for nothere: /)
  // the libraries as the app loaded them, then the runtime's own clients
  assert.deepStrictEqual([...log.matchAll(/hooks: (.*?);|also hooked: (.*)/g)].flatMap((m) => (m[1] || m[2]).split(', ')).sort(), ['pg', 'mysql2', 'ioredis', 'mongodb', 'mongoose', '@grpc/grpc-js', 'redis', 'postgres', 'drizzle-orm', 'prisma', 'knex', 'sequelize', 'kysely', 'stripe', 'fetch', 'http', 'https', 'fs',
    ...(bun ? ['Bun.sql', 'Bun.redis'] : ['undici', 'count priced slowTotal onError shipQuote deco unfinished nothere'])].sort(), log)
  assert.deepStrictEqual(Object.entries(seven.got['prioby_async db Order.findMany']?.by || {}).map(([st, n]) => [st.split(' < ')[0], n]), [['sevenOrders', 1], ['outOrders', 1]], seven.log)
  assert.ok(/hooks: .*\bprisma, /.test(seven.log) && (bun || /drizzle-orm, /.test(seven.log)) && !/pg is loaded|mysql2/.test(seven.log), seven.log)
  const has = (k, fn, calls) => { assert.ok(got[k]?.strings.has(fn) || (bun && fn === '<anonymous>'), `${k}: no ${fn} in ${[...(got[k]?.strings || [])]}`); if (calls) assert.strictEqual(got[k].calls, calls, k) }
  has('prioby_async db SELECT orders', 'cbOrders', 1)
  has('prioby_async db UPDATE orders', '<anonymous>', 1) // made in the app's callback
  has('prioby_async db INSERT items', '<anonymous>', 1)
  has('prioby_async db DELETE carts', '<anonymous>', 1)
  has('prioby_async db SELECT', 'promiseOrders', 1)
  has('prioby_async db SELECT carts', 'pgCarts', 2)
  has('prioby_async db SELECT nofrom', '<anonymous>', 1)
  has('prioby_async db SELECT twice', '<anonymous>', 1)
  const by = (op, fn) => Object.entries(got[`prioby_async db ${op}`]?.by || {}).filter(([st]) => st.split(' < ').includes(fn)).reduce((a, [, n]) => a + n, 0)
  assert.deepStrictEqual([by('SELECT halves', 'halfA'), by('SELECT halves', 'halfB')], [20, 20], 'the split of 20 and 20 calls')
  for (const fn of ['knexed', 'sequelized', 'postgresed']) assert.strictEqual(by(`SELECT ${fn}`, fn), 1, `${fn}: ${JSON.stringify(got[`prioby_async db SELECT ${fn}`]?.by)}`)
  assert.ok(got['prioby_async db SELECT kyselyed'].calls === 2 && by('SELECT kyselyed', 'kyselyed') >= 1, `kysely: ${JSON.stringify(got['prioby_async db SELECT kyselyed'].by)}`) // under Bun from the second call on
  if (bun) for (const op of ['db SELECT bunsql', 'db SELECT bundefault', 'db SELECT bununsafe', 'db HGET', 'db TOUCH', 'http']) has(`prioby_async ${op}`, 'builtins', op === 'http' ? 4 : 1)
  if (bun) has('prioby_async db SELECT buntx', 'inTx', 1)
  for (const fn of ['burstA', 'burstB']) has('prioby_async db SELECT burst', fn, 2000) // every call counted, though not every stack taken
  assert.ok(got.prioby_memory?.strings.has('inuse_space'), 'no prioby_memory')
  has('prioby_async db GET', 'cartRedis', 2)
  has('prioby_async db INCR', 'autoRedis', 1)
  has('prioby_async grpc', 'grpcHello', 1)
  for (const op of ['find', 'insertOne', 'aggregate', 'insertMany', 'findAndModify']) has(`prioby_async db orders.${op}`, 'mongoOrders', 1)
  assert.ok(!got['prioby_async db orders.insert'], 'an insertMany counted twice')
  for (const op of ['find', 'insertOne', 'insertMany']) has(`prioby_async db moose.${op}`, 'moosed', 1)
  for (const fn of ['nextShipping', 'striped']) has('prioby_async http', fn, bun ? 4 : 6)
  if (!bun) has('prioby_async http', 'searchUndici') // 3: the module's request() goes through a Pool's: counted once
  has('prioby_async db HGETALL', 'cartRedis4', 2)
  has('prioby_async db SET', 'cartRedis4', 1)
  has('prioby_async db', 'cartRedis4', 2) // its multi; the other is Prisma's raw query
  has('prioby_async db Order.findMany', 'prismaOrders', 6) // awaited twice: run and timed once; the two of $transaction([...]), .catch(), .finally(), and the extended client's
  for (const fn of ['prismaBatch', 'prismaChained', 'prismaExtended']) has('prioby_async db Order.findMany', fn)
  has('prioby_async db Order.create', 'prismaTx', 2) // and the one a method of the app's makes
  has('prioby_async db Order.delete', 'prismaFails', 1)
  has('prioby_async db SELECT drizzled', 'drizzled', 3)
  has('prioby_async db INSERT drizzled', 'drizzled', 5)
  has('prioby_async db INSERT drizzled', 'transaction')
  has('prioby_async db SELECT timer', bun ? '[not unwound]' : 'listOnTimeout', 1)
  has('prioby_async db', 'prismaOrders') // raw: no operation
  assert.ok(![...got['prioby_async db Order.findMany'].strings].some((x) => x.includes('runtime')), 'Prisma runtime frames kept')
  assert.ok(!got['prioby_async db SELECT adapter'], 'a Prisma adapter query counted again')
  has('prioby_async fs', 'saveOrder', 4)
  const opLabels = Object.keys(got).filter((k) => k.startsWith('prioby_async db '))
  assert.ok(opLabels.length === OPS_MAX + 1 && got['prioby_async db other'], `operations: ${opLabels.length}`)
  if (!bun) for (const fn of ['priced', 'slowTotal', 'shipQuote']) has('prioby_calls', fn)
  // >= 19 ms: setTimeout(20) counts from libuv's cached loop time, so by the clock it can end up to 1 ms early (CI: 19.3 ms)
  assert.ok(bun || (got.prioby_calls.calls === 9 && got.prioby_calls.value >= 57e6), `prioby_calls: ${got.prioby_calls?.calls} calls, ${got.prioby_calls?.value} ns`)
  const { spawnSync, execFile } = require('node:child_process'), env = { ...process.env, PRIOBY_SDK_ENABLED: '1', PRIOBY_MEMORY: '0', BUN_JSC_useTailCalls: '0' }
  // The first upload, after 2 s, in programs that run while the next ones do. crashed: an app that fails after 3 s has sent what it did.
  // Parca starts after the app, by itself (late), behind a proxy (proxied) or behind Docker's own, which closes the connection (closed): the next
  // upload has it all, and the log says so. mute, soon: a server that never answers holds a program that has ended for 2 s, under Bun too
  const nobody = require('node:net').createServer().listen(0), first = (act) => `if (!n++) { ${act} } else { console.log(b); s.end('{}') }`
  const firsts = [[0, 3000, '', first("console.log(b); s.end('{}')")], [2500, 4000, '3', first("console.log(b); s.end('{}')")], [0, 4000, '3', first('s.writeHead(502).end()')], [0, 4000, '3', first('q.socket.destroy()')],
    [0, 0, ''], [0, 0, '1']].map(([listen, exit, flush, act]) => new Promise((ok) => {
    const port = exit ? 20000 + Math.floor(Math.random() * 20000) : nobody.address().port
    execFile(process.execPath, ['-e', `process.on('exit', () => console.error('ended after ' + Math.round(performance.now()))); require(${JSON.stringify(__filename)})
      let n = 0; const srv = require('node:http').createServer((q, s) => { let b = ''; q.on('data', (c) => { b += c }).on('end', () => { if (q.url.includes('writeraw')) { ${act} } else s.end() }) })
      async function migrate() { await fetch('http://127.0.0.1:1').catch(() => {}) }
      function boot() { for (const t = Date.now(); Date.now() - t < 500;); }
      migrate(); if (${exit}) { setTimeout(() => srv.listen(${port}, '127.0.0.1'), ${listen}); setTimeout(() => process.exit(1), ${exit}) } else setTimeout(() => {}, 2300); boot()`],
    { env: { ...env, PRIOBY_SERVER: `127.0.0.1:${port}`, PRIOBY_FLUSH: flush, PRIOBY_MEMORY: '' } }, (e, out, log) => ok({ status: e?.code ?? 0, sent: out.trim().split('\n'), log, ms: +log.match(/ended after (\d+)/)?.[1] }))
  }))
  // SIGTERM ends the program at once after a listener that came and went (execa's), also when it is busy; an app that shuts down by itself keeps
  // its time
  const term = (code, kill = "setTimeout(() => process.kill(process.pid, 'SIGTERM'), 50)") => spawnSync(process.execPath, ['-e', `require(${JSON.stringify(__filename)}); ${code}; ${kill}; setTimeout(() => {}, 4000)`], { encoding: 'utf8', env: { ...env, PRIOBY_SERVER: 'me:p@w@127.0.0.1:1' } })
  const went = "const f = () => {}; process.on('SIGTERM', f); setTimeout(() => process.off('SIGTERM', f), 20)", gone = term(went), t0 = Date.now()
  const busy = term(went, "setTimeout(() => { require('node:child_process').spawn('sh', ['-c', 'sleep 0.2; kill -TERM ' + process.pid]); for (const t = Date.now(); Date.now() - t < 4000;); }, 1200)")
  assert.ok(gone.signal === 'SIGTERM' && busy.signal === 'SIGTERM' && Date.now() - t0 < 4000, `SIGTERM without a listener left: ${gone.signal}, busy: ${busy.signal} after ${Date.now() - t0} ms`)
  for (const on of ['once', 'prependOnceListener']) assert.strictEqual(term(`process.${on}('SIGTERM', () => setTimeout(() => process.exit(7), 200))`).status, 7, `SIGTERM with the app's ${on}()`)
  assert.match(busy.stderr, /sending to http:\/\/127\.0\.0\.1:1;/) // the log has no password
  // user:password@ of the address is a header; an upload does not go to a login page, which would take it and say 200
  const asks = (answer) => spawnSync(process.execPath, ['-e', `const srv = require('node:http').createServer((q, s) => { q.resume(); console.log(q.url, q.headers.authorization); s.setHeader('connection', 'close'); ${answer} }).listen(0, () => {
    srv.unref(); process.env.PRIOBY_SERVER = 'me:p@w%21@127.0.0.1:' + srv.address().port; require(${JSON.stringify(__filename)}); fetch('http://127.0.0.1:1').catch(() => {}) })`], { encoding: 'utf8', env })
  const page = asks("s.writeHead(302, { location: '/login' }); s.end()")
  assert.strictEqual(page.stdout, `/api/profiles/writeraw Basic ${Buffer.from('me:p@w!').toString('base64')}\n`)
  assert.match(page.stderr, /writeraw: http:\/\/127\.0\.0\.1:\d+ answers 302 moved to http:\/\/127\.0\.0\.1:\d+\/login: set PRIOBY_SERVER/)
  assert.match(asks("s.end('<!doctype html>')").stderr, /writeraw: http:\/\/127\.0\.0\.1:\d+ answers 200, but it is not Parca: set PRIOBY_SERVER/)
  // loaded, and off: one line, but not when it is off on purpose
  const off = (on) => spawnSync(process.execPath, [bun ? '--preload' : '--require', __filename, '-e', '1'], { encoding: 'utf8', env: { ...process.env, PRIOBY_SDK_ENABLED: on, BUN_JSC_useSamplingProfiler: '0' } }).stderr
  assert.deepStrictEqual([undefined, 'true', '0', ''].map(off), ['on\n', 'on (it is true)\n'].map((x) => `prioby: the SDK is loaded but off: PRIOBY_SDK_ENABLED=1 turns it ${x}`).concat('', ''))
  // a second copy from another path: the first one runs, alone
  const load = bun ? '--preload' : '--require', copy = path.join(fs.realpathSync(os.tmpdir()), `prioby-copy-${process.pid}.cjs`)
  fs.copyFileSync(__filename, copy)
  const two = spawnSync(process.execPath, [load, __filename, load, copy, '-e', 'setTimeout(() => {}, 1200)'], { encoding: 'utf8', env: { ...env, PRIOBY_SERVER: '127.0.0.1:1' } }).stderr
  fs.rmSync(copy)
  assert.ok(two.split('prioby: sdk ').length === 2 && two.includes(`prioby: loaded twice, from ${__filename} and ${copy}: `), two)
  if (process.platform === 'linux') { // a connection to a database's port (PgBouncer's), and no library hooked
    const { stderr } = spawnSync(process.execPath, ['-e', `require(${JSON.stringify(__filename)}); const net = require('node:net'), go = () => { net.connect(6432); setTimeout(() => process.exit(), 1500) }; net.createServer(() => {}).on('error', go).listen(6432, go)`], { encoding: 'utf8', env: { ...env, PRIOBY_FLUSH: '0.3', PRIOBY_SERVER: '127.0.0.1:1' } })
    assert.match(stderr, /prioby: the app is connected to port 6432, but no client library for it is hooked: /)
    if (!bun) assert.match(seven.log, /prioby: the app is connected to port 6379, but no client library/) // not 5432: Prisma is hooked. Bun has a client of its own
  }
  if (!bun) { // a name of PRIOBY_COUNT that no file declares is said, but not by the primary process of a cluster
    const said = (code) => spawnSync(process.execPath, ['--require', __filename, '-e', code], { encoding: 'utf8', env: { ...env, PRIOBY_COUNT: 'nothere' } }).stderr.includes('nothing counted for nothere: ')
    assert.deepStrictEqual([said('1'), said("require('cluster').setupPrimary({ exec: 'server.js' })")], [true, false])
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prioby-check-')), app = path.join(dir, 'app.mjs') // each function of an ES module is counted once
    fs.writeFileSync(path.join(dir, 'first.mjs'), `const s = Symbol.for('prioby.count'), f = globalThis[s]; let n = 0; globalThis[s] = (...a) => { n++; return f(...a) }; process.on('exit', () => console.log(n))`)
    fs.writeFileSync(app, "import './first.mjs'\nfunction once() {}\nonce()")
    assert.strictEqual(spawnSync(process.execPath, ['--require', __filename, app], { encoding: 'utf8', env: { ...env, PRIOBY_COUNT: 'once' } }).stdout, '1\n', 'an ES module with --require')
    fs.rmSync(dir, { recursive: true })
  }
  const typo = spawnSync(process.execPath, ['-e', `require(${JSON.stringify(__filename)}); fetch('http://127.0.0.1:1').catch(() => {})`], { encoding: 'utf8', env: { ...env, PRIOBY_SERVER: 'me:pa/ss@127.0.0.1:1' } })
  assert.ok(typo.status === 0 && typo.stderr.includes('writeraw: ') && !/pa\/|ss@/.test(typo.stderr), typo.stderr) // no address: no password in the log either
  if (!bun) { // an upload in flight holds a finished program for 2 s, not for its own 10: to a server that does not answer (nobody accepts here), and
    // to an address that does not (192.0.2.1 is nobody's; a network that says so ends it at once)
    const srv = require('node:net').createServer().listen(0)
    for (const to of [`127.0.0.1:${srv.address().port}`, '192.0.2.1:7070']) {
      const t = Date.now()
      const r = spawnSync(process.execPath, ['-e', `require(${JSON.stringify(__filename)}); const i = setInterval(() => fetch('http://127.0.0.1:1').catch(() => {}), 50); setTimeout(() => clearInterval(i), 800)`], { encoding: 'utf8', env: { ...env, PRIOBY_FLUSH: '0.3', PRIOBY_SERVER: to } })
      assert.ok(r.status === 0 && Date.now() - t < 6000 && r.stderr.includes('prioby: writeraw: '), `${to}, no answer: held the program ${Date.now() - t} ms: ${r.status} ${r.stderr}`)
    }
    srv.close()
    // a Worker: its last call goes with the main thread's batch, only the main thread sends its heap; the app's own beforeExit listeners run once,
    // after the upload. And an app that freezes Error keeps running
    const last = spawnSync(process.execPath, ['-e', `const got = [], srv = require('node:http').createServer((q, s) => { let b = ''; q.on('data', (c) => { b += c }); q.on('end', () => { got.push(...JSON.parse(b).series); s.setHeader('connection', 'close'); s.end('{}') }) }).listen(0, () => {
      srv.unref(); process.env.PRIOBY_SERVER = 'http://127.0.0.1:' + srv.address().port; const load = ${JSON.stringify(`require(${JSON.stringify(__filename)});`)}; eval(load)
      new (require('node:worker_threads').Worker)(load + 'async function workerCall() { await fetch("http://127.0.0.1:1").catch(() => {}) }; setTimeout(workerCall, 900)', { eval: true })
      process.on('beforeExit', () => console.log(JSON.stringify(got))); fetch('http://127.0.0.1:1').catch(() => {}); Object.freeze(Error) })`], { encoding: 'utf8', env: { ...env, PRIOBY_FLUSH: '0.4', PRIOBY_MEMORY: '' } })
    assert.ok(last.status === 0 && last.stdout.trim().split('\n').length === 1, `beforeExit: ${last.status} ${last.stdout.slice(0, 500)} ${last.stderr}`)
    const sent = JSON.parse(last.stdout).map((s) => ({ name: s.labels.labels.find((l) => l.name === '__name__').value, stacks: stacksOf(require('node:zlib').gunzipSync(Buffer.from(s.samples[0].rawProfile, 'base64'))) }))
    assert.strictEqual(sent.filter((s) => s.stacks.some((st) => st.includes('workerCall'))).length, 1, last.stderr)
    assert.strictEqual(sent.filter((s) => s.name === 'prioby_memory').length, 1, 'heap profiles of a program with a Worker')
  }
  Promise.all(firsts).then(([crashed, late, proxied, closed, mute, soon]) => {
    nobody.close()
    for (const [name, r] of Object.entries({ crashed, late, proxied, closed })) {
      const has = (fn) => r.sent.filter((b) => b && JSON.parse(b).series.some((s) => require('node:zlib').gunzipSync(Buffer.from(s.samples[0].rawProfile, 'base64')).includes(fn))).length
      assert.ok(r.status === 1 && has('migrate') === 1 && (!bun || has('boot') === 1) && (bun || name !== 'crashed' || !r.sent[0].includes('prioby_memory')) && r.log.includes('; trying again') === (name !== 'crashed'), `the first upload, ${name}: ${r.status} ${r.sent.join('\n').slice(0, 400)} ${r.log}`)
    }
    for (const r of [mute, soon]) assert.ok(r.status === 0 && r.ms < 7000, `a server that does not answer held a finished program: ended after ${r.ms} ms: ${r.log}`)
    console.log('self-check ok')
  })
}
