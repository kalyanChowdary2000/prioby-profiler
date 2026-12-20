// node --test lab/tool-matrix/lib.test.mjs: the tool-matrix scoring and summary math (lib.mjs)
import assert from "node:assert/strict"
import test from "node:test"
import { change, median, mib, norm, percent, shareVerdict, spell, stat, through, verdict } from "./lib.mjs"

test("names: spell per app style, norm matches across styles", () => {
  assert.equal(spell("listProductsSync", "snake"), "list_products_sync")
  assert.equal(spell("listProducts", "pascal"), "ListProducts")
  assert.equal(spell("listProducts", "camel"), "listProducts")
  assert.equal(norm("list_products"), norm("ListProducts"))
})

test("verdicts at their thresholds", () => {
  assert.deepEqual([0.1, 0.099, 0.01, 0.0099].map(verdict), ["y", "p", "p", "n"])
  assert.equal(shareVerdict(0.1, 0.1, 0.005), "y")
  assert.equal(shareVerdict(0.006, 0.1, 0.005), "p")
  assert.equal(shareVerdict(0.005, 0.1, 0.005), "n") // partly is strict
  assert.equal(shareVerdict(0.29, 0.3, 0.02), "p")
  assert.equal(shareVerdict(0.02, 0.3, 0.02), "n")
})

test("through subtracts only longer names that contain fn, never below 0", async () => {
  const totals = { listProducts: 100, listProductsSync: 30, listProductsAsync: 20, getShippingQuote: 999 }
  const calls = []
  const total = async (q, w, fn) => { calls.push(fn); return totals[fn] }
  const all = ["listProducts", "listProductsSync", "listProductsAsync", "getShippingQuote"]
  assert.equal(await through(total, "q", [0, 1], "listProducts", all), 50)
  assert.deepEqual(calls, ["listProducts", "listProductsSync", "listProductsAsync"])
  assert.equal(await through(total, "q", [0, 1], "listProductsSync", all), 30)
  totals.listProducts = 10
  assert.equal(await through(total, "q", [0, 1], "listProducts", all), 0)
})

test("overhead: median and change", () => {
  assert.equal(median([3, 1, 2]), 2)
  assert.equal(median([null, 5]), 5)
  assert.equal(median([4, 1, 3, 2]), 3) // upper middle
  assert.equal(median([null]), null)
  assert.equal(change(110, 100), "+10.0%")
  assert.equal(change(95, 100), "-5.0%")
  assert.equal(change(100, 100), "+0.0%")
  assert.equal(change(5, null), "")
})

test("sampling-rate: docker stats parsing and summary", () => {
  assert.equal(percent("12.5%"), 12.5)
  assert.equal(mib("1.5GiB"), 1536)
  assert.equal(mib("512KiB"), 0.5)
  assert.equal(mib("300MiB"), 300)
  assert.deepEqual(stat([3, 1, 2]), { median: 2, mean: 2, max: 3 })
  assert.deepEqual(stat([]), { median: 0, mean: 0, max: 0 })
})
