// node --test tools/compare/compare.test.mjs : the pprof decoder, the per-function totals, the flame tree, callers.
import { test } from "node:test"
import assert from "node:assert/strict"
import { gzipSync } from "node:zlib"
import { fnTotals, parseProfile, flameTree, neighbours } from "./compare.mjs"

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
