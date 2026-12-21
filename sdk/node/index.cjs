'use strict'
// Prioby SDK for Node (docs/sdk/spec.md).
// Load with `node --require prioby app.js`, or `bun --preload prioby app.ts` (memory: heap total only under Bun). Does nothing unless PRIOBY_SDK_ENABLED=1.
// Reports prioby_async: for each async DB (pg, mysql2, ioredis, node-redis 4 and 5, mongodb, Prisma; under Bun also Bun.sql,
// postgres.js, Bun.redis), HTTP (fetch, undici.request, http/https.request), unary gRPC (@grpc/grpc-js) or file sync
// (fs fsync/fdatasync) call, the stack of the function that STARTED it and the time until it completed, sent to Parca's
// WriteRaw like the collector does. DB calls also carry a bounded `operation` label ("SELECT orders", "GET", "orders.find").
// Also reports prioby_memory (PRIOBY_MEMORY=0: off): live heap bytes by allocation stack, from V8's sampling heap profiler (in-process inspector),
// and, with PRIOBY_COUNT, prioby_calls: calls and time of the app functions named there.
// Under Bun, also prioby_cpu: JS CPU by stack from JSC's sampling profiler (bun:jsc) at 19 Hz, as eBPF cannot name JSC frames.
// Never stops the app: every failure of the SDK is caught and logged (at most once a minute).
// shortcut: no gRPC streams, Prisma interactive or batch transactions; PRIOBY_COUNT reaches top-level function declarations only.
const VERSION = '1.2.0'
const OPS_MAX = 50 // operation labels per process (cardinality)
const JSC_US = 52632 // Bun: JSC sampler interval, 19 Hz like Parca's agent
const STACKS_S = 10 // stacks taken a second per kind and operation (pick()); every call is still timed and counted
const STACKS_MAX = 2000 // different stacks kept per upload window; the calls of more are shared out like those not picked
const NONE = [{ fn: '[not unwound]', file: '', line: 0 }] // a series with no stack taken in a window, as the collector names it
const MEM_EVERY_MS = 60000 // heap profile at most once a minute
const MEM_PAUSE_MS = 250 // memory turns itself off before a heap profile would pause the app longer (unless PRIOBY_MEMORY=1)
const MEM_CELLS = 2000 // memory stacks sent; the smaller ones are summed under one frame
// any value but 0 or false turns it on (Bun 1.3.14); without it FTL-inlined functions are credited to their caller
const jscSampling = !!process.versions.bun && !/^(0|false)?$/i.test(process.env.BUN_JSC_useSamplingProfiler || '')
let warned = 0 // before start(): its hooks may warn
// the variable starts JSC's sampler at 1 ms and its traces pile up unread: profile() stops it
const stopJsc = () => { try { require('bun:jsc').profile(() => {}, JSC_US) } catch (e) { console.error(`prioby: JSC sampler not stopped: ${e?.message}`) } }
if (process.env.PRIOBY_SDK_ENABLED === '1') {
  try { start() } catch (e) { console.error(`prioby: not started: ${e?.message}`); if (process.versions.bun) stopJsc() }
} else if (jscSampling) stopJsc()
// Bun: Workers load the SDK too (the preload does not reach them), so the sampler the variable starts in each one is
// drained, or stopped when the SDK is off, and a Worker's CPU and waits are named
// (not when this file is gone: `bun build` writes the source path into a bundle, and a Worker given it fails to start)
if (process.versions.bun && (process.env.PRIOBY_SDK_ENABLED === '1' || jscSampling) && require('node:fs').existsSync(__filename)) {
  const pre = (W) => typeof W !== 'function' ? W : new Proxy(W, {
    construct: (t, [url, o, ...r], nt) => {
      try { return Reflect.construct(t, [url, { ...o, preload: [__filename, ...[].concat(o?.preload || [])] }, ...r], nt) } catch (e) { return Reflect.construct(t, [url, o, ...r], nt) }
    }
  })
  try { globalThis.Worker = pre(globalThis.Worker); const wt = require('node:worker_threads'); wt.Worker = pre(wt.Worker) } catch (e) { console.error(`prioby: Worker: ${e?.message}`) }
}

function start() {
  const gzip = require('node:util').promisify(require('node:zlib').gzip) // on the thread pool, not the app's thread
  const server = serverUrl(process.env.PRIOBY_SERVER || 'http://parca:7070')
  const flushS = Number(String(process.env.PRIOBY_FLUSH || 10).trim().replace(/s$/, '')) // 10 or 10s, like the other SDKs // NaN, 0, below 0 or above 24.8 days: setInterval fires every 1 ms
  const flushMs = flushS > 0 && flushS <= 86400 ? 1000 * flushS : (console.error(`prioby: PRIOBY_FLUSH=${process.env.PRIOBY_FLUSH} is not seconds between 0 and 86400: using 10`), 10000)
  const headers = { 'content-type': 'application/json' }
  if (process.env.PRIOBY_TOKEN) headers.authorization = `Bearer ${process.env.PRIOBY_TOKEN}`
  // 1 while the synchronous part of a recorded call runs (runApp): the calls it makes are not recorded again. Not an
  // AsyncLocalStorage: on Node 20 and 22 that turns on promise hooks, which slow every await of the app 2-3x. A pool's own
  // query on its connection, made later from its callback, is caught by carry().
  let depth = 0
  const origFetch = globalThis.fetch
  let agg = new Map() // sampled calls: series key \0 stack key -> { sk, frames, ns, n }
  let tot = new Map() // every call: series key -> { kind, op, none, ns, n }, exact
  const rate = new Map() // series key -> { s: second, n: calls in s, k: stacks taken in s, p: chance to take one }
  const ops = new Set() // operation labels used so far: the first OPS_MAX get their own, later ones are "other" (cardinality)
  let since = Date.now()
  let uploading = false // one upload at a time: an upload in flight keeps Node running, so they must not chain
  let prisma = false // Prisma is timed by its own hook: the driver calls of its adapters (pg, mysql2) are not counted again

  function capture() { // deeper stack only here, so the app's own error stacks keep their limit
    const prep = Error.prepareStackTrace, limit = Error.stackTraceLimit
    try {
      Error.prepareStackTrace = (_, cs) => cs
      Error.stackTraceLimit = 64
      const o = {}
      Error.captureStackTrace(o, capture)
      return trim(o.stack.filter((c) => c.getFileName() !== __filename) // leaf first, like pprof
        .map((c) => ({ fn: c.getFunctionName() || c.getMethodName() || '<anonymous>', file: c.getFileName() || '', line: c.getLineNumber() || 0 })))
    } catch (e) { warn(`stack: ${e?.message}`); return null } finally { Error.prepareStackTrace = prep; Error.stackTraceLimit = limit }
  }

  // Whether to take this call's stack. Every call is timed and counted; stacks are taken to a budget, like the
  // collector's: STACKS_S a second per series key (kind and operation, or counted function), each call by a coin
  // weighted from the last second's rate, at most 2 * STACKS_S a second.
  function pick(sk) {
    try {
      const s = Math.floor(Date.now() / 1000)
      let r = rate.get(sk)
      if (!r) rate.set(sk, r = { s, n: 0, k: 0, p: 1 })
      if (r.s !== s) { r.p = r.s === s - 1 ? Math.min(1, STACKS_S / r.n) : 1; r.s = s; r.n = r.k = 0 }
      r.n++
      if (r.k >= 2 * STACKS_S || (r.p < 1 && Math.random() >= r.p)) return false
      r.k++
      return true
    } catch (e) { warn(`sample: ${e?.message}`); return false }
  }

  // frames null: a call without its stack (not picked, or the capture failed); its time is shared out at the flush
  function add(kind, frames, t0, op = '', sk = kind + '\0' + op, none = NONE) {
    try {
      const ns = Number(process.hrtime.bigint() - t0)
      const t = tot.get(sk) || tot.set(sk, { kind, op, none, ns: 0, n: 0 }).get(sk)
      t.ns += ns
      t.n++
      if (!frames) return
      const key = sk + '\0' + frames.map((f) => `${f.fn}|${f.file}|${f.line}`).join('\n')
      let e = agg.get(key)
      if (!e) { if (agg.size >= STACKS_MAX) return; agg.set(key, e = { sk, frames, ns: 0, n: 0 }) } // past the cap: shared out like the others
      e.ns += ns
      e.n++
    } catch (e) { warn(`record: ${e?.message}`) }
  }

  // runs the app's (or a library's) code with depth d. Its name marks, in a Bun CPU sample, the app's code the SDK runs.
  function runApp(d, fn, self, args) {
    const o = depth
    depth = d
    try { return fn.apply(self, args) } finally { depth = o }
  }

  // a pool's connect/getConnection: when a recorded call (pg Pool.query, mysql2 Pool.query) asks for a connection, the
  // query the pool then makes on it, from this callback, is part of the recorded call
  function carry(fn) {
    return function (...a) {
      const cb = a.length - 1
      if (depth && typeof a[cb] === 'function') { const orig = a[cb]; a[cb] = function (...b) { return runApp(1, orig, this, b) } }
      return fn.apply(this, a)
    }
  }

  function operation(opOf, args) {
    try {
      const op = opOf(args)
      return !op ? '' : ops.has(op) || (ops.size < OPS_MAX && ops.add(op)) ? op : 'other'
    } catch (e) { warn(`operation: ${e?.message}`); return '' }
  }

  function wrap(kind, fn, opOf) {
    return function prioby(...args) {
      if (depth) return fn.apply(this, args)
      // with Prisma, its driver adapters' queries are told apart by their stack: taken for every database call
      const all = prisma && kind === 'db'
      let frames = all ? capture() : null
      if (frames?.some((f) => /[\\/]@prisma[\\/]adapter-/.test(f.file))) return fn.apply(this, args)
      const op = opOf ? operation(opOf, args) : ''
      if (!all && pick(kind + '\0' + op)) frames = capture()
      const t0 = process.hrtime.bigint()
      const done = () => add(kind, frames, t0, op)
      const cb = typeof args.at(-1) === 'function' ? args.length - 1 : -1
      // the app's callback runs outside the recorded call, so the calls it makes are recorded too
      if (cb >= 0) { const orig = args[cb]; args[cb] = function (...a) { done(); return runApp(0, orig, this, a) } }
      let r
      try { r = runApp(1, fn, this, args) } catch (e) { done(); throw e }
      // an emitter (mysql2 or pg query without a callback) ends with 'end'; mysql2's has a then() that throws
      if (cb < 0 && r) {
        if (typeof r.once === 'function') r.once('end', done)
        // a new promise, not a handler on the app's: a rejection the app does not handle stays unhandled
        else if (r instanceof Promise) return r.then((v) => { done(); return v }, (e) => { done(); throw e })
        else if (typeof r.then === 'function') r.then(done, done)
      }
      return r
    }
  }

  function wrapSync(kind, fn) { // a call that blocks the thread until it returns (fs.fsyncSync)
    return function prioby(...args) {
      if (depth) return fn.apply(this, args)
      const frames = pick(kind + '\0') ? capture() : null
      const t0 = process.hrtime.bigint()
      try { return fn.apply(this, args) } finally { add(kind, frames, t0) }
    }
  }

  // a lazy query (Prisma, Bun.sql, postgres.js): made by the app's call, run when awaited. `await` calls then() from a
  // microtask, where the stack no longer holds the app, so the stack is taken when the query is made (frames), and the
  // time runs from its first then() to settling. Only the handlers the app passed: a rejection it does not handle stays
  // unhandled (and untimed).
  function timedThen(then, frames, op) {
    return function (ok, no) {
      const t0 = process.hrtime.bigint()
      const done = () => add('db', frames, t0, op)
      return then.call(this, typeof ok === 'function' ? (v) => { done(); return ok(v) } : ok, typeof no === 'function' ? (e) => { done(); return no(e) } : no)
    }
  }

  // http/https.request and .get (axios, got, node-fetch, ...): time until the request closes, i.e. the response has
  // ended. Only 'close' is listened to: an 'error' or 'response' listener would change what the app sees.
  function wrapRequest(fn) {
    return function prioby(...args) {
      if (depth) return fn.apply(this, args)
      const frames = pick('http\0') ? capture() : null
      const t0 = process.hrtime.bigint()
      const req = runApp(1, fn, this, args)
      try { req.once('close', () => add('http', frames, t0)) } catch (e) { warn(`http: ${e?.message}`) }
      return req
    }
  }

  // Bun installs a package it cannot find from npm when no node_modules folder is in the cwd or above (seconds at startup,
  // and the package then loads into the app): the app's packages are looked up only where one exists
  const path = require('node:path')
  const modules = !process.versions.bun || (() => { for (let d = process.cwd(); ; d = path.dirname(d)) { if (require('node:fs').existsSync(path.join(d, 'node_modules'))) return true; if (d === path.dirname(d)) return false } })()
  const resolve = (id) => { if (!modules) throw new Error('no node_modules'); return require.resolve(id, { paths: [process.cwd()] }) }

  const hooks = []
  try {
    const pg = require(resolve('pg')) // the app's own copy, shared with its ESM import
    for (const C of [pg.Pool, pg.Client]) if (C?.prototype?.query) C.prototype.query = wrap('db', C.prototype.query, sqlOf)
    if (pg.Pool?.prototype?.connect) pg.Pool.prototype.connect = carry(pg.Pool.prototype.connect) // Pool.query's own Client.query
    hooks.push('pg')
  } catch { /* app does not use pg */ }
  try {
    // callback API; mysql2/promise calls these with a callback too. A pool's own call on its connection, made from its
    // getConnection callback, is part of the pool's recorded call and is not counted again.
    const my = require(resolve('mysql2'))
    for (const C of [my.Connection, my.Pool]) for (const m of ['query', 'execute']) if (C?.prototype?.[m]) C.prototype[m] = wrap('db', C.prototype[m], sqlOf)
    if (my.Pool?.prototype?.getConnection) my.Pool.prototype.getConnection = carry(my.Pool.prototype.getConnection)
    hooks.push('mysql2')
  } catch { /* app does not use mysql2 */ }
  try {
    const R = require(resolve('ioredis'))
    const sent = new WeakSet() // a command sent again (offline queue at connect, cluster redirect) is timed once, from its first send
    for (const C of [R, R.Cluster]) {
      const send = C?.prototype?.sendCommand
      if (!send) continue
      const timed = wrap('db', send, (a) => String(a[0]?.name || '').toUpperCase())
      C.prototype.sendCommand = function (command, ...rest) {
        if (!command || typeof command !== 'object' || sent.has(command)) return send.call(this, command, ...rest)
        sent.add(command)
        const p = timed.call(this, command, ...rest)
        if (typeof command.callback === 'function') p?.catch?.(() => {}) // the error goes to the app's callback, which ioredis handles
        return p
      }
    }
    hooks.push('ioredis')
  } catch { /* app does not use ioredis */ }
  try {
    // every Collection, Db and cursor call goes through executeOperation, read from the module object at each call
    const eo = require(path.join(resolve('mongodb'), '../operations/execute_operation.js'))
    eo.executeOperation = wrap('db', eo.executeOperation, ([, o]) => {
      const n = o.commandName || o.constructor.name.replace(/Operation$/, '').replace(/^./, (c) => c.toLowerCase())
      const c = o.ns?.collection
      return c && c !== '$cmd' ? `${c}.${n}` : n
    })
    hooks.push('mongodb')
  } catch { /* app does not use mongodb */ }
  try {
    // Generated clients call a copy of Client.prototype.makeUnaryRequest taken when grpc-js loaded, so the unary
    // methods of each client class are wrapped where the classes are made (make-client: plain, writable exports).
    const mc = require(resolve('@grpc/grpc-js/build/src/make-client'))
    const timed = (Ctor) => {
      for (const [name, d] of Object.entries(Ctor?.service || {})) {
        if (d.requestStream || d.responseStream) continue
        for (const n of new Set([name, d.originalName])) { // the reply comes to the callback, the last argument
          if (n && typeof Ctor.prototype[n] === 'function') Ctor.prototype[n] = wrap('grpc', Ctor.prototype[n])
        }
      }
      return Ctor
    }
    const walk = (o) => { for (const v of Object.values(o || {})) typeof v === 'function' ? timed(v) : v && typeof v === 'object' && !v.format && walk(v); return o }
    const make = mc.makeClientConstructor, load = mc.loadPackageDefinition
    mc.makeClientConstructor = function (...a) { return timed(make.apply(this, a)) }
    mc.loadPackageDefinition = function (...a) { return walk(load.apply(this, a)) }
    hooks.push('@grpc/grpc-js')
  } catch { /* app does not use grpc-js */ }
  try { // undici's own API (Elasticsearch 8 and others): request() of every Client, Pool and Agent, and the module's request()
    const un = require(resolve('undici')), D = un.Dispatcher.prototype
    if (typeof D.request !== 'function' || typeof un.request !== 'function') throw new Error('not undici')
    D.request = wrap('http', D.request)
    un.request = wrap('http', un.request)
    hooks.push('undici')
  } catch { /* app does not use undici */ }
  if (process.versions.bun) {
    // lazy queries (timedThen): the stack is taken when the query is made
    const born = new WeakMap() // query -> frames
    const lazyThen = (q, label) => {
      const P = Object.getPrototypeOf(q), key = 'strings' in q ? 'strings' : Object.getOwnPropertySymbols(q).find((y) => y.description === 'strings')
      // postgres.js: the constructor assigns its strings (`this.strings = strings`), and a setter on the prototype sees it
      if (typeof key === 'string') Object.defineProperty(P, key, { configurable: true, set(v) {
        Object.defineProperty(this, key, { value: v, writable: true, enumerable: true, configurable: true })
        if (!depth) born.set(this, pick('db\0lazy') ? capture() : null)
      } })
      const then = P.then
      P.then = function (ok, no) {
        if (!born.has(this)) return then.call(this, ok, no)
        const frames = born.get(this) // null: timed, no stack
        born.delete(this) // timed once, from its first then()
        const strs = this[key]
        return timedThen(then, frames, operation(sqlOf, [Array.isArray(strs) ? strs.join('?') : strs])).call(this, ok, no)
      }
      hooks.push(label)
    }
    try { // Bun.sql: its Query keeps its strings in class fields (no setter runs), so the sql functions are wrapped instead;
      // `import { sql, SQL } from "bun"` reads Bun.sql and Bun.SQL as they are when the app's import runs
      const tag = (fn) => new Proxy(fn, {
        apply(t, self, a) { const q = Reflect.apply(t, self, a); if (typeof q?.then === 'function' && !depth) born.set(q, pick('db\0lazy') ? capture() : null); return q },
        get(t, k) {
          const v = Reflect.get(t, k)
          if (typeof v !== 'function') return v
          if (k === 'unsafe' || k === 'file') return tag(v.bind(t))
          if (k === 'begin' || k === 'transaction' || k === 'savepoint') return (...a) => v.apply(t, a.map((x) => typeof x === 'function' ? (tx, ...r) => x(tag(tx), ...r) : x))
          if (k === 'reserve') return (...a) => v.apply(t, a).then(tag)
          return v
        },
      })
      const S = Bun.SQL, q = new S('postgres://x@127.0.0.1:1/x')`select 1` // never awaited: never connects
      Bun.SQL = new Proxy(S, { construct: (t, a, nt) => tag(Reflect.construct(t, a, nt)), apply: (t, self, a) => tag(Reflect.apply(t, self, a)) })
      Bun.sql = tag(Bun.sql)
      lazyThen(q, 'Bun.sql')
    } catch (e) { warn(`Bun.sql: ${e?.message}`) }
    try {
      const pj = require(resolve('postgres'))
      lazyThen((pj.default || pj)('postgres://x@127.0.0.1:1/x')`select 1`, 'postgres')
    } catch { /* app does not use postgres.js */ }
    try { // Bun.redis / RedisClient: every command is its own native method
      const P = Bun.RedisClient.prototype, skip = new Set(['constructor', 'connect', 'close', 'duplicate', 'subscribe', 'unsubscribe', 'psubscribe', 'punsubscribe'])
      for (const k of Object.getOwnPropertyNames(P)) { const d = Object.getOwnPropertyDescriptor(P, k); if (!skip.has(k) && typeof d.value === 'function') P[k] = wrap('db', d.value, k === 'send' ? (a) => String(a[0]).toUpperCase() : () => k.toUpperCase()) }
      hooks.push('Bun.redis')
    } catch (e) { warn(`Bun.redis: ${e?.message}`) }
  }
  try { // node-redis 5: every command goes through sendCommand(args). 4: each command method (GET and get) calls a private
    // send through commandsExecutor, taken when the class was made, so the methods themselves are wrapped
    const main = require.resolve('@redis/client', { paths: [path.dirname(resolve('redis'))] }), dir = path.dirname(main)
    let P = require(main).createClient({}); while (P && !Object.hasOwn(P, 'sendCommand')) P = Object.getPrototypeOf(P)
    if (P.commandsExecutor) {
      for (const k of Object.keys(require(path.join(dir, 'lib/client/commands.js')).default)) if (typeof P[k] === 'function') P[k] = wrap('db', P[k], () => k.toUpperCase())
      P.multiExecutor = wrap('db', P.multiExecutor) // multi().exec() and pipelines
    }
    P.sendCommand = wrap('db', P.sendCommand, (a) => String(a[0]?.[0] ?? '').toUpperCase())
    hooks.push('redis')
  } catch { /* app does not use node-redis */ }
  try { // Prisma (prisma-client-js): every model call and $queryRaw makes a lazy PrismaPromise through the client's own
    // _createPrismaPromise, in the app's call: each new client gets a wrapped one (timedThen). Its runtime's frames go.
    const pc = require(resolve('@prisma/client')), C = pc.PrismaClient
    if (typeof C !== 'function') throw new Error('no PrismaClient')
    const rt = /[\\/]@prisma[\\/]client[\\/]runtime[\\/]/
    pc.PrismaClient = new Proxy(C, { construct(t, a, nt) {
      const c = Reflect.construct(t, a, nt) // a proxy of the client: the client is its _originalClient
      try {
        const o = c._originalClient || c, make = o._createPrismaPromise
        if (typeof make === 'function') o._createPrismaPromise = function (cb, meta) {
          const p = make.call(this, cb, meta)
          // inside Prisma (query extensions, run from its own then()) no frame is the app's: not counted again
          // its stack is taken for every call: only the stack tells the app's calls from Prisma's own
          const frames = depth ? null : capture()?.filter((f) => !rt.test(f.file))
          if (!frames?.some((f) => f.file && !/^(node|internal|bun|builtin):|^\[/.test(f.file)) || typeof p?.then !== 'function') return p
          const then = p.then, op = meta?.model && meta.action ? operation(() => `${meta.model}.${meta.action}`, []) : '' // "Order.findMany"
          p.then = function (ok, no) { p.then = then; return timedThen(then, frames, op).call(this, ok, no) } // timed once, from its first then()
          return p
        }
      } catch (e) { warn(`prisma: ${e?.message}`) }
      return c
    } })
    prisma = true
    hooks.push('prisma')
  } catch { /* app does not use Prisma */ }
  if (origFetch) { globalThis.fetch = wrap('http', origFetch); hooks.push('fetch') } // undici: does not go through http.request
  for (const name of ['http', 'https']) {
    try {
      const m = require(`node:${name}`)
      m.request = wrapRequest(m.request)
      m.get = wrapRequest(m.get) // calls the module's own request, not the export: not counted twice
      hooks.push(name)
    } catch (e) { warn(`${name}: ${e?.message}`) }
  }
  try { // file syncs: the callback, Sync and FileHandle (fs/promises) forms; Bun: the collector counts them but cannot name JSC frames
    const fs = require('node:fs'), open = fs.promises.open
    for (const m of ['fsync', 'fdatasync']) { fs[m] = wrap('fs', fs[m]); fs[m + 'Sync'] = wrapSync('fs', fs[m + 'Sync']) }
    let fh = false // FileHandle is not exported: its prototype is wrapped when the first one is opened
    fs.promises.open = function (...a) {
      return open.apply(this, a).then((h) => {
        try { if (!fh) { fh = true; const P = Object.getPrototypeOf(h); for (const m of ['sync', 'datasync']) if (typeof P[m] === 'function') P[m] = wrap('fs', P[m]) } } catch (e) { warn(`fs: ${e?.message}`) }
        return h
      })
    }
    hooks.push('fs')
  } catch (e) { warn(`fs: ${e?.message}`) }
  try { require('node:module').syncBuiltinESMExports() } catch { /* Bun: ESM imports read the same objects */ } // `import { request } from 'node:http'`

  // PRIOBY_COUNT=fn1,fn2: calls and time of the app's own functions with these names (spec §6). Each of the app's files
  // (not node_modules) gets, for a declaration `function NAME(` at the start of a line, `NAME = timed(NAME)` put in
  // front of its first line: declared functions exist before a file's first line runs, so every caller, and every
  // route registered with the function, gets the timed one. Same line numbers: the text goes on line 1.
  const countNames = (process.env.PRIOBY_COUNT || '').split(',').map((s) => s.trim()).filter((s) => /^[A-Za-z_$][\w$]*$/.test(s))
  // Bun: its runtime plugins load every file they match as an ES module, which breaks CommonJS files, and Node's
  // module hooks do not run
  if (countNames.length && process.versions.bun) console.error('prioby: PRIOBY_COUNT is not available under Bun')
  else if (countNames.length) {
    try {
      globalThis[Symbol.for('prioby.count')] = (fn, name, file, line) => counted(fn, { fn: name, file, line })
      const M = require('node:module')
      const compile = M.prototype._compile // CommonJS
      M.prototype._compile = function (content, filename, ...rest) {
        try { if (!filename.includes('node_modules')) content = countSrc(content, filename, countNames) } catch (e) { warn(`count: ${e?.message}`) }
        return compile.call(this, content, filename, ...rest)
      }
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
      hooks.push(`count ${countNames.join(' ')}`)
    } catch (e) { warn(`count: ${e?.message}`) }
  }

  function counted(fn, self) {
    const call = (that, args, nt) => nt ? Reflect.construct(fn, args, nt) : fn.apply(that, args)
    const sk = `call\0${self.fn}\0${self.file}:${self.line}`, none = [self] // a call without its stack: under the function alone
    const w = function (...args) {
      const frames = pick(sk) ? capture() : null
      frames?.unshift(self) // the stack is the caller's: the counted function is its leaf
      const t0 = process.hrtime.bigint()
      const done = () => add('call', frames, t0, '', sk, none)
      let r
      try { r = call(this, args, new.target) } catch (e) { done(); throw e }
      // a new promise, not a handler on the app's: a rejection the app does not handle stays unhandled
      if (r && typeof r.then === 'function') return r.then((v) => { done(); return v }, (e) => { done(); throw e })
      done()
      return r
    }
    Object.defineProperties(w, { length: { value: fn.length }, name: { value: fn.name } }) // Express reads length (error handlers)
    return w
  }

  const comm = read('/proc/self/comm').trim() || 'node'
  // cgroup v2 with a private namespace hides the id in /proc/self/cgroup; Docker's /etc/hostname mount still names it
  const containerId = read('/proc/self/cgroup').match(/[0-9a-f]{64}/)?.[0] || read('/proc/self/mountinfo').match(/containers\/([0-9a-f]{64})\//)?.[1] || ''

  // V8 sampling heap profiler: samples one allocation per ~32 KiB and keeps only objects still alive (in-use)
  // Bun has node:inspector but not this method ("wasn't found"): memory stays off there (NOTES "P18")
  // the startup line waits for the answer: Node answers at once, Bun later
  const announce = (memory) => console.error(`prioby: sdk ${VERSION} on, sending to ${server}; hooks: ${hooks.join(', ') || 'none'}; memory: ${memory}`)
  let session = null
  const memory = process.env.PRIOBY_MEMORY // 0: off; 1: on whatever the pause; unset: on until a pause over MEM_PAUSE_MS
  if (memory === '0') { if (!process.versions.bun || Bun.isMainThread) announce('off') }
  else if (process.versions.bun) { if (Bun.isMainThread) announce('heap total only') } // Bun's inspector has no HeapProfiler.startSampling; one line, not one per Worker
  else try {
    session = new (require('node:inspector').Session)()
    session.connect()
    session.post('HeapProfiler.startSampling', { samplingInterval: 32768 }, (err) => { if (err) session = null; announce(err ? `off (${err.message})` : 'on') })
  } catch (e) { session = null; announce(`off (${e?.message})`) }

  let jsc = null
  if (process.versions.bun) {
    try {
      jsc = require('bun:jsc')
      jsc.profile(() => {}, JSC_US) // sets the interval, which startSamplingProfiler keeps
      jsc.startSamplingProfiler()
      if (!jscSampling && Bun.isMainThread) console.error('prioby: BUN_JSC_useSamplingProfiler=1 is not set: inlined functions are credited to their caller')
    } catch (e) { jsc = null; warn(`cpu: ${e?.message}`) }
  }

  setInterval(flush, flushMs).unref()
  // the last batch, at most 2 s, when the program ends by itself, and on SIGTERM when the app handles SIGTERM itself
  // (a SIGTERM listener of ours alone would make SIGTERM wait for a busy event loop: an app stuck in a loop would
  // then wait for SIGKILL). Not on process.exit() or other signals.
  if (!process.versions.bun || Bun.isMainThread) {
    process.once('beforeExit', () => flush(true))
    const onTerm = () => { flush(true) }
    if (process.listenerCount('SIGTERM')) process.once('SIGTERM', onTerm)
    else process.on('newListener', function add(ev) { if (ev === 'SIGTERM') { process.off('newListener', add); process.once('SIGTERM', onTerm) } })
  }

  // one series per turn of the event loop (setImmediate between them), so an upload never holds the app's thread long
  async function series(name, extra, prof) {
    await new Promise((ok) => setImmediate(ok))
    const labels = { __name__: name, comm, pid: String(process.pid), sdk_version: VERSION, ...extra }
    if (containerId) labels.container_id = containerId
    if (process.env.PRIOBY_VERSION) labels.version = process.env.PRIOBY_VERSION
    if (process.env.PRIOBY_SERVICE) labels.service = process.env.PRIOBY_SERVICE
    return {
      labels: { labels: Object.keys(labels).sort().map((name) => ({ name, value: labels[name] })) },
      samples: [{ rawProfile: (await gzip(Buffer.from(pprof(prof)))).toString('base64') }],
    }
  }

  // the cells of each series of prioby_async and prioby_calls: the stacks taken, each with its share of every call of
  // its series key (calls not picked, and picked ones past STACKS_MAX, are shared out in proportion); a key with no
  // stack taken keeps its time under its `none` frames
  function waitCells(data, totals) {
    const taken = new Map(), groups = {}
    for (const e of data.values()) (taken.get(e.sk) || taken.set(e.sk, []).get(e.sk)).push(e)
    for (const [sk, t] of totals) {
      const es = taken.get(sk) || [{ frames: t.none, ns: 1, n: 1 }]
      const sn = es.reduce((a, e) => a + e.n, 0), sns = es.reduce((a, e) => a + e.ns, 0)
      let n = t.n, ns = t.ns // left to share: the last stack gets the rest, so the sums stay exact
      const cells = (groups[t.kind + '\0' + t.op] ||= { kind: t.kind, op: t.op, cells: [] }).cells
      es.forEach((e, i) => {
        const last = i === es.length - 1, en = last ? n : Math.floor(t.n * e.n / sn), ens = last ? ns : Math.floor(t.ns * e.ns / sns)
        n -= en; ns -= ens
        cells.push({ frames: e.frames, values: [ens, en] })
      })
    }
    return Object.values(groups)
  }

  let memNext = 0 // when the heap profile may be taken again (Date.now())
  let msPerMB = 1 // pause per MB of used heap, learned from each heap profile; the first guess is one CPU's
  const memOff = (why) => {
    try { session.disconnect() } catch { /* stopped anyway */ } // stops sampling; stopSampling would run the full GC once more
    session = null
    console.error(`prioby: memory turned off: ${why} (V8 runs a full garbage collection for it); PRIOBY_MEMORY=1 keeps it on, taken less often`)
  }
  function heapCells() {
    if (memory === '0') return []
    if (process.versions.bun) { // JSC's live bytes as of its last collection, one frame: no stacks. One series per process: main thread only
      try { const h = Bun.isMainThread && require('bun:jsc').heapSize(); return h ? [{ frames: [{ fn: '[JS heap]', file: '', line: 0 }], values: [h] }] : [] } catch (e) { warn(`memory: ${e?.message}`); return [] }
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
      if (own) stack.push({ fn: c.functionName || '<anonymous>', file: c.url, line: c.lineNumber + 1 })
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
        const k = frames.map((f) => `${f.fn}|${f.file}|${f.line}`).join('\n')
        const c = cells.get(k) || cells.set(k, { frames, values: [0, 0] }).get(k)
        c.values[0]++
        c.values[1] += JSC_US * 1000
      }
    } catch (e) { warn(`cpu: ${e?.message}`) }
    return [...cells.values()]
  }

  async function flush(last) { // never rejects: a rejected promise from a timer would end the app
    if (uploading) return // the data waits for the next flush
    uploading = true
    try {
      const data = agg, totals = tot, start = since, end = Date.now()
      agg = new Map(); tot = new Map(); since = end
      const cpu = cpuCells() // taken now: JSC's traces up to this flush
      const out = []
      for (const { kind, op, cells } of waitCells(data, totals)) {
        out.push(await (kind === 'call'
          ? series('prioby_calls', {}, { types: [['call_time', 'nanoseconds'], ['calls', 'count']], period: ['calls', 'count'], cells, startMs: start, durMs: end - start })
          : series('prioby_async', op ? { kind, operation: op } : { kind }, { types: [['async_wait', 'nanoseconds'], ['calls', 'count']], period: ['calls', 'count'], cells, startMs: start, durMs: end - start })))
      }
      const mem = last ? [] : heapCells() // at the end: no upload for memory alone
      // duration 0: Parca stores it as a snapshot (gauge), not a delta (upstream/parca pkg/parcacol/querier.go)
      if (mem.length) out.push(await series('prioby_memory', {}, { types: [['inuse_space', 'bytes']], period: ['space', 'bytes'], cells: mem, startMs: Date.now(), durMs: 0 }))
      if (cpu.length) out.push(await series('prioby_cpu', {}, { types: [['samples', 'count'], ['cpu', 'nanoseconds']], period: ['cpu', 'nanoseconds'], periodValue: JSC_US * 1000, cells: cpu, startMs: start, durMs: end - start }))
      if (!out.length) return
      const r = await origFetch(server + '/api/profiles/writeraw', { method: 'POST', headers, body: JSON.stringify({ series: out }), signal: AbortSignal.timeout(last ? 2000 : 10000) })
      if (!r.ok) warn(`writeraw: ${r.status} ${(await r.text()).slice(0, 200)}`)
    } catch (e) { warn(`writeraw: ${fetchError(e)}`) } finally { uploading = false } // drop the batch; never block the app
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

// prioby_cpu: the frames sent for one JSC trace, or null when no frame is JavaScript: native time with no JavaScript on
// the stack (Bun's HTTP server, GC) is in the agent's CPU. JSC shows an async function twice in a row, its body over a
// wrapper of the same name and file in another code block: the wrapper is dropped. Recursion is the same code block.
function cpuFrames(tr) {
  const fr = appFrames(tr)
  if (!fr.some((f) => f.sourceURL)) return null
  const block = (f) => String(f.location || '').split(':')[0]
  return trim(fr.filter((f, i) => { const g = fr[i - 1]; return !(g && f.name && f.name === g.name && f.sourceURL === g.sourceURL && block(f) && block(f) !== block(g)) })
    .map((f) => ({ fn: f.name || (f.sourceURL ? '<anonymous>' : '(native)'), file: f.sourceURL || '', line: f.line >= 0xffffffff ? 0 : f.line })))
}

// A stack (leaf first) without the runtime's own frames (no file, Bun's [native code] and [unknown], node: modules) when
// it has a frame of the app's, so they do not outrank its functions. No time is lost: it stays with the frames kept. A
// named leaf stays: the builtin the app called (fetch, JSON.parse).
function trim(frames) {
  const rt = (f) => !f.file || f.file === '[native code]' || f.file === '[unknown]' || /^(node|bun|internal|builtin):/.test(f.file)
  return frames.every(rt) ? frames : frames.filter((f, i) => !rt(f) || (i === 0 && f.fn !== '(native)' && f.fn !== '<anonymous>'))
}

// PRIOBY_SERVER as the collector's PARCA takes it: host:port gets http://, a trailing / goes (a // path gets a redirect)
function serverUrl(s) { s = s.trim(); return (/^https?:\/\//i.test(s) ? s : `http://${s}`).replace(/\/+$/, '') }

// fetch's own message is only "fetch failed": its cause says why (a certificate, a refused connection)
function fetchError(e) {
  const c = e?.cause, code = c?.code || e?.code || ''
  const why = c ? `${e.message}: ${code || c.message}` : String(e?.message)
  return /CERT|SIGNATURE|ISSUER/.test(code) ? `${why} (a private CA: start the app with NODE_EXTRA_CA_CERTS=/path/to/ca.pem)` : why
}

function sqlOf(args) { return sqlOp(args[0]) }

// "SELECT orders": the statement's first word and the table after FROM, INTO or UPDATE. No values: no data leaves.
function sqlOp(q) {
  const s = typeof q === 'string' ? q : q?.text ?? q?.sql // pg { text }, mysql2 { sql } or its Query
  const m = typeof s === 'string' && /^(?:\s|--[^\n]*\n?|\/\*[\s\S]*?\*\/)*([A-Za-z]+)/.exec(s)
  if (!m) return ''
  const verb = m[1].toUpperCase(), rest = s.slice(m[0].length), name = '([\\w$."`[\\]]+)'
  const re = { SELECT: `\\bFROM\\s+${name}`, DELETE: `\\bFROM\\s+${name}`, INSERT: `\\bINTO\\s+${name}`, REPLACE: `\\bINTO\\s+${name}`, UPDATE: `^\\s*(?:ONLY\\s+)?${name}` }[verb]
  const t = re && new RegExp(re, 'i').exec(rest)
  return (t ? `${verb} ${t[1].replace(/["`[\]]/g, '')}` : verb).slice(0, 80)
}

// PRIOBY_COUNT: the text put on line 1 of a file that declares a listed function at the start of a line. Self-contained:
// the loader thread gets a copy. 'use strict' and #! stay first.
function countSrc(src, file, names) {
  let pre = ''
  for (const n of names) {
    const m = new RegExp(`^(?:export\\s+(?:default\\s+)?)?(?:async\\s+)?function\\s*\\*?\\s*${n.replace(/\$/g, '\\$')}\\s*\\(`, 'm').exec(src)
    if (m) pre += `try{if(typeof ${n}==="function")${n}=globalThis[Symbol.for("prioby.count")](${n},${JSON.stringify(n)},${JSON.stringify(file)},${src.slice(0, m.index).split('\n').length})}catch{}`
  }
  return pre ? src.replace(/^(#!.*\n)?((?:\s|\/\/.*|\/\*[\s\S]*?\*\/)*(['"])use strict\3;?)?/, (h) => `${h};${pre}`) : src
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

if (require.main === module && process.versions.bun) { // self-check under Bun: bun sdk/node/index.cjs
  const assert = require('node:assert'), fs = require('node:fs'), path = require('node:path'), os = require('node:os')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prioby-check-')) // no node_modules: no package is looked up (or installed)
  fs.writeFileSync(path.join(dir, 'app.cjs'), `const got = []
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
    Bun.gc(true)
    if (process.env.PRIOBY_SDK_ENABLED !== '1') { console.log(require('bun:jsc').samplingProfilerStackTraces().traces.length); process.exit() }
    setTimeout(() => { console.log(JSON.stringify(got)); srv.stop(true); w.terminate() }, 800)`)
  fs.writeFileSync(path.join(dir, 'lib.cjs'), 'function busyLoop() { let x = 0; for (let i = 0; i < 1e5; i++) x += Math.sqrt(i); return x }\nmodule.exports = { busyLoop }')
  fs.writeFileSync(path.join(dir, 'worker.cjs'), 'function workerBusy() { let x = 0; for (let i = 0; i < 1e5; i++) x += Math.sqrt(i); return x }\nfor (const end = Date.now() + 1500; Date.now() < end;) workerBusy()\nsetInterval(() => {}, 1000)')
  const run = (env) => require('node:child_process').spawnSync(process.execPath, ['app.cjs'], { cwd: dir, encoding: 'utf8',
    env: { ...process.env, PRIOBY_FLUSH: '0.3', BUN_JSC_useSamplingProfiler: '1', ...env } })
  const r = run({ PRIOBY_SDK_ENABLED: '1' }), off = run({ PRIOBY_SDK_ENABLED: '0' }), noRedis = run({ PRIOBY_SDK_ENABLED: '1', NOREDIS: '1' }), memOff = run({ PRIOBY_SDK_ENABLED: '1', PRIOBY_MEMORY: '0' })
  fs.rmSync(dir, { recursive: true })
  assert.ok(r.status === 0, `app stopped: ${r.status} ${r.stderr}`)
  assert.match(r.stderr, /hooks: Bun.sql, Bun.redis, fetch, http, https, fs; memory: heap total only/)
  assert.match(noRedis.stderr, /prioby: Bun.redis: .*\n[^]*hooks: Bun.sql, fetch, http, https, fs;/, noRedis.stderr)
  assert.doesNotMatch(r.stderr, /is not set/)
  assert.match(memOff.stderr, /; memory: off$/m)
  assert.ok(!memOff.stdout.includes('prioby_memory') && memOff.stdout.includes('prioby_cpu'), 'PRIOBY_MEMORY=0 under Bun')
  const sent = (name) => { const ss = JSON.parse(r.stdout).filter((s) => s.labels.labels.some((l) => l.name === '__name__' && l.value === name)); return Buffer.concat(ss.map((s) => require('node:zlib').gunzipSync(Buffer.from(s.samples[0].rawProfile, 'base64')))) }
  const prof = sent('prioby_cpu')
  for (const fn of ['busyLoop', 'asyncBusy', 'workerBusy', 'samples']) assert.ok(prof.includes(fn), `prioby_cpu: no ${fn}`)
  assert.ok(sent('prioby_memory').includes('[JS heap]'), 'no heap total in prioby_memory')
  const fsSeries = JSON.parse(r.stdout).filter((s) => s.labels.labels.some((l) => l.name === 'kind' && l.value === 'fs'))
  assert.ok(fsSeries.some((s) => require('node:zlib').gunzipSync(Buffer.from(s.samples[0].rawProfile, 'base64')).includes('saveOrder')), 'no kind=fs under saveOrder')
  assert.strictEqual(off.stdout.trim(), '0', `SDK off: the JSC sampler still runs: ${off.stdout} ${off.stderr}`)
  console.log('self-check ok')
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
  const cf = (s) => cpuFrames(s.split(' < ').map((x) => { const [, name, u, line, b] = /^(.*?)@(.*?):(\d+)#?(.*)$/.exec(x); return { name, sourceURL: u, line: +line, location: b && `#${b}:DFG:bc#1` } }))?.map((f) => `${f.fn}:${f.line}`).join(' < ') ?? null
  assert.strictEqual(cf('@:4294967295'), null) // native time with no JavaScript: the agent's CPU has it
  assert.strictEqual(cf('fib@a.ts:6#F < fib@a.ts:6#F < handleOrder@a.ts:9#B < handleOrder@a.ts:8#W < processTicksAndRejections@:0 < @:0'), 'fib:6 < fib:6 < handleOrder:9')
  assert.strictEqual(cf('fetch@:4294967295 < chargePayment@a.ts:7#C < chargePayment@a.ts:7#X < handleOrder@a.ts:10#B'), 'fetch:0 < chargePayment:7 < handleOrder:10')
  assert.strictEqual(cf('@:4294967295 < pay@a.ts:3#P'), 'pay:3') // an unnamed native leaf: its time is the caller's
  assert.strictEqual(cf('emit@node:events:5 < @:0'), 'emit:5 < (native):0') // no frame of the app's: kept whole
  // trim (prioby_async stacks under Bun): the runtime's frames go, the app's stay
  assert.deepStrictEqual(trim([{ fn: 'pay', file: '/a.ts' }, { fn: '<anonymous>', file: '[native code]' }, { fn: 'processTicksAndRejections', file: '[unknown]' }]).map((f) => f.fn), ['pay'])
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
  assert.match(r.stderr, /^prioby: sdk 1\.2\.0 on, sending to http:\/\/127\.0\.0\.1:1; hooks: fetch, http, https, fs; memory: on$/m)
  assert.match(r.stderr, /prioby: writeraw: /)
  // PRIOBY_SERVER and fetch's errors as they are logged; PRIOBY_MEMORY=0
  assert.strictEqual(serverUrl(' parca:7070/ '), 'http://parca:7070')
  assert.strictEqual(serverUrl('HTTPS://p.example:443//'), 'HTTPS://p.example:443')
  assert.match(fetchError(Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('self-signed certificate'), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' }) })),
    /^fetch failed: DEPTH_ZERO_SELF_SIGNED_CERT \(a private CA: start the app with NODE_EXTRA_CA_CERTS=/)
  assert.strictEqual(fetchError(Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('x'), { code: 'ECONNREFUSED' }) })), 'fetch failed: ECONNREFUSED')
  const memOff = require('node:child_process').spawnSync(process.execPath, ['--require', __filename, '-e', 'setTimeout(() => {}, 100)'], { encoding: 'utf8',
    env: { ...process.env, PRIOBY_SDK_ENABLED: '1', PRIOBY_SERVER: 'http://127.0.0.1:1', PRIOBY_MEMORY: '0' } })
  assert.match(memOff.stderr, /; memory: off$/m)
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

  // hooks, operation labels and PRIOBY_COUNT, against fakes shaped like mysql2 3.27, ioredis 6.2, mongodb 7.10, node-redis 4.7
  // and Prisma 6.19, and a local server that takes the uploads
  assert.strictEqual(sqlOp('/* x */ select a from "public"."orders" where id = $1'), 'SELECT public.orders')
  assert.strictEqual(sqlOp({ text: 'INSERT INTO items(a) VALUES ($1)' }), 'INSERT items')
  assert.strictEqual(sqlOp('  UPDATE `carts` SET n = 1'), 'UPDATE carts')
  assert.strictEqual(sqlOp('BEGIN'), 'BEGIN')
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'prioby-check-'))
  const files = {
    'node_modules/mysql2/index.js': `const E = require('node:events')
      class Connection { query(sql, values, cb) {
        if (typeof values === 'function') cb = values
        if (!cb) { const e = new E(); e.then = () => { throw new Error('mysql2: not a promise') }; setTimeout(() => e.emit('end'), 5); return e }
        setTimeout(() => cb(null, [1]), 5) } }
      Connection.prototype.execute = Connection.prototype.query
      class Pool { getConnection(cb) { setImmediate(() => cb(null, new Connection())) }
        query(sql, values, cb) { if (typeof values === 'function') { cb = values; values = [] } this.getConnection((e, c) => c.query(sql, values, cb)) } }
      Pool.prototype.execute = Pool.prototype.query
      module.exports = { Connection, Pool }`,
    'node_modules/pg/index.js': `class Client { query(text, values, cb) {
        if (typeof values === 'function') cb = values
        const p = new Promise((ok) => setTimeout(() => ok({ rows: [] }), 3)); if (!cb) return p; p.then((r) => cb(null, r)) } }
      class Pool { connect(cb) { setImmediate(() => cb(null, new Client())) } // pg-pool: query() gets a client, then queries it
        query(text, values, cb) { let ok; const p = new Promise((r) => { ok = r }); this.connect((e, c) => c.query(text, values, (e, r) => cb ? cb(e, r) : ok(r))); return cb ? undefined : p } }
      module.exports = { Client, Pool }`,
    'node_modules/mysql2/package.json': '{"main": "index.js", "exports": {".": "./index.js", "./promise": "./promise.js"}}',
    'node_modules/mysql2/promise.js': `const core = require('./index.js')
      exports.createConnection = async () => { const c = new core.Connection(); return { query: (s, v) => new Promise((ok, no) => c.query(s, v, (e, r) => e ? no(e) : ok([r]))) } }`,
    'node_modules/ioredis/index.js': `class Command { constructor(name) { this.name = name; this.promise = new Promise((ok) => { this.resolve = ok }) } }
      class Redis { // commands sent before the connection is up wait in a queue and are sent again from the connect event
        constructor() { this.queue = []; setTimeout(() => { this.up = true; for (const c of this.queue) this.sendCommand(c) }, 20) }
        sendCommand(c) { if (!this.up) this.queue.push(c); else setTimeout(() => c.resolve('OK'), 3); return c.promise }
        get(k) { return this.sendCommand(new Command('get')) } }
      module.exports = Redis`,
    'node_modules/undici/index.js': `class Dispatcher { request(opts, cb) { if (!cb) return new Promise((ok, no) => this.request(opts, (e, d) => e ? no(e) : ok(d))); setTimeout(() => cb(null, { statusCode: 200 }), 3) } }
      class Pool extends Dispatcher {}
      exports.Dispatcher = Dispatcher; exports.Pool = Pool
      exports.request = (url, opts) => new Pool().request({ ...opts, path: '/' })`,
    'node_modules/redis/index.js': `module.exports = require('@redis/client')`,
    'node_modules/@redis/client/package.json': '{"main": "dist/index.js"}',
    'node_modules/@redis/client/dist/lib/client/commands.js': 'exports.default = { HGETALL: {}, hGetAll: {} }',
    'node_modules/@redis/client/dist/index.js': `const commands = require('./lib/client/commands.js').default
      class RedisClient { // node-redis 4: each command method calls commandsExecutor, taken when the class was made
        async commandsExecutor(command, args) { return this.#send(args) }
        sendCommand(args) { return this.#send(args) }
        #send(args) { return new Promise((ok) => setTimeout(() => ok('OK'), 3)) } }
      const executor = RedisClient.prototype.commandsExecutor
      for (const name of Object.keys(commands)) RedisClient.prototype[name] = function (...args) { return executor.call(this, commands[name], args, name) }
      exports.createClient = () => new RedisClient()`,
    'node_modules/@prisma/client/package.json': '{"main": "default.js"}',
    'node_modules/@prisma/client/default.js': `module.exports = { ...require('./generated.js') }`,
    'node_modules/@prisma/client/generated.js': `exports.PrismaClient = require('./runtime/library.js').getPrismaClient()`,
    'node_modules/@prisma/client/runtime/library.js': `const lazy = (cb) => { let p; return { then: (a, b) => (p ??= cb()).then(a, b) } }
      class PrismaClient { _originalClient = this; _createPrismaPromise = lazy
        constructor() { const c = this; this.order = { findMany: (args) => c._createPrismaPromise(() => c._request(), { action: 'findMany', model: 'Order', args }) }; return new Proxy(this, {}) }
        _request() { return new Promise((ok) => setTimeout(() => ok([]), 3)) }
        $queryRawUnsafe(q) { return this._createPrismaPromise(() => this._request()) } }
      exports.getPrismaClient = () => PrismaClient`,
    'node_modules/@prisma/adapter-mariadb/index.js': `exports.run = (conn) => new Promise((ok) => conn.query('SELECT * FROM adapter', ok))`,
    'node_modules/mongodb/package.json': '{"main": "lib/index.js"}',
    'node_modules/mongodb/lib/operations/execute_operation.js': `exports.executeOperation = async (client, op) => { await new Promise((ok) => setTimeout(ok, 3)); return [] }`,
    'node_modules/mongodb/lib/index.js': `const eo = require('./operations/execute_operation.js')
      class FindOperation { constructor(c) { this.ns = { db: 'shop', collection: c } } get commandName() { return 'find' } }
      class InsertOneOperation { constructor(c) { this.ns = { db: 'shop', collection: c } } }
      class Collection { constructor(n) { this.n = n }
        find() { return (0, eo.executeOperation)(null, new FindOperation(this.n)) }
        async insertOne() { return (0, eo.executeOperation)(null, new InsertOneOperation(this.n)) } }
      exports.Collection = Collection`,
    'lib.cjs': `// header
      'use strict'
      function priced(n) { return n * 2 }
      async function slowTotal(n) { await new Promise((ok) => setTimeout(ok, 20)); return n }
      function onError(err, req, res, next) {}
      const strict = (function () { return this })() === undefined
      module.exports = { priced, slowTotal, onError, strict }`,
    'app.mjs': `import lib from './lib.cjs'
      import mysql from 'mysql2'
      import mysqlp from 'mysql2/promise'
      import Redis from 'ioredis'
      import { Collection } from 'mongodb'
      import { request, Pool } from 'undici'
      import pg from 'pg'
      import { createClient } from 'redis'
      import { PrismaClient } from '@prisma/client'
      import adapter from '@prisma/adapter-mariadb'
      import { openSync, closeSync, fsyncSync, fdatasync } from 'node:fs'
      import { open } from 'node:fs/promises'
      export function shipQuote() { return 1 }
      if (lib.onError.length !== 4 || !lib.strict) throw new Error('count changed the function')
      const conn = new mysql.Connection(), pool = new mysql.Pool()
      function cbOrders() { return new Promise((ok) => conn.query('SELECT * FROM orders WHERE id = ?', [1], () => conn.query('UPDATE orders SET n = 1', ok))) }
      await cbOrders()
      await new Promise((ok) => pool.query('INSERT INTO items VALUES (1)', ok)) // the pool's own conn.query is not counted again
      await new Promise((ok) => conn.query('DELETE FROM carts').once('end', ok)) // no callback: an emitter
      async function pgCarts() { await new pg.Pool().query('SELECT * FROM carts WHERE id = $1', [1]); await new pg.Client().query('SELECT * FROM carts') }
      await pgCarts() // the pool's own query on its client is not counted again
      // a burst past the stack budget: every call counted, a share of the stacks taken
      function burstA() { return new Promise((ok) => conn.query('SELECT * FROM burst', [], ok)) }
      function burstB() { return new Promise((ok) => conn.query('SELECT * FROM burst', [], ok)) }
      await Promise.all(Array.from({ length: 2000 }, (_, i) => i % 4 ? burstA() : burstB()))
      async function promiseOrders() { const [rows] = await (await mysqlp.createConnection()).query('select 1', []); return rows }
      await promiseOrders()
      const redis = new Redis()
      async function cartRedis() { await Promise.all([redis.get('a'), redis.get('b')]) } // queued, sent again at connect
      await cartRedis()
      const orders = new Collection('orders')
      async function mongoOrders() { await orders.find(); await orders.insertOne({}) }
      await mongoOrders()
      async function searchUndici() { await request('http://search/'); await new Promise((ok) => new Pool().request({ path: '/' }, ok)) }
      await searchUndici()
      async function cartRedis4() { const c = createClient(); await c.hGetAll('a'); await c.HGETALL('b'); await c.sendCommand(['SET', 'k', 'v']) }
      await cartRedis4()
      class Db extends PrismaClient {}
      const db = new Db()
      async function prismaOrders() { const q = db.order.findMany({}); await q; await q; await db.$queryRawUnsafe('SELECT 1') }
      await prismaOrders()
      await adapter.run(conn) // Prisma's driver adapter: its query is Prisma's, not counted again
      async function saveOrder() {
        const fd = openSync('disk.txt', 'w'); fsyncSync(fd); await new Promise((ok) => fdatasync(fd, ok)); closeSync(fd)
        const h = await open('disk.txt', 'w'); await h.sync(); await h.datasync(); await h.close()
      }
      await saveOrder()
      lib.priced(1); lib.priced(2); lib.priced(3); await lib.slowTotal(1); shipQuote(); shipQuote()
      for (let i = 0; i < 60; i++) await new Promise((ok) => conn.query('SELECT * FROM t' + i, ok)) // more than 50 operations`,
  }
  for (const [f, src] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir2, f)), { recursive: true }); fs.writeFileSync(path.join(dir2, f), src.replace(/^\s+/gm, '')) }
  const runner = `const got = []
    const srv = require('node:http').createServer((q, s) => { let b = ''; q.on('data', (c) => { b += c }); q.on('end', () => { if (q.url === '/api/profiles/writeraw') got.push(...JSON.parse(b).series); s.end() }) })
    srv.listen(0, async () => {
      process.env.PRIOBY_SERVER = '127.0.0.1:' + srv.address().port + '/' // as the collector's PARCA: no scheme; a trailing /
      require(${JSON.stringify(__filename)})
      await import('./app.mjs')
      setTimeout(() => { console.log(JSON.stringify(got)); srv.close() }, 1200)
    })`
  const r2 = require('node:child_process').spawnSync(process.execPath, ['-e', runner], { cwd: dir2, encoding: 'utf8',
    env: { ...process.env, PRIOBY_SDK_ENABLED: '1', PRIOBY_FLUSH: '0.3', PRIOBY_COUNT: 'priced,slowTotal,onError,shipQuote,nothere' } })
  fs.rmSync(dir2, { recursive: true })
  assert.ok(r2.status === 0, `app stopped: ${r2.status} ${r2.stderr}`)
  assert.match(r2.stderr, /on, sending to http:\/\/127\.0\.0\.1:\d+; hooks: pg, mysql2, ioredis, mongodb, undici, redis, prisma, fetch, http, https, fs, count priced slowTotal onError shipQuote nothere;/)
  const pb = (b) => { // protobuf fields: [number, varint or bytes]
    let i = 0; const f = []
    const v = () => { let n = 0, m = 1, x; do { x = b[i++]; n += (x & 127) * m; m *= 128 } while (x & 128); return n }
    while (i < b.length) { const k = v(), n = v(); f.push([Math.floor(k / 8), k % 8 === 2 ? b.subarray(i, (i += n)) : n]) }
    return f
  }
  const varints = (b) => { const o = []; for (let i = 0; i < b.length;) { let n = 0, m = 1, x; do { x = b[i++]; n += (x & 127) * m; m *= 128 } while (x & 128); o.push(n) } return o }
  const got = {} // "name kind operation" -> { strings, value, calls }, summed over uploads
  for (const s of JSON.parse(r2.stdout)) {
    const l = Object.fromEntries(s.labels.labels.map((x) => [x.name, x.value]))
    const f = pb(require('node:zlib').gunzipSync(Buffer.from(s.samples[0].rawProfile, 'base64')))
    const g = got[`${l.__name__} ${l.kind || ''} ${l.operation || ''}`.trim()] ||= { strings: new Set(), value: 0, calls: 0 }
    for (const [n, b] of f) if (n === 6) g.strings.add(Buffer.from(b).toString())
    for (const [n, b] of f) if (n === 2) { const [value, calls] = varints(pb(b).find(([k]) => k === 2)[1]); g.value += value; g.calls += calls }
  }
  const has = (k, fn, calls) => { assert.ok(got[k]?.strings.has(fn), `${k}: no ${fn} in ${[...(got[k]?.strings || [])]}`); if (calls) assert.strictEqual(got[k].calls, calls, k) }
  has('prioby_async db SELECT orders', 'cbOrders', 1)
  has('prioby_async db UPDATE orders', '<anonymous>', 1) // made in the app's callback
  has('prioby_async db INSERT items', '<anonymous>', 1)
  has('prioby_async db DELETE carts', '<anonymous>', 1)
  has('prioby_async db SELECT', 'promiseOrders', 1)
  has('prioby_async db SELECT carts', 'pgCarts', 2)
  for (const fn of ['burstA', 'burstB']) has('prioby_async db SELECT burst', fn, 2000) // every call counted, though not every stack taken
  assert.ok(got.prioby_memory?.strings.has('inuse_space'), 'no prioby_memory')
  has('prioby_async db GET', 'cartRedis', 2)
  has('prioby_async db orders.find', 'mongoOrders', 1)
  has('prioby_async db orders.insertOne', 'mongoOrders', 1)
  has('prioby_async http', 'searchUndici', 2) // the module's request() goes through a Pool's: counted once
  has('prioby_async db HGETALL', 'cartRedis4', 2)
  has('prioby_async db SET', 'cartRedis4', 1)
  has('prioby_async db Order.findMany', 'prismaOrders', 1) // awaited twice: run and timed once
  has('prioby_async db', 'prismaOrders', 1) // raw: no operation
  assert.ok(![...got['prioby_async db Order.findMany'].strings].some((x) => x.includes('runtime')), 'Prisma runtime frames kept')
  assert.ok(!got['prioby_async db SELECT adapter'], 'a Prisma adapter query counted again')
  has('prioby_async fs', 'saveOrder', 4)
  const opLabels = Object.keys(got).filter((k) => k.startsWith('prioby_async db '))
  assert.ok(opLabels.length === OPS_MAX + 1 && got['prioby_async db other'], `operations: ${opLabels.length}`)
  for (const fn of ['priced', 'slowTotal', 'shipQuote']) has('prioby_calls', fn)
  // >= 19 ms: setTimeout(20) counts from libuv's cached loop time, so by the clock it can end up to 1 ms early (CI: 19.3 ms)
  assert.ok(got.prioby_calls.calls === 6 && got.prioby_calls.value >= 19e6, `prioby_calls: ${got.prioby_calls.calls} calls, ${got.prioby_calls.value} ns`)
  console.log('self-check ok')
}
