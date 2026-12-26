// node --test tools/compare/compare.test.mjs : the pprof decoder, the per-function totals, the flame tree, callers, and
// the gate on builds that are known to be slower, or not.
import { test } from "node:test"
import assert from "node:assert/strict"
import { gzipSync } from "node:zlib"
import { createServer } from "node:http"
import { execFile, spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { fnTotals, parseProfile, flameTree, neighbours, collect, compare, compareApp, report, cut, parcaClient, parseArgs, fnNames, matcher, noData, CPU, JS_CPU, WAITS, OWN, NATIVE, OWN_FILES, FOR_WORK, PROBE } from "./compare.mjs"
import { FakeParca, profileOf, field, msg, packed, sample, str } from "./fake-parca.mjs"

// strings: 0 "", 1 main, 2 handle, 3 score (inlined into handle), 4 query, 5 shop.go
const strings = ["", "main", "handle", "score", "query", "shop.go"]
const fn = (id, name) => field(5, msg(field(1, id), field(2, name), field(4, 5)))
const loc = (id, ...fids) => field(4, msg(field(1, id), ...fids.map((f) => field(4, msg(field(1, f), field(2, 10 * f))))))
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

test("bare leaves out the leaf frames with no file and no address, the kernel's up to v1.2.1", () => {
  // strings: 1 tcp_sendmsg (no file), 2 listProducts (shop.go); a stack of such frames only keeps them
  const st = ["", "tcp_sendmsg", "listProducts", "shop.go"]
  const k = Buffer.from(msg(
    sample([1, 2], 30), sample([1], 5),
    field(5, msg(field(1, 1), field(2, 1))), field(5, msg(field(1, 2), field(2, 2), field(4, 3))),
    field(4, msg(field(1, 1), field(4, msg(field(1, 1))))), field(4, msg(field(1, 2), field(4, msg(field(1, 2))))),
    ...st.map((s) => field(6, str(s))),
  ))
  assert.deepEqual({ ...fnTotals(k).fns }, { tcp_sendmsg: 35, listProducts: 30 })
  assert.deepEqual({ ...fnTotals(k, { skipKernel: true }).fns }, { tcp_sendmsg: 35, listProducts: 30 }) // CPU: a C function of the program can have no file
  assert.deepEqual({ ...fnTotals(k, { skipKernel: true, bare: true }).fns }, { tcp_sendmsg: 5, listProducts: 30 })
})

test("the collector's names: kernel functions have the file vmlinux; [libc.so.6] is native code with no name", () => {
  const st = ["", "tcp_sendmsg", "vmlinux", "[libc.so.6]", "?", "listProducts", "shop.go", "[not unwound]"]
  const one = (id, name, file) => [field(5, msg(field(1, id), field(2, name), ...(file ? [field(4, file)] : []))), field(4, msg(field(1, id), field(4, msg(field(1, id)))))]
  const k = Buffer.from(msg(sample([1, 2, 3], 30), sample([1, 2], 7), sample([1], 3), sample([4], 2),
    ...one(1, 1, 2), ...one(2, 3, 4), ...one(3, 5, 6), ...one(4, 7), ...st.map((s) => field(6, str(s)))))
  for (const bare of [false, true]) {
    const t = fnTotals(k, { skipKernel: true, bare })
    assert.deepEqual({ ...t.fns }, { listProducts: 30, "[not unwound]": 2 })
    assert.equal(t.unnamed, 10) // also the stack of the kernel alone
  }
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

test("flame tree: what is under a node too small to draw is never opened, so a profile of many small stacks fits in the page's memory", () => {
  const deep = [{ get fn() { throw new Error("opened") } }, { fn: "small", file: "" }]
  assert.deepEqual(flameTree([{ value: 1e6, frames: [{ fn: "big", file: "" }] }, { value: 1, frames: deep }]).c.map((c) => [c.n, c.v]), [["big", 1e6], ["1 more under 0.1%", 1]])
})

test("callers and callees: each sample once, recursion not double counted", () => {
  const n = neighbours(parseProfile(p), "handle")
  assert.equal(n.total, 7e10 + 100)
  assert.deepEqual(n.callers, [["main", 7e10 + 100]])
  assert.deepEqual(n.callees, [["score", 7e10 + 100]]) // innermost handle calls score (inlined) in both samples
  assert.equal(n.file, "shop.go")
  assert.deepEqual(neighbours(parseProfile(p), "query").callees, [["(itself)", 7e10]])
  // code without a name (Alpine's C library, a stripped one) is no step: what it calls is, and the kernel under it is not
  const musl = ["[ld-musl-aarch64.so.1]", "?"], c = (f) => [f, "/src/a.c", 1], kernel = ["el0t_64_sync", "vmlinux"]
  const alpine = parseProfile(profileOf([[[musl, c("main"), c("sort"), musl, musl, c("less")], 3], [[musl, c("main"), c("sort"), musl, kernel], 2]])), sort = neighbours(alpine, "sort")
  assert.deepEqual([sort.callers, sort.callees, neighbours(alpine, "less").callers, neighbours(alpine, "main").callers], [[["main", 5]], [["less", 3], ["(itself)", 2]], [["sort", 3]], [["(root)", 5]]])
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
    series: async () => [{ labels: { container_id: "ccc", container: "app" }, points: [[0, 1]], last: 0 }],
    labelValues: async () => ({ sdk_version: ruby ? [] : ["0.1.0"] }), // -ruby-cpu series carry no sdk_version
    types: async () => types.map((name) => ({ name })),
    profile: async (q) => q.startsWith(JS_CPU) && sdk ? fnTotals(bun) : q.startsWith(CPU) ? { total: 100, fns: { el0_svc: 100 } } : { total: 0, fns: {} },
  })
  const A = await collect(fake(["parca_agent", "prioby_cpu"], true), "app", null, [0, 1])
  assert.equal(A.side.jsCpu, true); assert.equal(A.side.cpuFrom, "bun-sdk"); assert.equal(A.queries.cpu, `${JS_CPU}{container_id=~"^(?:ccc)$"}`)
  assert.equal((await collect(fake(["parca_agent", "prioby_cpu"], true, true), "app", null, [0, 1])).side.cpuFrom, "ruby-collector")
  assert.equal(A.cpu.total, 40); assert.deepEqual({ ...A.cpu.fns }, { handleOrder: 40, priceOrder: 30, tax: 30, fib: 10 }); assert.equal(A.cpu.files.tax, "/w/app.ts")
  const tax = neighbours(parseProfile(bun), "tax")
  assert.equal(tax.file, "/w/app.ts"); assert.deepEqual(tax.lines, [[4, 30]]); assert.deepEqual(tax.callers, [["priceOrder", 30]])
  // a Node or Go app: no prioby_cpu type at all, or the type is there (a Bun app elsewhere) but not for this app
  for (const p of [fake(["parca_agent"], false), fake(["parca_agent", "prioby_cpu"], false)]) {
    const B = await collect(p, "app", null, [0, 1])
    assert.equal(B.side.jsCpu, false); assert.equal(B.queries.cpu, `${CPU}{container="app"}`); assert.deepEqual({ ...B.cpu.fns }, { el0_svc: 100 })
  }
  // an SDK build against one without: both sides on the agent's CPU, so the rows and the gate compare one measure
  const [X, Y] = await Promise.all([collect(fake(["parca_agent", "prioby_cpu"], true), "app", null, [0, 1]), collect(fake(["parca_agent"], false), "app", null, [0, 1])])
  const mixed = compare(X, Y)
  assert.equal(mixed.sides.a.jsCpu, false); assert.equal(X.queries.cpu, `${CPU}{container="app"}`)
  assert.deepEqual(mixed.cpuTotalNs, { a: 100, b: 100 }); assert.deepEqual(mixed.cpu.map((r) => [r.fn, r.a.share, r.b.share]), [["el0_svc", 1, 1]])
})

test("every frame of a stack is kept, same-named neighbours too; generic names keyed with their file", () => {
  const b = profileOf([
    [[["get", "/w/cached.ts", 8], ["get", "/w/cached.ts", 20], ["fib", "/w/app.ts", 6], ["fib", "/w/app.ts", 6]], 5], // two classes' get
    [[["<anonymous>", "/app/src/http/request-id.ts", 4], ["<anonymous>", "/app/src/http/request-id.ts", 9]], 2], // two closures
    [[["inside withRequestId", "/app/src/http/request-id.ts", 4]], 1],
    [[["<anonymous>", "/app/node_modules/drizzle/session.js", 3]], 1],
    [[["<anonymous>", "/$bunfs/root/shop", 3], ["price", "/$bunfs/root/shop", 9]], 1], // compiled with bun build --compile
  ])
  const names = parseProfile(b).map((s) => s.frames.map((f) => f.fn).reverse().join(" > "))
  assert.deepEqual(names, ["get > get > fib > fib", "<anonymous> (src/http/request-id.ts) > <anonymous> (src/http/request-id.ts)", "inside withRequestId (src/http/request-id.ts)", "<anonymous> (node_modules/drizzle/session.js)", "<anonymous> ($bunfs/root/shop) > price"])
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
  const name = 'app.get("/orders", ...) (src/server.ts)', none = fnTotals(null), X = { cpu: { fns: { [name]: 10 } }, calls: none, memory: {}, waits: { net: { wait: { fns: { "main.db": 3 } }, calls: none } } }
  for (const [s, fn, want] of [[name, name, true], ["$save", "$save", true], ["^main\\.", "main.db", true], ["^main\\.", "x.main.db", false], ["$save", "save", false]]) assert.equal(matcher(s).test(fn), want, s)
  assert.equal(noData([X, X], { fns: [name, "main.db"] }), null)
  assert.match(noData([X, X], { fns: [name, "nope", "toString"] }), /^no data on either side for nope, toString$/)
  assert.equal(noData([X, X], { match: matcher(name) }), null); assert.match(noData([X, X], { match: matcher("nope") }), /^no function on either side matches 'nope'$/)
})

test("compare: placeholders and unnamed stacks are reported apart, not ranked", () => {
  const net = profileOf([[[["main.get", "main.go"], ["[not unwound]"]], 30], [[[0x10], [0x20]], 60], [[["main.get", "main.go"]], 10]])
  const none = fnTotals(null), title = WAITS[0][0], X = { side: { jsCpu: false }, cpu: none, calls: none, memory: {}, waits: Object.fromEntries(WAITS.map(([t]) => [t, { wait: t === title ? fnTotals(net) : none, calls: t === title ? { total: 40, fns: { "main.get": 20, "[not unwound]": 20 } } : none }])) }
  const out = compare(X, X)
  assert.deepEqual(out.waits[title].map((r) => r.fn), ["main.get"])
  assert.deepEqual(out.unnamed[title].a, { total: 100, unnamed: 60, runtime: 0, runc: 0, notUnwound: 30 })
})

test("libc frames (no line info) and runc are never rows; a stack named only by them is counted apart", () => {
  // DNS from Bun: getaddrinfo > __res_context_send under an address; a Go call through libc recv keeps its Go row
  const b = profileOf([
    [[[0x3100947], ["getaddrinfo", "?"], ["__res_context_send", "?"], [0x10bfd7]], 40],
    [[["main.get", "main.go"], ["recv", "?"]], 10],
    [[["pg_main", "?"], ["epoll_wait"]], 5], // a C app's own function with no line info stays a row
    [[["main.get", "main.go"], ["?", "encoding/binary/binary.go", 117]], 7], [[["?", "?"]], 3], // Parca's name for one it could not name
    [[["[runc]", "?"]], 6], // a health check starts
  ])
  const t = fnTotals(b)
  assert.deepEqual({ ...t.fns }, { "main.get": 17, pg_main: 5 })
  assert.equal(t.runtime, 40); assert.equal(t.unnamed, 3); assert.equal(t.runc, 6)
})

// --- the gate, on two sides of ten minutes that Parca holds; every function changes by what its test says, no more
const GO = "/usr/local/go/src/", A0 = 1.7e12, B0 = A0 + 36e5, MIN = 6e4
const lib = { sql: ["database/sql.(*DB).QueryContext", GO + "database/sql/sql.go", 1700], read: ["internal/poll.(*FD).Read", GO + "internal/poll/fd_unix.go", 165], serve: ["net/http.(*conn).serve", GO + "net/http/server.go", 2102] }
const own = (...fns) => [lib.serve, ...fns.map((f) => [f, "/src/app/shop.go", 42])], db = (...fns) => [...own(...fns), lib.sql, lib.read]
const NETWORK = [[db("main.handle", "main.getUser"), 100, 5], [db("main.handle", "main.getOrders"), 100, 8], [db("main.list", "main.search"), 60, 12, { dport: "9200" }]]
const CPUS = [[own("main.handle", "main.render"), 30], [own("main.list"), 20], [own("main.handle"), 10]]
const LOOP = [["main.refresh", "/src/app/shop.go", 9], lib.sql, lib.read], SAME = { cpu: CPUS, net: NETWORK }, times = (k) => ({ cpu: CPUS.map(([s, n]) => [s, n * k]), net: NETWORK.map(([s, n, ...r]) => [s, n * k, ...r]) }) // times: k times the traffic
const slowUser = (ms) => ({ ...SAME, net: [[db("main.handle", "main.getUser"), 100, ms], ...NETWORK.slice(1)] })
// a client of a Parca in memory
async function through(parca, f) {
  const real = globalThis.fetch
  globalThis.fetch = async (url) => { const [status, headers, body] = parca.answer(new URL(url)); return new Response(body, { status, headers }) }
  try { return await f(parcaClient("http://parca")) } finally { globalThis.fetch = real }
}
const WINDOWS = { a: { range: [A0, A0 + 10 * MIN - 1] }, b: { range: [B0, B0 + 10 * MIN - 1] } }
const gated = (a, b, opts = {}, also = () => {}) => { const p = new FakeParca().side({ from: A0, ...a }).side({ from: B0, ...b }); also(p); return through(p, (c) => compareApp(c, { container: "shop", ...WINDOWS, ...opts })) }
const named = (out) => out.gate.slower.map((c) => c.fn)

test("cut: parts of the same amount of work; a stretch without calls is no part of its own", () => {
  const at = (n, v, from = 0) => Array.from({ length: n }, (_, i) => [from + i * 1e4, v])
  assert.deepEqual(cut(at(20, 5), 10).map(([a, b]) => (b + 1 - a) / 1e4), Array(10).fill(2))
  const idle = cut([...at(12, 100), ...at(6, 1, 36e5)], 10) // two minutes of load, then six calls an hour later
  assert.equal(idle.length, 10); assert.ok(idle.filter(([, b]) => b < 12e4).length >= 9)
  assert.deepEqual(cut([], 10), [])
})

test("gate: an unchanged build passes, whatever its traffic; a build that only got faster too", async () => {
  for (const [what, a, b] of [["the same", SAME, SAME], ["half the traffic", SAME, times(0.5)], ["three times the traffic", SAME, times(3)], ["faster", slowUser(25), SAME],
    // main.render halved: the share of all the others rises, their CPU does not
    ["less CPU", { ...SAME, cpu: [[own("main.render"), 200], [own("main.list"), 20]] }, { ...SAME, cpu: [[own("main.render"), 20], [own("main.list"), 20]] }],
    // a loop that runs the same with a fifth of the traffic takes five times the CPU per call
    ["a background loop", { ...SAME, cpu: [[own("main.render"), 100], [own("main.loop"), 6]] }, { ...times(0.2), cpu: [[own("main.render"), 20], [own("main.loop"), 6]] }],
    ["a background loop that makes calls", { ...SAME, net: [[LOOP, 10, 8], ...NETWORK] }, { ...times(0.2), net: [[LOOP, 10, 8], ...times(0.2).net] }],
    // the fast calls of main.handle went away: its average call takes longer, none of its calls does
    ["fewer cache calls", { ...SAME, net: [[db("main.handle", "main.cached"), 900, 1, { dport: "6379" }], ...NETWORK] }, SAME],
    // an N+1 that was fixed: fewer and longer calls, less time
    ["an N+1 fixed", { ...SAME, net: [[db("main.handle", "main.items"), 1000, 1], ...NETWORK] }, { ...SAME, net: [[db("main.handle", "main.items"), 10, 20], ...NETWORK] }],
    // a pool's idle threads wait for a lock all the time: per wait longer with less traffic, in total the same
    ["an idle pool", { ...SAME, lock: [[own("main.worker"), 250, 40]] }, { ...times(0.2), lock: [[own("main.worker"), 50, 200]] }],
    // a worker that waits for jobs waits longer with fewer jobs, by its library's name or by the SDK's operation
    ["a queue", { ...SAME, net: [[[["work", "/app/worker.py", 9], ["blpop", "/usr/lib/python3/site-packages/redis/client.py", 80]], 100, 20, { dport: "6379" }], ...NETWORK] }, { ...times(0.2), net: [[[["work", "/app/worker.py", 9], ["blpop", "/usr/lib/python3/site-packages/redis/client.py", 80]], 20, 450, { dport: "6379" }], ...times(0.2).net] }],
    ["a queue, SDK", { ...SAME, async: [[own("main.work"), 100, 20, { kind: "db", operation: "BLPOP" }]] }, { ...times(0.2), async: [[own("main.work"), 20, 450, { kind: "db", operation: "BLPOP" }]] }]]) {
    const { gate } = await gated(a, b)
    assert.deepEqual([gate.result, gate.slower.map((c) => c.text)], ["pass", []], what); assert.ok(gate.functions >= 3, what)
  }
})

test("gate: a few very slow calls, or some slow minutes, fail nothing: slower is nearly every part", async () => {
  const stall = (p) => p.side({ from: B0 + 3 * MIN, n: 1, net: [[db("main.handle", "main.getUser"), 5, 5000]] })
  assert.equal((await gated(SAME, SAME, {}, stall)).gate.result, "pass")
  const slow = (m) => (p) => { p.data = p.data.filter((x) => x.t < B0 + 3 * MIN || x.t >= B0 + (3 + m) * MIN); p.side({ from: B0 + 3 * MIN, n: 6 * m, ...slowUser(80) }) }
  for (const m of [1, 6]) assert.equal((await gated(SAME, SAME, {}, slow(m))).gate.result, "pass", `${m} of 10 minutes`)
  const burst = (p) => p.side({ from: B0 + 3 * MIN, n: 3, cpu: [[own("main.render"), 900]] })
  assert.equal((await gated(SAME, SAME, {}, burst)).gate.result, "pass")
})

test("gate: a window may start and end at any moment, also inside one of the 10 seconds that Prioby writes", async () => {
  for (const [from, to] of [[0, -1], [1, 0], [0, 7000], [-7000, -9999], [12345, 54321], [9999, 10001]]) {
    const range = (t) => ({ range: [t + from, t + 8 * MIN + to] })
    assert.deepEqual(named(await gated(SAME, slowUser(25), { a: range(A0), b: range(B0) })), ["main.getUser"], `${from} ${to}`)
  }
})

test("gate: the slower function is named, by the app's own code, with what changed and where", async () => {
  const out = await gated(SAME, slowUser(25))
  assert.deepEqual(named(out), ["main.getUser"]); assert.deepEqual(out.regressions, ["main.getUser: a network call to :5432 takes 25 ms, was 5.0 ms (5.0 times)"])
  const [c] = out.gate.slower
  assert.equal(c.at, "src/app/shop.go:42"); assert.equal(c.by, "main.handle"); assert.deepEqual(c.parts, [10, 10])
  // the rows are the app's own code; the gate's mark and the change are on them, on its caller too
  const rows = Object.fromEntries(out.waits[WAITS[0][0]].map((r) => [r.fn, r]))
  assert.deepEqual(Object.keys(rows).sort(), ["main.getOrders", "main.getUser", "main.handle", "main.list", "main.search"])
  assert.equal(rows["main.getUser"].gate, "slower"); assert.ok(Math.abs(rows["main.getUser"].ratio - 5) < 0.1); assert.equal(rows["main.handle"].gate, "slower"); assert.equal(rows["main.search"].gate, undefined)
  // 20% is not 25%, and with half or twice the traffic it is still the same function
  assert.equal((await gated(SAME, slowUser(6))).gate.result, "pass")
  for (const k of [0.5, 2]) assert.deepEqual(named(await gated(SAME, { ...times(k), net: [[db("main.handle", "main.getUser"), 100 * k, 25], ...times(k).net.slice(1)] })), ["main.getUser"])
  // every function is judged, not only the rows shown
  assert.deepEqual(named(await gated(SAME, slowUser(25), { top: 1 })), ["main.getUser"])
})

test("gate: ten times the calls of one function are no traffic when the app's CPU stayed", async () => {
  // three paths of calls, no two alike: the middle one is no measure
  const site = (n) => ({ cpu: [[own("main.render"), 60]], net: [[db("main.load", "main.items"), 100, 40], [db("main.load", "main.price"), n, 3], [[lib.sql, lib.read], n / 4, 1]] })
  assert.deepEqual((await gated(site(100), site(1000))).regressions, ["main.price: 10 times the network calls to :5432 for the same work"])
})

test("gate: what got faster is judged like what got slower, and marked in its row", async () => {
  const items = (n, ms) => ({ ...SAME, net: [[db("main.handle", "main.items"), n, ms], ...NETWORK] })
  const quick = await gated(slowUser(25), SAME), row = quick.waits[WAITS[0][0]].find((r) => r.fn === "main.getUser")
  assert.deepEqual(quick.gate.faster.map((x) => [x.fn, x.how, Math.round(x.ratio)]), [["main.getUser", "time", 5]]); assert.equal(row.faster.how, "time"); assert.equal(row.gate, undefined)
  assert.deepEqual((await gated(items(1000, 1), items(10, 1))).gate.faster.map((x) => [x.fn, x.how]), [["main.items", "calls"]])
  assert.deepEqual((await gated(SAME, times(0.5))).gate.faster, []); assert.deepEqual((await gated(SAME, slowUser(25))).gate.faster, [])
})

test("gate: more calls for the same work (an N+1), and calls that fail", async () => {
  const items = (n, ms) => ({ ...SAME, net: [[db("main.handle", "main.items"), n, ms], ...NETWORK] })
  assert.deepEqual((await gated(items(10, 20), items(1000, 1))).regressions, ["main.items: 100 times the network calls to :5432 for the same work"])
  const user = [db("main.handle", "main.getUser"), 100, 5], both = await gated({ ...SAME, net: [user, [db("main.handle", "main.items"), 10, 20], ...NETWORK.slice(1)] }, { ...SAME, net: [[user[0], 100, 25], [db("main.handle", "main.items"), 1000, 1], ...NETWORK.slice(1)] })
  assert.deepEqual(both.regressions, ["main.items: 100 times the network calls to :5432 for the same work", "main.getUser: a network call to :5432 takes 25 ms, was 5.0 ms (5.0 times)"])
  // the function with the sharpest rise is named first, also when the handler above it rises by more in all
  const two = (n, m) => ({ ...SAME, net: [[db("main.handle", "main.items"), n, 1], [db("main.handle", "main.prices"), m, 8], ...NETWORK], in: [[own("main.handle"), 10, 300, { route: "GET /", status: "2xx" }]] })
  assert.equal((await gated(two(10, 100), two(300, 300))).regressions[0], "main.items: 30 times the network calls to :5432 per request")
  // which of its calls: the operation that an SDK sends, of several the one that makes most of the rise
  const sdk = (n, more = []) => ({ ...SAME, async: [[own("main.load"), 100, 5, { kind: "db", operation: "SELECT orders" }], [own("main.load"), n, 2, { kind: "db", operation: "SELECT items" }], [own("main.save"), 100, ...more, { kind: "db", operation: "INSERT orders" }]] })
  assert.deepEqual((await gated(sdk(10, [5]), sdk(5000, [25]))).regressions.sort(), ["main.load: 46 times the database calls (mostly SELECT items) for the same work", "main.save: a database call (INSERT orders) takes 25 ms, was 5.0 ms (5.0 times)"])
  const failing = (reply) => ({ ...SAME, net: NETWORK.map(([s, n, , l]) => [s, n, 3e4, { ...l, reply }]) }), out = await gated(SAME, failing("timeout"))
  assert.equal(out.gate.result, "slower"); assert.deepEqual(named(out).sort(), ["main.getOrders", "main.getUser", "main.search"]); assert.match(out.regressions[0], /100% of its calls to :\d+ fail, was 0%/)
})

test("gate: another mix of requests is not slower; an N+1 and more CPU in a busier route are", async () => {
  // GET /orders makes two kinds of calls, GET /search three, GET /price none. sent: the app's code on the stack that sends the answer
  const all = (...f) => own("main.log", ...f), call = (...f) => db("main.log", ...f), sender = { handler: (r) => all(`main.${r}`), router: () => all(), library: () => [lib.serve] }
  const site = (sent, n, { items = 1, render = 1 } = {}) => ({ cpu: [[all("main.orders", "main.render"), n.orders * render], [all("main.search"), n.search / 4], [all("main.price"), n.price]],
    net: [[call("main.orders", "main.getUser"), n.orders, 5], [call("main.orders", "main.items"), n.orders * items, 2], ...["find", "count", "suggest"].map((f) => [call("main.search", `main.${f}`), n.search, 12])],
    in: sent ? Object.entries(n).map(([r, k]) => [sender[sent](r), k, 40, { route: `GET /${r}`, status: "2xx" }]) : [] })
  const before = { orders: 20, search: 100, price: 20 }, after = { orders: 80, search: 60, price: 60 }, told = (...outs) => outs.map((x) => x.gate.notes.join(" ")).join(" ")
  for (const sent of ["handler", "router", "library", null]) {
    const same = await gated(site(sent, before), site(sent, after)); assert.deepEqual([same.gate.result, same.regressions], ["pass", []], `on the stack: ${sent}`)
    const worse = await gated(site(sent, before), site(sent, after, { items: 40, render: 10 })); assert.deepEqual(named(worse).sort(), ["main.items", ...(sent ? ["main.render"] : [])], `on the stack: ${sent}`)
    // what may be the traffic is said: the busier route where nothing ties it to its requests, and without -in the CPU next to an N+1
    const rose = sent !== "handler" && sent != null // without -in, the CPU says how much more traffic there was
    assert.equal(same.gate.rose > 0, rose, `on the stack: ${sent}`); assert.equal(/ judged(; \d rose, which other traffic may explain)?\)\.\n/.exec(report("shop", same))[1] != null, rose)
    if (sent === "handler") assert.doesNotMatch(told(same, worse), /other traffic/)
    else assert.match(told(sent ? same : worse), sent ? /other traffic may explain it: main\.render \(2\.8 times the CPU per request\)/ : /other traffic may explain it: main\.render \(\d+ times the CPU for the same work\)/, `on the stack: ${sent}`)
  }
  // a route with one or three requests on side A, and ten in every window of B: a function that was there once is not 600 times slower
  const some = { orders: 40, search: 100, price: 20 }, rare = (sent, n) => ({ net: [[call("main.report", "main.rows"), 10 * n, 5]], cpu: [[all("main.report", "main.rows"), n]], in: [[sender[sent]("report"), n, 80, { route: "GET /report", status: "2xx" }]] })
  for (const [sent, n] of [["handler", 1], ["handler", 3], ["library", 3]]) {
    const a = site(sent, some), b = rare(sent, 10), also = (p) => { for (let i = 0; i < n; i++) p.side({ from: A0 + (2 + 3 * i) * MIN, n: 1, ...rare(sent, 1) }) }
    const { gate } = await gated(a, { cpu: [...a.cpu, ...b.cpu], net: [...a.net, ...b.net], in: [...a.in, ...b.in] }, {}, also); assert.deepEqual([gate.result, gate.slower.map((c) => `${c.fn}: ${c.text}`)], ["pass", []], `${n} in A, on the stack: ${sent}`)
  }
})

test("gate: CPU for the same work: a function that had most of it already, a new one, a tiny one that grew, all of them", async () => {
  const cpu = (list) => ({ ...SAME, cpu: list }), rest = [own("main.rest"), 100]
  assert.match((await gated(cpu([[own("main.score"), 90], [own("main.rest"), 10]]), cpu([[own("main.score"), 900], [own("main.rest"), 10]]))).regressions[0], /^main\.score: 10 times the CPU for the same work \(99% of the app's CPU, was 90%\)$/) // its share rose by a tenth
  const fresh = await gated(cpu([rest]), cpu([rest, [own("main.newHot"), 200]]))
  assert.match(fresh.regressions[0], /^main\.newHot: new in B, with 67% of the app's CPU/); assert.equal(fresh.cpu.find((r) => r.fn === "main.newHot").ratio, null)
  assert.deepEqual(named(await gated(cpu([rest, [own("main.tiny"), 1]]), cpu([rest, [own("main.tiny"), 200]]))), ["main.tiny"])
  assert.match((await gated(SAME, cpu(CPUS.map(([s, n]) => [s, n * 3])))).regressions[0], /^the whole app: 3\.0 times the CPU for the same work$/)
  // main.rest's share fell to a third, and it uses the same: 1.0 times the CPU for the same work
  assert.ok(Math.abs(fresh.cpu.find((r) => r.fn === "main.rest").ratio - 1) < 0.01)
})

test("gate: a kernel function is never what got slower: the program's function that called it is, or nobody by name", async () => {
  const kernel = [["tcp_sendmsg", "vmlinux", 0], ["el0_svc", "vmlinux", 0]], c = (...fns) => [...kernel, ...fns.map((f) => [f, "?", 0])], cpu = (stack, n) => ({ cpu: [[stack, n], [c("parse_query"), 100]], net: [[c("read_reply"), 200, 5]] })
  assert.deepEqual(named(await gated(cpu(c("send_reply"), 20), cpu(c("send_reply"), 200))), ["send_reply"])
  const bare = await gated(cpu(kernel, 20), cpu(kernel, 200))
  assert.deepEqual(named(bare), ["(no function of yours)"]); assert.ok(bare.cpu.every((r) => r.fn !== "tcp_sendmsg"))
})

test("gate: locks that are held longer; a disk that is slower is not the code", async () => {
  const lock = (ms) => ({ ...SAME, lock: [[own("main.locked"), 100, ms]] }), disk = (ms) => ({ ...SAME, fsync: [[own("main.save"), 100, ms]] })
  assert.deepEqual((await gated(lock(2), lock(20))).regressions, ["main.locked: 10 times the waiting for locks for the same work"])
  const out = await gated(disk(2.2), disk(9))
  assert.equal(out.gate.result, "pass"); assert.match(out.waits["Disk flushes (fsync)"][0].why, /^\+309%, not judged as slower: it follows the host's disk/)
})

test("gate: -in counts requests: an N+1 in the app's only calls, a slower route, errors", async () => {
  const web = (n, ms, status = "2xx") => ({ cpu: CPUS, net: [[db("main.orders"), n, 1]], in: [[own("main.orders"), 10, ms, { route: "GET /orders", status }]] })
  const plain = (n) => ({ cpu: CPUS, net: [[db("main.orders"), n, 1]] })
  const [route, items] = (await gated(web(10, 30), web(1000, 110))).regressions.sort()
  assert.match(route, /^GET \/orders: a request takes 110 ms, was 30 ms \(3\.7 times\)$/); assert.equal(items, "main.orders: 100 times the network calls to :5432 per request")
  assert.match((await gated(web(10, 30), web(10, 30, "5xx"))).regressions[0], /^GET \/orders: 100% of its answers are errors \(5xx\), was 0%$/)
  const same = await gated(web(10, 30), web(10, 30)); assert.deepEqual([same.gate.result, same.gate.functions, same.gate.routes], ["pass", 4, 1]); assert.match(report("shop", same), /\(4 functions and 1 route judged\)\./)
  // the table is per route: Go's server sends the answer when the app's handler has returned, so no function of the app is on that stack
  const sent = (ms) => ({ ...web(10, 1), in: [[[lib.serve], 10, ms, { route: "GET /orders", status: "2xx" }]], lock: [[[lib.serve], 1, 1]] }), md = report("shop", await gated(sent(30), sent(110)))
  assert.ok(md.includes("## Incoming requests\n\n| route | requests (A → B) | time ms (A → B) | ms per request (A → B) |\n|---|---|---|---|\n| ▲ `GET /orders` | 600 → 600 | 180"), md)
  assert.match(md, /\n1\. `GET \/orders`: a request takes 110 ms, was 30 ms \(3\.7 times\)\. Seen in 10 of 10 parts of B\. Next: a route is slower because of its calls or its CPU: /)
  assert.match(md, /\nMeasured, but in none of the functions above: lock waits\.\n\nNo data in either side: disk flushes \(fsync\); (?!.*lock waits)/)
  // without it, nobody can tell an N+1 from more traffic
  const out = await gated(plain(10), plain(1000))
  assert.equal(out.gate.result, "unknown"); assert.match(out.gate.why[0], /^B made 100 times the calls of A for the same CPU, and nothing tells whether that is other traffic/)
})

test("gate: requests in a part of a side only (-in turned on or off, a start, nobody called): the same verdicts, and a note", async () => {
  const shop = (ms, stock = 10, render = 1) => ({ cpu: [[own("main.orders", "main.render"), 30 * render], [own("main.orders"), 10]], net: [[db("main.orders"), 10, ms], [db("main.stock"), stock, 5, { dport: "8080" }]] }), asked = (n) => ({ in: [[own("main.orders"), n, 30, { route: "GET /orders", status: "2xx" }]] })
  for (const [what, off, on, n = 10, len = 60] of [["on after a tenth", [0, 6], [6, 54]], ["on after 0.3", [0, 18], [18, 42]], ["on after half", [0, 30], [30, 30]], ["on after three quarters", [0, 45], [45, 15]], ["off after a quarter", [15, 45], [0, 15]], ["on for the last minute, 10 requests a call", [0, 54], [54, 6], 100], ["70 s, the first 10 off", [0, 1], [1, 6], 20, 7]]) {
    const run = (b) => { const p = new FakeParca(); for (const [[from, k], more] of [[off, {}], [on, asked(n)]]) p.side({ from: A0 + from * 1e4, n: k, ...shop(10), ...more }); return through(p.side({ from: B0, n: len, ...b, ...asked(n) }), (c) => compareApp(c, { container: "shop", a: { range: [A0, A0 + len * 1e4 - 1] }, b: { range: [B0, B0 + len * 1e4 - 1] } })) }
    for (const [change, b, want] of [["same", shop(10), []], ["slower query", shop(16), ["main.orders"]], ["N+1", shop(10, 40), ["main.stock"]], ["CPU", shop(10, 10, 3), ["main.render"]]]) {
      const out = await run(b), told = out.gate.notes.filter((x) => /^(?:Requests were counted in only a part of the work of A|Too few requests were counted in A) \(was -in off/.test(x))
      assert.deepEqual([out.gate.result, named(out), out.gate.why], [want.length ? "slower" : "pass", want, []], `${what}: ${change}`)
      assert.equal(told.length, what === "on after a tenth" || len < 60 ? 0 : 1, `${what}: ${change}`)
    }
  }
  // the CPU of a row is that of the time compared, not of the whole side
  const p = new FakeParca().side({ from: A0, n: 30, ...shop(10) }).side({ from: A0 + 3e5, n: 30, ...shop(10), ...asked(10) }).side({ from: B0, ...shop(10), ...asked(10) })
  const { cpu } = await through(p, (c) => compareApp(c, { container: "shop", ...WINDOWS })), r = cpu.find((x) => x.fn === "main.render"); assert.ok(Math.abs(r.ratio - 1) < 0.05, `${r.ratio}`)
})

test("gate: health checks are no measure of the work of a service whose requests are not counted (gRPC, HTTPS)", async () => {
  const service = (k, render = 1) => ({ cpu: [[own("main.orders", "main.render"), 30 * k * render], [own("main.orders"), 10 * k]], net: [["main.user", 5], ["main.stock", 8], ["main.cart", 3]].map(([fn, ms], i) => [db("main.orders", fn), 20 * k, ms, { dport: `${8000 + i}` }]), in: [[own("main.healthz"), 2, 1, { route: "GET /healthz", status: "2xx" }]] })
  for (const [k, render, want] of [[2, 1, []], [1, 1, []], [0.5, 1, []], [1, 3, ["main.render"]], [2, 3, ["main.render"]], [0.5, 3, ["main.render"]]]) assert.deepEqual(named(await gated(service(1), service(k, render))), want, `${k} times the traffic, render x${render}`)
  const only = await gated({ ...service(1), net: [] }, { ...service(2), net: [] })
  assert.deepEqual([only.gate.result, only.gate.why.length], ["unknown", 1]); assert.match(only.gate.why[0], /-in saw only health checks and metrics pages: requests over HTTPS, HTTP\/2 and gRPC are not counted\.$/)
  // idle time after a load test is no part of it, however often the health check comes then
  const idle = { cpu: [[[["main.loop", "/src/app/shop.go", 9]], 1]], in: service(1).in.map(([s, , ...x]) => [s, 10, ...x]) }, tested = (render) => gated({ ...service(1, 1), n: 30 }, { ...service(1, render), n: 30 }, { a: { range: [A0, A0 + 20 * MIN - 1] }, b: { range: [B0, B0 + 20 * MIN - 1] } }, (p) => { for (const from of [A0, B0]) p.side({ from: from + 3e5, n: 90, ...idle }) })
  assert.deepEqual([named(await tested(1)), named(await tested(3))], [[], ["main.render"]])
  const probes = ["/healthz", "/healthz/", "/health", "/api/health", "/orders/health", "/actuator/health/liveness", "/health/db", "/actuator/prometheus", "/-/healthy", "/-/ready", "/_health", "/health-check", "/health_checks", "/readiness_check", "/__heartbeat__", "/api/v1/ping", "/_ping", "/metrics", "/livez", "/live", "/up"].map((x) => `GET ${x}`)
  for (const x of [...probes, "HEAD /ping"]) assert.ok(PROBE.test(x), x)
  for (const x of ["HEAD /", "GET /", "GET /healthcare", "GET /patients/:id/health", "GET /orders/:id", "GET /orders/ready", "GET /matches/live", "GET /live-scores", "POST /ready-meals", "POST /v1/metrics", "GET /metrics/:id", "GET /shipping", "GET /signup", "other"]) assert.ok(!PROBE.test(x), x)
})

test("gate: with -in, a job beside steady requests is judged: one that runs for a moment once a minute, and one that runs for 20 minutes of an hour", async () => {
  // one run a minute, in ten minutes; the time with its calls would be a part of its own if they decided where to cut
  const app = (jobCalls) => (p, from) => { const steady = { cpu: [[own("main.orders"), 30]], net: [[db("main.orders"), 50, 10], [db("main.user"), 50, 3]], in: [[own("main.orders"), 50, 30, { route: "GET /orders", status: "2xx" }]] }; for (let k = 0; k < 10; k++) p.side({ from: from + k * MIN, n: 5, ...steady }).side({ from: from + k * MIN + 5e4, n: 1, ...steady, net: [...steady.net, [[["main.loadItem", "/src/app/job.go", 7], ...db().slice(1)], jobCalls, 4]] }) }
  const run = (a, b) => { const p = new FakeParca(); app(a)(p, A0); app(b)(p, B0); return through(p, (c) => compareApp(c, { container: "shop", ...WINDOWS })) }
  for (const [a, b, want] of [[20, 20, []], [20, 200, ["main.loadItem"]], [20, 2000, ["main.loadItem"]]]) assert.deepEqual(named(await run(a, b)), want, `${a} -> ${b}`)
  // and a job for a third of the time: that time is cut finer, or too few parts would have its query
  const hour = { a: { range: [A0, A0 + 60 * MIN - 1] }, b: { range: [B0, B0 + 60 * MIN - 1] } }, shop = { cpu: [[own("main.orders"), 30]], net: [[db("main.orders"), 20, 5], [db("main.user"), 20, 3]], in: [[own("main.orders"), 40, 20, { route: "GET /orders", status: "2xx" }]] }
  const nightly = (ms) => (p, from) => p.side({ from, n: 90, ...shop }).side({ from: from + 15 * MIN, n: 120, ...shop, net: [...shop.net, [db("main.export"), 100, ms]] }).side({ from: from + 35 * MIN, n: 150, ...shop })
  for (const [ms, want] of [[8, []], [40, ["main.export"]]]) { const p = new FakeParca(); nightly(8)(p, A0); nightly(ms)(p, B0); assert.deepEqual(named(await through(p, (c) => compareApp(c, { container: "shop", ...hour }))), want, `${ms} ms`) }
  // a function that A ran only in its start, before the first request, and B in every request: no number says how much more that is
  const loads = (cpu) => (p, from) => p.side({ from, n: 18, cpu: [[[["main.loadConfig", "/src/app/shop.go", 7]], 30]], net: [[[["main.loadConfig", "/src/app/shop.go", 7], ...db().slice(1)], 100, 4]] }).side({ from: from + 3 * MIN, n: 60, ...shop, cpu: [...shop.cpu, ...cpu] })
  { const p = new FakeParca(); loads([])(p, A0); loads([[own("main.orders", "main.loadConfig"), 15]])(p, B0); const o = await through(p, (c) => compareApp(c, { container: "shop", a: { range: [A0, A0 + 13 * MIN - 1] }, b: { range: [B0, B0 + 13 * MIN - 1] } })); assert.match(o.gate.slower[0].text, /^many times the CPU per request/); assert.ok(!/Infinity/.test(report("shop", { container: "shop", ...o }))) }
  // few calls in all, requests all the time: none of it is "only a part"
  const quiet = { cpu: [[own("main.orders"), 30]], in: [[own("main.orders"), 100, 5, { route: "GET /orders", status: "2xx" }]] }, once = { from: A0 + 3e5, n: 1, net: [[db("main.settings"), 1, 5]] }
  const few = await gated(quiet, quiet, {}, (p) => p.side(once).side({ ...once, from: B0 + 3e5 }).side({ ...once, from: B0 }))
  assert.deepEqual([few.gate.result, few.gate.notes.filter((x) => /only a part/.test(x))], ["pass", []])
})

test("gate: with -in, a loop or a timer that calls and computes the same while B gets fewer requests is not slower, a handler that needs twice the CPU is", async () => {
  const refresh = [["main.refresh", "/src/app/shop.go", 42]]
  // main.settings: read from the database every 10 s, by the request that finds them too old. Go sends a small answer when the handler has returned
  const app = (k, render, answer) => ({ cpu: [[own("main.orders", "main.render"), 30 * k * render], [own("main.orders"), 10 * k], [refresh, 6]],
    net: [[db("main.orders"), 20 * k, 5], [db("main.orders", "main.settings"), 1, 5], [[...refresh, ...db().slice(1)], 10, 8, { dport: "6379" }]], in: [[answer, 20 * k, 30, { route: "GET /orders", status: "2xx" }]] })
  for (const answer of [own("main.orders"), own()]) for (const k of [0.75, 0.5, 0.33]) for (const [render, want] of [[1, ["pass", []]], [2, ["slower", ["main.render"]]]]) {
    const out = await gated(app(1, 1, answer), app(k, render, answer))
    assert.deepEqual([out.gate.result, named(out)], want, `${k} times the requests, render x${render}`)
  }
})

test("gate: what cannot be compared is no pass, and says why in a sentence", async () => {
  const job = (n) => (p) => p.side({ from: (n > 27 ? B0 : A0) + MIN, n, cpu: [[own("main.compute"), 190]] }), minute = { ...SAME, n: 6 }
  const rare = (p) => { for (const from of [A0, B0]) p.side({ from, n: 3, net: [[db("main.rare"), 1, 5]] }) }, two = { fns: ["main.getUser", "main.rare"] }, few = /^Too few calls or CPU samples to judge main\.rare\.$/
  for (const [why, a, b, opts, also] of [
    [/^The CPU cannot be judged: A made 0 calls and B 0, too few/, { cpu: CPUS }, { cpu: CPUS.map(([s, n]) => [s, n * 10]) }],
    [/^B has no network calls and A has \d+, and nothing shows that B was measured/, SAME, { cpu: CPUS, labels: { node: "n2" } }],
    [/^A was measured by Prioby v1\.2\.0 and B by Prioby v1\.2\.1\./, { ...SAME, collector: "v1.2.0" }, SAME],
    [/^The CPU of A was measured by the Parca agent and that of B by Prioby v1\.3\.0\./, SAME, { ...SAME, labels: { prioby_version: "v1.3.0" } }],
    [/^A and B are the same containers in the same time/, SAME, SAME, { b: WINDOWS.a }],
    [/^A has data in only 4 windows of 10 seconds/, { ...SAME, n: 4 }, { ...slowUser(25), n: 4 }],
    [/^A: no function on this side matches '\^main\\\.brandNew'\. It is new, renamed or gone/, SAME, { ...SAME, net: [[db("main.brandNew"), 100, 5], ...NETWORK] }, { match: matcher("^main\\.brandNew") }],
    [few, SAME, SAME, two, rare],
    // a job reads, computes for minutes without a call, and B computes twice as long
    [/^A used \d+% of its CPU at a time when it made few or no calls/, minute, minute, {}, (p) => { job(27)(p); job(54)(p) }]]) {
    const { gate } = await gated(a, b, opts, also)
    assert.equal(gate.result, "unknown", String(why)); assert.match(gate.why[0], why); assert.equal(gate.why.length, 1)
  }
  // next to a function that got slower it is said too
  const beside = (await gated(SAME, slowUser(25), two, rare)).gate; assert.equal(beside.result, "slower"); assert.match(beside.notes[0], few)
  // B stopped making its calls, and its host was measured: that is no missing data. Nor is a disk that nobody flushed
  const save = { ...SAME, fsync: [[own("main.save"), 9, 2]] }, lock = { ...SAME, lock: [[own("main.locked"), 9, 2]] }
  const other = (p) => { for (const from of [A0, B0]) p.side({ from, labels: { container: "other", container_id: "c9" }, lock: [[own("main.x"), 5, 5]] }) }
  assert.equal((await gated(lock, SAME)).gate.result, "unknown")
  for (const { gate } of [await gated(lock, SAME, {}, other), await gated(save, SAME)]) { assert.equal(gate.result, "pass"); assert.match(gate.notes[0], /^B has no (lock waits|disk flushes); A has 5\d\d\.$/) }
})

test("a side without data, or a filter that matches nothing, is an error that says what there is", async () => {
  const v = (version) => ({ ...SAME, labels: { version, container_id: version } })
  await assert.rejects(gated(v("1.0"), v("2.0"), { a: { version: "9", range: WINDOWS.a.range } }), /^Error: A: no data for app shop in version 9 between .*\. It has data then in version 1\.0\.$/)
  await assert.rejects(gated(SAME, SAME, { container: "shp" }), /^Error: A: no data for app shp between .*\. Apps with data then: shop\.$/)
  await assert.rejects(gated(SAME, SAME, { match: matcher("^shop\\.") }), /no function on either side matches '\^shop\\\.'\. Copy the name/)
  await assert.rejects(gated(SAME, SAME, { fns: ["main.getUzer"] }), /no data on either side for main\.getUzer/)
})

test("Parca's answers: no series is no data, and one that broke off, a login page or a refused token is an error", async () => {
  const get = async (status, headers, body) => { const real = globalThis.fetch; globalThis.fetch = async () => new Response(body, { status, headers }); try { return await parcaClient("http://parca").get("/x") } finally { globalThis.fetch = real } }
  const grpc = { "grpc-metadata-content-type": "application/grpc" }
  assert.equal(await get(200, grpc, "<!DOCTYPE html><title>Parca</title>"), null)
  assert.deepEqual(await get(200, {}, '{"series":[]}'), { series: [] })
  await assert.rejects(get(200, grpc, '{"series":[{"labe'), /no complete JSON/); await assert.rejects(get(200, {}, "<html>Log in</html>"), /no complete JSON/)
  await assert.rejects(get(401, {}, ""), /401 PRIOBY_TOKEN is missing or wrong/)
  // Parca drops its oldest data while the two sides are read
  let merges = 0
  await assert.rejects(gated(SAME, SAME, {}, (p) => { const answer = p.answer.bind(p); p.answer = (url) => { if (url.pathname.endsWith("/query") && ++merges === 5) p.data = []; return answer(url) } }), /Parca dropped data while it was read/)
})

test("two builds in one Kubernetes pod (a StatefulSet's keeps its name): each has the SDK data of its own time", async () => {
  const p = new FakeParca(), pod = { pod: "shop-0", namespace: "prod" }, range = [A0, B0 + 10 * MIN], side = (version) => ({ version, range })
  for (const [from, version, ms] of [[A0, "1", 5], [B0, "2", 50]]) p.side({ from, cpu: CPUS, labels: { ...pod, version, container_id: "c" + version } }).side({ from, async: [[own("main.getUser"), 100, ms, { kind: "db" }]], labels: { ...pod, container_id: undefined } })
  const { gate, waits } = await through(p, (c) => compareApp(c, { container: "shop", a: side("1"), b: side("2") })), [row] = waits["Async database calls (SDK)"]
  assert.equal(gate.result, "slower"); assert.deepEqual([row.a, row.b].map((x) => Math.round(x.nsPerCall / 1e6)), [5, 50])
})

test("a StatefulSet's builds are told apart to 10 s in a range of a day; after a rollback a side is the time since", async () => {
  const p = new FakeParca(), pod = { pod: "shop-0", namespace: "prod" }, day = [B0 - 864e5, B0], ago = (min) => B0 - min * MIN
  for (const [from, to, version, id] of [[90, 20, "1", "a"], [20, 15, "2", "b"], [15, 5, "1", "c"], [5, 0, "3", "d"]]) for (const labels of [{ version, container_id: id }, { container_id: undefined }]) p.side({ from: ago(from), n: (from - to) * 6, labels: { ...pod, ...labels }, ...(labels.version ? { cpu: CPUS } : { async: [[own("main.getUser"), 100, 5, { kind: "db" }]] }) })
  await through(p, async (c) => {
    for (const [version, from, to] of [["1", 15, 5], ["2", 20, 15], ["3", 5, 0]]) {
      const { side } = await collect(c, "shop", version, day)
      assert.ok(side.cut && [[side.from, from], [side.to, to]].every(([at, min]) => Math.abs(Date.parse(at) - ago(min)) <= 10e3), `${version}: ${side.from} to ${side.to}`)
    }
    assert.ok(!(await collect(c, "shop", null, day)).side.cut)
    // two pods, and version 2 beside another one all of its time
    for (const [from, to, version, id] of [[90, 18, "1", "e"], [18, 0, "3", "f"]]) p.side({ from: ago(from), n: (from - to) * 6, cpu: CPUS, labels: { ...pod, pod: "shop-1", version, container_id: id } })
    p.side({ from: ago(20), n: 12, cpu: CPUS, labels: { ...pod, pod: "shop-1", version: "2", container_id: "g" } })
    await assert.rejects(collect(c, "shop", "2", [ago(20), ago(16)]), /version 2 of shop never ran alone in its pods/)
  })
})

test("SDK data of a Kubernetes pod joins by pod and container when it has no container id", async () => {
  const sdk = (from, ms, l) => (p) => { p.side({ from, cpu: CPUS, labels: { pod: "shop-1", namespace: "prod" } }); p.side({ from, async: [[own("main.getUser"), 100, ms, { kind: "db" }], [own("main.getOrders"), 100, 8, { kind: "db" }], [own("main.list"), 100, 8, { kind: "db" }]], labels: { pod: "shop-1", container_id: undefined, ...l } }) }
  for (const l of [{ namespace: "prod" }, {}]) assert.deepEqual(named(await gated({}, {}, {}, (p) => { sdk(A0, 5, l)(p); sdk(B0, 25, l)(p) })), ["main.getUser"], JSON.stringify(l))
  // the same pod name in another namespace is another app
  assert.equal((await gated({}, {}, {}, (p) => { sdk(A0, 5, { namespace: "staging" })(p); sdk(B0, 25, { namespace: "staging" })(p) })).gate.result, "unknown")
})

test("the app's own code, by name and file, and library calls that wait for work", () => {
  for (const [fn, file] of [["main.handle", "/src/shop.go"], ["getUser", "/app/src/users.ts"], ["void com.shop.Cart.add(int)", "Cart.java"], ["price", "/$bunfs/root/shop"], ["Orders#index", "/app/orders.rb"], ["serve", "app.py"], ["main.queryInventory", GO + "database/sql/sql.go"]]) assert.ok(OWN.test(fn, file), fn)
  for (const [fn, file] of [["net/http.(*conn).serve", GO + "net/http/server.go"], ["net/http.(*conn).serve", "net/http/server.go"], ["main.parseSignal", "github.com/opencontainers/runc/kill.go"], ["main.init.0", GO + "os/file.go"], ["github.com/opencontainers/runc/libcontainer.verifyCwd", "errors/errors.go"], ["_.goready.func1", "/opt/homebrew/Cellar/go/1.27.4/libexec/src/runtime/chan.go"], ["query", "/app/node_modules/pg/client.js"], ["processTicksAndRejections", "node:internal/process/task_queues"], ["void java.lang.Thread.run()", "Thread.java"],
    ["execute", "/usr/lib/python3/site-packages/psycopg/cursor.py"], ["_run_module_as_main", "runpy.py"], ["_find_and_load", "_bootstrap.py"], ["github.com/lib/pq.(*conn).query", "/go/pkg/mod/github.com/lib/pq@v1.10.9/conn.go"], ["tcp_recvmsg", ""], ["Npgsql.NpgsqlCommand.ExecuteReader", "Npgsql.dll"],
    ["capture", "/opt/prioby/index.cjs"], ["call", "/opt/prioby/prioby.rb"], ["<module>", "/opt/prioby/prioby/autoload/sitecustomize.py"], ["void prioby.Agent.send()", "Agent.java"], ["Prioby.Hooks.Send", "Prioby.dll"]]) assert.ok(!OWN.test(fn, file), fn)
  assert.ok(NATIVE.test("Cart::total(int)", "/src/cart.cc") && !NATIVE.test("uv__run_timers", "/home/iojs/build/ws/deps/uv/src/timer.c"))
  for (const s of ["BLPOP", "github.com/redis/go-redis/v9.cmdable.BRPop", "bzpopmin", "XREADGROUP", "github.com/redis/go-redis/v9.cmdable.XReadGroup", "org.apache.kafka.clients.consumer.KafkaConsumer.poll(java.time.Duration)", "github.com/segmentio/kafka-go.(*reader).read", "(*Client).ReceiveMessage", "PollWorkflowTaskQueue", "drain_events", "Sidekiq::BasicFetch#retrieve_work"]) assert.ok(FOR_WORK.test(s), s)
  for (const s of ["GET", "SELECT orders", "net/http.(*http2muxReader).Read", "void java.util.ArrayList.forEach(java.util.function.Consumer)", "database/sql.(*DB).QueryContext", "publish", "(*Conn).ReadMessage"]) assert.ok(!FOR_WORK.test(s), s)
})

test("the report: the verdict first, names safe in Markdown and in a table", async () => {
  const name = "app.get(\"/a|b\",\n<anonymous>) `x`", stack = [lib.serve, [name, "/src/a_b/*shop*.go", 7], lib.sql, lib.read], net = (ms) => ({ ...SAME, net: [[stack, 100, ms], ...NETWORK] })
  const slower = await gated(net(5), net(25)), md = report("shop", slower), [top, ...tables] = md.split("\n## ")
  assert.match(md, /^# Prioby: `shop` got slower\n\n\*\*More than 25% slower for the same work\.\*\*\n\n1\. ``  ?app\.get\("\/a\|b", <anonymous>\) `x` ``: a network call to :5432 takes 25 ms, was 5\.0 ms \(5\.0 times\)\. In `src\/a_b\/\*shop\*\.go:7`\. Seen in 10 of 10 parts of B\. Next: /)
  assert.deepEqual(slower.regressions, ['app.get("/a|b", <anonymous>) `x`: a network call to :5432 takes 25 ms, was 5.0 ms (5.0 times)']); assert.match(top, /- \*\*A\*\*: no version label, 2023-11-14 22:13:20 to /); assert.ok(tables.some((t) => t.includes('| ▲ `` app.get("/a\\|b", <anonymous>) `x` `` | 6000 → 6000 |')))
  // two builds in one --since: each with the time it ran
  const build = (version) => ({ ...SAME, labels: { version, container_id: version } }), since = (version) => ({ version, range: [A0 - MIN, B0 + 20 * MIN] }), two = report("shop", await gated(build("1.0"), build("2.0"), { a: since("1.0"), b: since("2.0") }))
  assert.match(two, /\n- \*\*A\*\*: version 1\.0, 2023-11-14 22:13:20 to 2023-11-14 22:23:20 UTC, .*\n- \*\*B\*\*: version 2\.0, 2023-11-14 23:13:20 to 2023-11-14 23:23:20 UTC, /)
  // a name in running text is no mention of a GitHub account
  const at = { ...SAME, net: [[db("@acme/shop.load"), 100, 5], ...NETWORK.slice(1)] }, more = report("shop", await gated(at, { ...at, net: [[db("@acme/shop.load", "main.fresh"), 100, 25], ...NETWORK.slice(1)] }))
  assert.match(more, /1\. `main\.fresh`: new in B, .*; @\u200bacme\/shop\.load now waits 5\.0 times as long/); assert.ok(!/(?<!`)@\w/.test(more))
  assert.match(report("shop", await gated(SAME, SAME)), /^# Prioby: `shop` did not get slower\n\nNothing got more than 25% slower for the same work \(6 functions judged\)\.\n/)
  assert.match(report("shop", await gated({ cpu: CPUS }, { cpu: CPUS })), /^# Prioby could not compare `shop`\n\nThe CPU cannot be judged: /)
})

const temp = () => mkdtempSync(join(tmpdir(), "prioby-compare-"))
async function listening(p, f) {
  const srv = createServer((req, res) => { const [status, headers, body] = p.answer(new URL(req.url, "http://x")); res.writeHead(status, headers); res.end(body) })
  await new Promise((r) => srv.listen(0, "127.0.0.1", r))
  try { return await f(`127.0.0.1:${srv.address().port}`) } finally { srv.close() }
}
const run = (file, args, env) => new Promise((ok) => execFile(file, args, { env: env ?? process.env }, (e, stdout, stderr) => ok([e?.code ?? 0, stdout, stderr])))

test("command line: exit 0, 1 and 2, a whole container name, and a report without --fail-over", async () => {
  const p = new FakeParca().side({ from: A0, ...SAME }).side({ from: B0, ...slowUser(25) }), out = temp()
  for (const from of [A0, B0]) p.side({ from, ...SAME, labels: { container: "shop-worker", container_id: "c2" } })
  await listening(p, async (parca) => {
    const cli = (container, ...more) => run(process.execPath, [fileURLToPath(new URL("compare.mjs", import.meta.url)), "--parca", parca, "--out", out, "--a", WINDOWS.a.range.join("/"), "--b", WINDOWS.b.range.join("/"), "--container", container, ...more])
    const [[slow, text, says], [same, good], [report, open], [none, , why], [down, , refused], [recent, , empty]] = await Promise.all([cli("shop", "--fail-over", "25"), cli("shop-worker", "--fail-over", "25"), cli("shop"), cli("sho", "--fail-over", "25"), cli("shop", "--parca", "127.0.0.1:9"), cli("shop", "--a", "60m/30m", "--b", "30m/now")])
    assert.equal(slow, 1); assert.match(text, /1 container \(shop\)/); assert.equal(says, "shop got slower:\nmain.getUser: a network call to :5432 takes 25 ms, was 5.0 ms (5.0 times)\n"); assert.equal(same, 0); assert.match(good, /\nshop-worker did not get slower \(6 functions judged\)\n$/)
    assert.equal(recent, 2); const [from, to] = /between (\S+) and (\S+)\./.exec(empty).slice(1).map(Date.parse); assert.equal(to - from, 30 * MIN); assert.ok(Math.abs(Date.now() - to - 30 * MIN) < MIN)
    assert.equal(report, 0); assert.match(open, /\*\*More than 25% slower for the same work\.\*\* Report only: no --fail-over was given\.\n/)
    assert.equal(none, 2); assert.match(why, /^could not compare: A: no data for app sho /)
    assert.equal(down, 2); assert.match(refused, /^could not compare: Parca at 127\.0\.0\.1:9 gave no complete answer \([^)]+\)/)
  })
})

test("started through a link, the gate and the page run: a gate that did nothing would pass", async () => {
  const dir = temp(), link = (name, file) => { symlinkSync(fileURLToPath(new URL(file, import.meta.url)), join(dir, name)); return join(dir, name) }
  const [[code, , says], [page, , wants]] = await Promise.all([run(process.execPath, [link("gate.mjs", "compare.mjs"), "--container", "shop", "--a", "60m/30m", "--b", "30m/now", "--parca", "127.0.0.1:9"]), run(process.execPath, [link("page.mjs", "../../ui/server.mjs")], { UI_USER: "a" })])
  assert.equal(code, 2); assert.match(says, /^could not compare: Parca at 127\.0\.0\.1:9 gave no complete answer/); assert.equal(page, 2); assert.match(wants, /set both, or neither/)
  const piped = spawnSync(process.execPath, ["--input-type=module", "-", "--container", "shop", "--a", "60m/30m", "--b", "30m/now", "--parca", "127.0.0.1:9"], { input: readFileSync(new URL("compare.mjs", import.meta.url)), encoding: "utf8" }) // curl ... | node -
  assert.equal(piped.status, 2); assert.match(piped.stderr, /^could not compare: Parca at 127\.0\.0\.1:9/)
})

// The Action's three steps (compare, comment, fail), run by bash as GitHub runs them. gh is a stand-in that keeps the
// comments in a file and answers --jq with the real jq
const ACTION = readFileSync(new URL("../../.github/actions/prioby-compare/action.yml", import.meta.url), "utf8").split("\n    - ").slice(1).map((s) => s.split("run: |\n")[1].replace(/^ {8}/gm, ""))
test("the GitHub Action: result, one comment per app, the reason when it fails", { skip: spawnSync("jq", ["--version"]).error && "needs jq" }, async () => {
  const p = new FakeParca().side({ from: A0, ...SAME }).side({ from: B0, ...slowUser(25) }), job = temp(), bin = join(job, "bin"), comments = join(job, "comments.json"), list = () => JSON.parse(readFileSync(comments, "utf8"))
  for (const from of [A0, B0]) p.side({ from, ...SAME, labels: { container: "quiet", container_id: "c2" } })
  mkdirSync(bin); writeFileSync(comments, JSON.stringify([{ id: 1, body: "first" }]))
  writeFileSync(join(bin, "gh"), `#!${process.execPath}
    const fs = require("fs"), a = process.argv.slice(2), at = (k) => a[a.indexOf(k) + 1], f = process.env.COMMENTS, all = JSON.parse(fs.readFileSync(f)), file = a.includes("-F") && fs.readFileSync(at("-F").slice(6), "utf8")
    if (process.env.FORK) { console.error("gh: Resource not accessible by integration (HTTP 403)"); process.exit(1) }
    if (!file) { const r = require("child_process").spawnSync("jq", ["-r", at("--jq")], { input: JSON.stringify(all), encoding: "utf8" }); process.stderr.write(r.stderr); process.stdout.write(r.stdout); process.exit(r.status) }
    if (a.includes("PATCH")) all.find((c) => c.id === Number(/\\d+$/.exec(a[3])[0])).body = file; else all.push({ id: all.length + 1, body: file })
    fs.writeFileSync(f, JSON.stringify(all))`, { mode: 0o755 })
  writeFileSync(join(bin, "crash"), "#!/bin/sh\necho 'node: out of memory' >&2; exit 1", { mode: 0o755 })
  await listening(p, async (parca) => {
    const use = async (inputs) => {
      const output = join(temp(), "output"), env = { ...process.env, PATH: `${bin}:${dirname(process.execPath)}:${process.env.PATH}`, RUNNER_TEMP: job, GITHUB_ACTION_PATH: fileURLToPath(new URL("../../.github/actions/prioby-compare", import.meta.url)), GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: join(job, "summary"), GITHUB_REPOSITORY: "o/r", PR: "7", COMMENTS: comments,
        PARCA: parca, SIDE_A: WINDOWS.a.range.join("/"), SIDE_B: WINDOWS.b.range.join("/"), SINCE: "2h", FAIL_OVER: "25", NAMESPACE: "", MATCH: "", ...inputs }
      const step = (i) => run("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", ACTION[i]], env), [first, , log] = await step(0)
      assert.equal(first, 0, log); Object.assign(env, Object.fromEntries(readFileSync(output, "utf8").trim().split("\n").map((l) => [l.split("=")[0].toUpperCase(), l.slice(l.indexOf("=") + 1)])))
      return { result: env.RESULT, code: env.CODE, report: env.REPORT, comment: await step(1), fail: env.CODE === "0" ? null : await step(2) }
    }
    // a container pattern with backslashes and quotes (jq reads \\d as an error and \\b as a character): the second run updates the comment
    const slow = await use({ CONTAINER: '\\bs\\w+p\\b|"\\d"' }), body = list()[1].body
    assert.deepEqual([slow.result, slow.code, slow.comment[0], slow.fail[0]], ["slower", "1", 0, 1])
    assert.match(body, /^<!-- prioby-compare: \\bs\\w\+p\\b\|"\\d" -->\n### Prioby: `.*` got slower\n\n\*\*More than 25% slower for the same work\.\*\*\n\n1\. `main\.getUser`: [^]*\n<details><summary>Every function, before and after<\/summary>\n\n## CPU [^]*\n<\/details>\n$/)
    assert.match(slow.fail[1], /^::error title=Prioby::.* got slower:%0Amain\.getUser: a network call to :5432 takes 25 ms, was 5\.0 ms \(5\.0 times\)\n$/)
    await use({ CONTAINER: '\\bs\\w+p\\b|"\\d"' }); assert.equal(list().length, 2)
    // another app in the same job has a report and a comment of its own; without fail-over nothing fails
    const quiet = await use({ CONTAINER: "quiet" }), open = await use({ CONTAINER: "shop", FAIL_OVER: "" })
    assert.deepEqual([quiet.result, quiet.code], ["pass", "0"]); assert.match(list()[2].body, /### Prioby: `quiet` did not get slower/)
    assert.deepEqual([open.result, open.code], ["slower", "0"]); assert.match(list()[3].body, / Report only: no --fail-over was given\./)
    // no data, or a Node that ends with exit code 1, is no verdict; a comment that cannot be written fails nothing
    const none = await use({ CONTAINER: "shp" }); writeFileSync(join(bin, "node"), readFileSync(join(bin, "crash")), { mode: 0o755 }); const crash = await use({ CONTAINER: "quiet", FORK: "1" })
    assert.deepEqual([none.result, none.code, none.fail[0]], ["error", "2", 2]); assert.match(list()[4].body, /### Prioby could not compare `shp`\n\n    could not compare: A: no data for app shp /)
    assert.deepEqual([crash.result, crash.code, crash.comment[0]], ["error", "2", 0]); assert.match(crash.comment[1], /^::warning title=Prioby::Could not write the comment .*HTTP 403/); assert.match(readFileSync(crash.report, "utf8"), /    node: out of memory/)
  })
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
