// node --test tools/compare/compare.test.mjs : the pprof decoder, the per-function totals, the flame tree, callers.
import { test } from "node:test"
import assert from "node:assert/strict"
import { gzipSync } from "node:zlib"
import { fnTotals, parseProfile, flameTree, neighbours, collect, compare, CPU, JS_CPU, WAITS } from "./compare.mjs"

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
    assert.deepEqual(fns, { main: 7e10 + 100, handle: 7e10 + 100, score: 7e10 + 100, query: 7e10 })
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
  assert.deepEqual(fnTotals(k).fns, { tcp_sendmsg: 35, listProducts: 30 })
  assert.deepEqual(fnTotals(k, { skipKernel: true }).fns, { tcp_sendmsg: 5, listProducts: 30 })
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
    get: async () => ({ types: types.map((name) => ({ name })) }),
    profile: async (q) => q.startsWith(JS_CPU) && sdk ? fnTotals(bun) : q.startsWith(CPU) ? { total: 100, fns: { el0_svc: 100 } } : { total: 0, fns: {} },
  })
  const A = await collect(fake(["parca_agent", "prioby_cpu"], true), "^app$", null, [0, 1])
  assert.equal(A.side.jsCpu, true); assert.equal(A.side.cpuFrom, "bun-sdk"); assert.equal(A.queries.cpu, `${JS_CPU}{container_id=~"ccc"}`)
  assert.equal((await collect(fake(["parca_agent", "prioby_cpu"], true, true), "^app$", null, [0, 1])).side.cpuFrom, "ruby-collector")
  assert.equal(A.cpu.total, 40); assert.deepEqual(A.cpu.fns, { handleOrder: 40, priceOrder: 30, tax: 30, fib: 10 }); assert.equal(A.cpu.files.tax, "/w/app.ts")
  const tax = neighbours(parseProfile(bun), "tax")
  assert.equal(tax.file, "/w/app.ts"); assert.deepEqual(tax.lines, [[4, 30]]); assert.deepEqual(tax.callers, [["priceOrder", 30]])
  // a Node or Go app: no prioby_cpu type at all, or the type is there (a Bun app elsewhere) but not for this app
  for (const p of [fake(["parca_agent"], false), fake(["parca_agent", "prioby_cpu"], false)]) {
    const B = await collect(p, "^app$", null, [0, 1])
    assert.equal(B.side.jsCpu, false); assert.equal(B.queries.cpu, `${CPU}{container=~"^app$"}`); assert.deepEqual(B.cpu.fns, { el0_svc: 100 })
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

test("Bun's doubled async frames are merged, real recursion kept; generic names keyed with their file", () => {
  const b = profileOf([
    [[["handleOrder", "/w/app.ts", 8], ["handleOrder", "/w/app.ts", 10], ["chargePayment", "/w/app.ts", 7], ["chargePayment", "/w/app.ts", 7]], 5],
    [[["handleOrder", "/w/app.ts", 8], ["fib", "/w/app.ts", 6], ["fib", "/w/app.ts", 6], ["fib", "/w/app.ts", 6]], 3],
    [[["<anonymous>", "/app/src/http/request-id.ts", 4], ["<anonymous>", "/app/src/http/request-id.ts", 9]], 2], // two closures
    [[["<anonymous>", "/app/node_modules/drizzle/session.js", 3]], 1],
    [[["main.run", "main.go", 3], ["main.run", "main.go", 3]], 1], // Go: never merged
  ])
  const names = parseProfile(b).map((s) => s.frames.map((f) => f.fn).reverse().join(" > "))
  assert.deepEqual(names, ["handleOrder > chargePayment", "handleOrder > fib > fib > fib", "<anonymous> (http/request-id.ts) > <anonymous> (http/request-id.ts)", "<anonymous> (drizzle/session.js)", "main.run > main.run"])
  assert.deepEqual(parseProfile(b)[0].frames.map((f) => f.line), [7, 10]) // the inner frame's line stays: where it waits
  assert.equal(fnTotals(b).fns["<anonymous> (drizzle/session.js)"], 1)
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
  assert.deepEqual(t.fns, { "main.get": 10, pg_main: 5 })
  assert.equal(t.runtime, 40); assert.equal(t.unnamed, 0)
})
