// node --test collector/scripts/compare.test.mjs : the pprof decoder and the per-function totals.
import { test } from "node:test"
import assert from "node:assert/strict"
import { gzipSync } from "node:zlib"
import { fnTotals } from "./compare.mjs"

// minimal protobuf encoder for the test profile
const varint = (n) => { const b = []; do { let x = n % 128; n = Math.floor(n / 128); if (n) x |= 128; b.push(x) } while (n); return b }
const field = (f, v) => typeof v === "number" ? [...varint(f * 8), ...varint(v)] : [...varint(f * 8 + 2), ...varint(v.length), ...v]
const msg = (...fs) => fs.flat()
const packed = (xs) => xs.flatMap(varint)
const str = (s) => [...Buffer.from(s)]

test("each sample counts once per function, inlined functions included", () => {
  // strings: 0 "", 1 main, 2 handle, 3 score (inlined into handle), 4 query
  const strings = ["", "main", "handle", "score", "query"]
  const fn = (id, name) => field(5, msg(field(1, id), field(2, name)))
  const loc = (id, ...fids) => field(4, msg(field(1, id), ...fids.map((f) => field(4, msg(field(1, f))))))
  const sample = (locs, v) => field(2, msg(field(1, packed(locs)), field(2, packed([v]))))
  const p = Buffer.from(msg(
    sample([2, 1], 100),        // handle(+score inlined) <- main
    sample([3, 2, 2, 1], 7e10), // query <- handle <- handle (recursion) <- main: handle counted once; > 2^32
    fn(1, 1), fn(2, 2), fn(3, 3), fn(4, 4),
    loc(1, 1), loc(2, 3, 2), loc(3, 4),
    ...strings.map((s) => field(6, str(s))),
  ))
  for (const buf of [p, gzipSync(p)]) {
    const { total, fns } = fnTotals(buf)
    assert.equal(total, 7e10 + 100)
    assert.deepEqual(fns, { main: 7e10 + 100, handle: 7e10 + 100, score: 7e10 + 100, query: 7e10 })
  }
})
