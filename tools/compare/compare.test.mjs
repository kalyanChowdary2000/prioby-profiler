// node --test tools/compare/compare.test.mjs : the pprof decoder, the per-function totals, the flame tree, callers.
import { test } from "node:test"
import assert from "node:assert/strict"
import { gzipSync } from "node:zlib"
import { fnTotals, parseProfile, flameTree, neighbours, collect, compare, parseArgs, fnNames, matcher, noData, CPU, JS_CPU, WAITS, SAMPLE_NS, OWN_FILES } from "./compare.mjs"

// minimal protobuf encoder for the test profile
const varint = (n) => { const b = []; do { let x = n % 128; n = Math.floor(n / 128); if (n) x |= 128; b.push(x) } while (n); return b }
const field = (f, v) => typeof v === "number" ? [...varint(f * 8), ...varint(v)] : [...varint(f * 8 + 2), ...varint(v.length), ...v]
const msg = (...fs) => fs.flat()
const packed = (xs) => xs.flatMap(varint)
const str = (s) => [...Buffer.from(s)]

// strings: 0 "", 1 main, 2 handle, 3 score (inlined into handle), 4 query, 5 shop.go
const strings = ["", "main", "handle", "score", "query", "shop.go"]
const fn = (id, name) => field(5, msg(field(1, id), field(2, name), field(4, 5)))
const loc = (id, ...fids) => field(4, msg(field(1, id), ...fids.map((f) => field(4, msg(field(1, f), field(2, 10 * f))))))
const sample = (locs, v) => field(2, msg(field(1, packed(locs)), field(2, packed([v]))))
const p = Buffer.from(msg(
  sample([2, 1], 100),        // handle(+score inlined) <- main
  sample([3, 2, 2, 1], 7e10), // query <- handle <- handle (recursion) <- main: handle counted once; > 2^32
  sample([9], 5),             // a location the server could not name (address 0x1f40)
  fn(1, 1), fn(2, 2), fn(3, 3), fn(4, 4),
  // location 2: handle with score inlined, its lines caller first as Parca sends them
  loc(1, 1), loc(2, 2, 3), loc(3, 4), field(4, msg(field(1, 9), field(3, 8000))),
  ...strings.map((s) => field(6, str(s))),
))

test("each sample counts once per function, inlined functions included", () => {
  for (const buf of [p, gzipSync(p)]) {
    const { total, fns } = fnTotals(buf)
    assert.equal(total, 7e10 + 105)
    assert.deepEqual({ ...fns }, { main: 7e10 + 100, handle: 7e10 + 100, score: 7e10 + 100, query: 7e10 })
  }
})

test("skipKernel leaves out the leaf frames with no file and no address", () => {
  // strings: 1 tcp_sendmsg (no file), 2 listProducts (shop.go); a stack of kernel frames only keeps them
  const st = ["", "tcp_sendmsg", "listProducts", "shop.go"]
  const k = Buffer.from(msg(
    sample([1, 2], 30), sample([1], 5),
    field(5, msg(field(1, 1), field(2, 1))), field(5, msg(field(1, 2), field(2, 2), field(4, 3))),
    field(4, msg(field(1, 1), field(4, msg(field(1, 1))))), field(4, msg(field(1, 2), field(4, msg(field(1, 2))))),
    ...st.map((s) => field(6, str(s))),
  ))
  assert.deepEqual({ ...fnTotals(k).fns }, { tcp_sendmsg: 35, listProducts: 30 })
  assert.deepEqual({ ...fnTotals(k, { skipKernel: true }).fns }, { tcp_sendmsg: 5, listProducts: 30 })
})

test("flame tree: root first, inlined frames below their caller, recursion as its own level, small nodes merged", () => {
  const t = flameTree(parseProfile(gzipSync(p)), 0.001)
  assert.equal(t.v, 7e10 + 105)
  const main = t.c.find((c) => c.n === "main")
  assert.equal(main.v, 7e10 + 100); assert.equal(main.f, "shop.go"); assert.deepEqual(main.l, [[10, 7e10 + 100]])
  const handle = main.c[0]
  assert.equal(handle.n, "handle"); assert.equal(handle.v, 7e10 + 100)
  // score is inlined into handle in every location: main → handle → score (→ handle → score → query)
  assert.deepEqual(handle.c.map((c) => c.n), ["score"])
  const score = handle.c[0]
  assert.equal(score.v, 7e10 + 100); assert.equal(score.s, 100)
  const query = score.c[0].c[0].c[0]
  assert.equal(score.c[0].n, "handle"); assert.equal(query.n, "query"); assert.equal(query.s, 7e10)
  assert.ok(t.c.some((c) => c.n === "1 more under 0.1%" && c.other)) // the unnamed address, 5
  assert.equal(flameTree(parseProfile(p), 0).c.find((c) => c.n === "0x1f40").v, 5)
})

test("callers and callees: each sample once, recursion not double counted", () => {
  const n = neighbours(parseProfile(p), "handle")
  assert.equal(n.total, 7e10 + 100)
  assert.deepEqual(n.callers, [["main", 7e10 + 100]])
  assert.deepEqual(n.callees, [["score", 7e10 + 100]]) // innermost handle calls score (inlined) in both samples
  assert.equal(n.file, "shop.go")
  assert.deepEqual(neighbours(parseProfile(p), "query").callees, [["(itself)", 7e10]])
})

test("collect: a Bun app's JS CPU from the SDK replaces the agent's per function; other apps keep the agent's", async () => {
  // the Bun SDK's stacks: tax:4 < priceOrder:5 < handleOrder:9 (30 samples), fib:6 < handleOrder:9 (10), file /w/app.ts
  const st = ["", "handleOrder", "priceOrder", "tax", "fib", "/w/app.ts"]
  const at = (id, f, line) => field(4, msg(field(1, id), field(4, msg(field(1, f), field(2, line)))))
  const bun = Buffer.from(msg(
    sample([3, 2, 1], 30), sample([4, 1], 10),
    ...[1, 2, 3, 4].map((i) => field(5, msg(field(1, i), field(2, i), field(4, 5)))),
    at(1, 1, 9), at(2, 2, 5), at(3, 3, 4), at(4, 4, 6),
    ...st.map((s) => field(6, str(s))),
  ))
  const fake = (types, sdk, ruby = false) => ({
    labelValues: async () => ({ container_id: ["ccc"], version: [], container: ["app"], sdk_version: ruby ? [] : ["0.1.0"] }), // -ruby-cpu series carry no sdk_version
    types: async () => types.map((name) => ({ name })),
    profile: async (q) => q.startsWith(JS_CPU) && sdk ? fnTotals(bun) : q.startsWith(CPU) ? { total: 100, fns: { el0_svc: 100 } } : { total: 0, fns: {} },
  })
  const A = await collect(fake(["parca_agent", "prioby_cpu"], true), "^app$", null, [0, 1])
  assert.equal(A.side.jsCpu, true); assert.equal(A.side.cpuFrom, "bun-sdk"); assert.equal(A.queries.cpu, `${JS_CPU}{container_id=~"ccc"}`)
  assert.equal((await collect(fake(["parca_agent", "prioby_cpu"], true, true), "^app$", null, [0, 1])).side.cpuFrom, "ruby-collector")
  assert.equal(A.cpu.total, 40); assert.deepEqual({ ...A.cpu.fns }, { handleOrder: 40, priceOrder: 30, tax: 30, fib: 10 }); assert.equal(A.cpu.files.tax, "/w/app.ts")
  const tax = neighbours(parseProfile(bun), "tax")
  assert.equal(tax.file, "/w/app.ts"); assert.deepEqual(tax.lines, [[4, 30]]); assert.deepEqual(tax.callers, [["priceOrder", 30]])
  // a Node or Go app: no prioby_cpu type at all, or the type is there (a Bun app elsewhere) but not for this app
  for (const p of [fake(["parca_agent"], false), fake(["parca_agent", "prioby_cpu"], false)]) {
    const B = await collect(p, "^app$", null, [0, 1])
    assert.equal(B.side.jsCpu, false); assert.equal(B.queries.cpu, `${CPU}{container=~"^app$"}`); assert.deepEqual({ ...B.cpu.fns }, { el0_svc: 100 })
  }
  // an SDK build against one without: both sides on the agent's CPU, so the rows and the gate compare one measure
  const [X, Y] = await Promise.all([collect(fake(["parca_agent", "prioby_cpu"], true), "^app$", null, [0, 1]), collect(fake(["parca_agent"], false), "^app$", null, [0, 1])])
  const mixed = compare(X, Y, { failOver: 20 })
  assert.equal(mixed.sides.a.jsCpu, false); assert.equal(X.queries.cpu, `${CPU}{container=~"^app$"}`)
  assert.deepEqual(mixed.cpuTotalNs, { a: 100, b: 100 }); assert.deepEqual(mixed.cpu.map((r) => [r.fn, r.a.share, r.b.share]), [["el0_svc", 1, 1]])
})

// a profile from stacks written root first: [[[name, file, line], ...], value]; a frame [address] has no name
function profileOf(stacks) {
  const strs = [""], id = (x) => (strs.indexOf(x) + 1 || strs.push(x)) - 1, out = []
  let n = 0
  for (const [stack, v] of stacks) {
    const locs = stack.map(([name, file = "", line = 0]) => {
      const l = ++n
      if (typeof name === "number") out.push(field(4, msg(field(1, l), field(3, name))))
      else out.push(field(5, msg(field(1, l), field(2, id(name)), ...(file ? [field(4, id(file))] : []))), field(4, msg(field(1, l), field(4, msg(field(1, l), field(2, line))))))
      return l
    })
    out.push(sample(locs.reverse(), v))
  }
  return Buffer.from(msg(...out, ...strs.map((x) => field(6, str(x)))))
}

test("every frame of a stack is kept, same-named neighbours too; generic names keyed with their file", () => {
  const b = profileOf([
    [[["get", "/w/cached.ts", 8], ["get", "/w/cached.ts", 20], ["fib", "/w/app.ts", 6], ["fib", "/w/app.ts", 6]], 5], // two classes' get
    [[["<anonymous>", "/app/src/http/request-id.ts", 4], ["<anonymous>", "/app/src/http/request-id.ts", 9]], 2], // two closures
    [[["<anonymous>", "/app/node_modules/drizzle/session.js", 3]], 1],
    [[["<anonymous>", "/$bunfs/root/shop", 3], ["price", "/$bunfs/root/shop", 9]], 1], // compiled with bun build --compile
  ])
  const names = parseProfile(b).map((s) => s.frames.map((f) => f.fn).reverse().join(" > "))
  assert.deepEqual(names, ["get > get > fib > fib", "<anonymous> (src/http/request-id.ts) > <anonymous> (src/http/request-id.ts)", "<anonymous> (node_modules/drizzle/session.js)", "<anonymous> ($bunfs/root/shop) > price"])
  assert.deepEqual(["/$bunfs/root/shop", "/w/app.ts", "/app/node_modules/pg/client.js"].map((f) => OWN_FILES.test("price", f)), [true, true, false])
  assert.equal(fnTotals(b).fns["<anonymous> (node_modules/drizzle/session.js)"], 1)
  const c = profileOf([[[["fetch", ""], ['router.get("/", ...)', "/w/routes/orders.ts", 4]], 5], [[["fetch", "/w/server.ts", 9], ["GET /orders/:id", "/w/server.ts", 3], ["quote", "/w/server.ts", 2]], 3], [[["printf(char const*, ...)", "io.cc", 3]], 1]])
  assert.deepEqual(parseProfile(c).map((s) => s.frames.map((f) => f.fn).reverse().join(" > ")), ['fetch > router.get("/", ...) (w/routes/orders.ts)', "fetch (w/server.ts) > GET /orders/:id > quote", "printf(char const*, ...)"])
})

test("functions called toString or constructor are counted like any other, also when a side has no data", () => {
  const t = fnTotals(profileOf([[[["toString", "/w/id.ts", 2]], 5], [[["constructor", "/w/id.ts", 1], ["toString", "/w/id.ts", 2]], 2]]))
  assert.deepEqual({ ...t.fns }, { toString: 7, constructor: 2 }); assert.equal(t.files.valueOf, undefined)
  const side = (cpu) => ({ side: { jsCpu: false }, cpu, calls: fnTotals(null), memory: {}, waits: Object.fromEntries(WAITS.map(([t]) => [t, { wait: fnTotals(null), calls: fnTotals(null) }])) })
  assert.deepEqual(compare(side(t), side(fnTotals(null))).cpu.map((r) => [r.fn, r.a.ns, r.b.ns]), [["toString", 7, 0], ["constructor", 2, 0]])
})

test("neighbours: the file with the most time, and only its lines", () => {
  const n = neighbours(parseProfile(profileOf([[[["main", "/w/a.ts", 1], ["list", "/w/orders.ts", 3]], 2], [[["main", "/w/a.ts", 1], ["list", "/w/users.ts", 13]], 5]])), "list")
  assert.deepEqual([n.total, n.file, n.lines, n.callers], [7, "/w/users.ts", [[13, 5]], [["main", 7]]])
  assert.deepEqual([neighbours([], "x").file, neighbours([], "x").lines], ["", []])
})

test("--fn and --match take a callback's name as the page shows it, and say when they match nothing", () => {
  assert.deepEqual(fnNames('app.get("/orders", ...) (src/server.ts), main.list,Promise.all(map(...)) in all'), ['app.get("/orders", ...) (src/server.ts)', "main.list", "Promise.all(map(...)) in all"])
  const name = 'app.get("/orders", ...) (src/server.ts)', X = sideOf({ [name]: 10 }, {}, { "main.db": [3, 1] })
  for (const [s, fn, want] of [[name, name, true], ["$save", "$save", true], ["^main\\.", "main.db", true], ["^main\\.", "x.main.db", false], ["$save", "save", false]]) assert.equal(matcher(s).test(fn), want, s)
  assert.equal(noData([X, X], { fns: [name, "main.db"] }), null)
  assert.match(noData([X, X], { fns: [name, "nope", "toString"] }), /^--fn: no data on either side for nope, toString$/)
  assert.equal(noData([X, X], { match: matcher(name) }), null); assert.match(noData([X, X], { match: matcher("nope") }), /^--match: no function matches nope$/)
})

test("compare: placeholders and unnamed stacks are reported apart, not ranked; idle kinds never gated", () => {
  const net = profileOf([[[["main.get", "main.go"], ["[not unwound]"]], 30], [[[0x10], [0x20]], 60], [[["main.get", "main.go"]], 10]])
  const side = (k) => {
    const w = fnTotals(net), c = { total: 0, fns: { "main.get": 20, "[not unwound]": 20 } }, none = { total: 0, fns: {} }
    const slow = { total: 1e9 * k, fns: { "main.wait": 1e9 * k } }, slowCalls = { total: 20, fns: { "main.wait": 20 } }
    return { side: { jsCpu: false }, cpu: none, calls: none, memory: {}, waits: Object.fromEntries(WAITS.map(([t], i) => [t, i === 0 ? { wait: w, calls: c } : t.startsWith("Waiting for gRPC stream") ? { wait: slow, calls: slowCalls } : { wait: none, calls: none }])) }
  }
  const out = compare(side(1), side(3), { failOver: 20 })
  const title = WAITS[0][0]
  assert.deepEqual(out.waits[title].map((r) => r.fn), ["main.get"])
  assert.deepEqual(out.unnamed[title].a, { total: 100, unnamed: 60, runtime: 0, notUnwound: 30 })
  assert.deepEqual(out.regressions, []) // the stream wait tripled: idle time, not judged
})

test("libc frames (no line info) are never rows; a stack named only by them is counted as runtime", () => {
  // DNS from Bun: getaddrinfo > __res_context_send under an address; a Go call through libc recv keeps its Go row
  const b = profileOf([
    [[[0x3100947], ["getaddrinfo", "?"], ["__res_context_send", "?"], [0x10bfd7]], 40],
    [[["main.get", "main.go"], ["recv", "?"]], 10],
    [[["pg_main", "?"], ["epoll_wait"]], 5], // a C app's own function with no line info stays a row
  ])
  const t = fnTotals(b)
  assert.deepEqual({ ...t.fns }, { "main.get": 10, pg_main: 5 })
  assert.equal(t.runtime, 40); assert.equal(t.unnamed, 0)
})

// one side for compare(): CPU {fn: samples} (19 Hz), CPU calls {fn: n}, network waits {fn: [calls, ms per call]}
const sideOf = (cpu, cpuCalls, net) => {
  const none = { total: 0, fns: {} }, fns = Object.fromEntries(Object.entries(cpu).map(([f, n]) => [f, n * SAMPLE_NS]))
  const w = { total: 0, fns: Object.fromEntries(Object.entries(net).map(([f, [c, ms]]) => [f, c * ms * 1e6])) }, c = { total: 0, fns: Object.fromEntries(Object.entries(net).map(([f, [c]]) => [f, c])) }
  return { side: { jsCpu: false }, cpu: { total: Object.entries(fns).reduce((t, [f, v]) => t + (f.endsWith("-fm") ? 0 : v), 0), fns }, calls: { total: 0, fns: cpuCalls }, memory: {},
    waits: Object.fromEntries(WAITS.map(([t], i) => [t, i === 0 ? { wait: w, calls: c } : { wait: none, calls: none }])) }
}

test("gate: every function is judged, not only the rows shown; noise is listed apart; Go -fm rows dropped", () => {
  // main.big: 50% → 55% of the CPU, main.big-fm its wrapper; main.perCall: CPU per call doubled, not among the rows shown
  const A = sideOf({ "main.big": 2000, "main.big-fm": 2000, "main.perCall": 400, rest: 1600 }, { "main.perCall": 100 },
    { "main.db": [100, 0.4], "main.slow": [400, 5], "main.rare": [5, 1], "main.few": [12, 4] })
  const B = sideOf({ "main.big": 2200, "main.big-fm": 2200, "main.perCall": 400, rest: 1400 }, { "main.perCall": 50 },
    { "main.db": [100, 0.9], "main.slow": [400, 9], "main.rare": [5, 50], "main.few": [13, 10] })
  const out = compare(A, B, { failOver: 25, top: 1 })
  assert.deepEqual(out.cpu.map((r) => r.fn), ["main.big"])
  assert.deepEqual(out.waits[WAITS[0][0]].map((r) => r.fn), ["main.slow"])
  assert.deepEqual(out.regressions.sort(), [
    "main.perCall: CPU 210.53 → 421.05 ms per call",
    "main.slow: waits on the database and other services (network) 5.00 → 9.00 ms per call",
  ]) // main.rare: 5 calls a side, not judged
  assert.deepEqual(out.noise.sort(), [
    "main.db: waits on the database and other services (network) 0.40 → 0.90 ms per call (less than 1 ms more per call)",
    "main.few: waits on the database and other services (network) 4.00 → 10.00 ms per call (12 → 13 calls, too few to tell)",
  ])
  assert.equal(out.waits[WAITS[0][0]][0].gate, "slower")
})

test("gate: a CPU share that rose from 9 to 15 samples is noise; 2,000 to 4,000 is not", () => {
  const few = compare(sideOf({ f: 9, g: 100 }, {}, {}), sideOf({ f: 15, g: 100 }, {}, {}), { failOver: 25 })
  assert.deepEqual(few.regressions, []); assert.match(few.noise[0], /^f: .*\(9 → 15 CPU samples, too few to tell\)$/)
  const many = compare(sideOf({ f: 2000, g: 8000 }, {}, {}), sideOf({ f: 4000, g: 8000 }, {}, {}), { failOver: 25 })
  assert.deepEqual(many.regressions, ["f: share of the app's CPU 20.0% → 33.3%"])
})

test("gate: disk flush time per call follows the disk, not the code: noise, never a failure", () => {
  const disk = (ms) => { const X = sideOf({}, {}, {}), t = WAITS[1][0]; assert.equal(t, "Disk flushes (fsync)"); X.waits[t] = { wait: { total: 0, fns: { "main.save": 2400 * ms * 1e6 } }, calls: { total: 0, fns: { "main.save": 2400 } } }; return X }
  const out = compare(disk(2.21), disk(4.01), { failOver: 25 })
  assert.deepEqual(out.regressions, []); assert.match(out.noise[0], /^main\.save: disk flushes .*follows the host's disk/)
})

test("command line: unknown options, a bad --fail-over or --top are errors, never a silent pass", () => {
  const base = ["--container", "shop", "--a", "version=1", "--b", "version=2"]
  assert.equal(parseArgs([...base, "--fail-over", "25"])["fail-over"], 25)
  assert.equal(parseArgs([...base, "--fail-over=25%"])["fail-over"], 25)
  assert.equal(parseArgs([...base, "--namespace", "prod"]).namespace, "prod")
  assert.equal(parseArgs([...base, "--match", "-fm$"]).match, "-fm$")
  for (const [bad, msg] of [[["--failover", "25"], /unknown option --failover/], [["--fail-over", "25 %"], /want a percentage/], [["--fail-over", ""], /want a percentage/],
    [["--fail-over", "x"], /want a percentage/], [["--top", "x"], /want a number/], [["--fail-over"], /needs a value/], [["--fail-over", "--top", "5"], /needs a value/], [["stray"], /unknown option stray/]])
    assert.throws(() => parseArgs([...base, ...bad]), msg, bad.join(" "))
  assert.throws(() => parseArgs(["--a", "version=1", "--b", "version=2"]), /--container is required/)
})
