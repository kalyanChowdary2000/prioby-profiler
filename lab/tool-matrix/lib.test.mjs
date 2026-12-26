// node --test lab/tool-matrix/lib.test.mjs: the tool-matrix scoring and summary math (lib.mjs)
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { createServer } from "node:http"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { change, existing, measuredOn, median, mib, norm, percent, shareVerdict, spell, stat, through, tooLong, verdict } from "./lib.mjs"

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

test("overhead: a round that ran more than 5% longer than asked does not count", () => {
  assert.equal(tooLong(30.4, 30), false)
  assert.equal(tooLong(31.6, 30), true)
  assert.equal(tooLong(900, 30), true) // the host slept
})

test("overhead: only containers that exist are asked for their CPU and memory", async () => {
  const docker = async (_, name) => { if (name === "agent") throw new Error("No such object: agent") }
  assert.deepEqual(await existing(docker, ["prioby", "agent", "parca"]), ["prioby", "parca"])
})

test("a result file says where it was measured", async () => {
  const asked = []
  const docker = async (...a) => { asked.push(a); return { stdout: "v1.3.0\n7.0.0-34-generic aarch64\n6\n0.52 0.61 0.73 2/812 41713\n" } }
  assert.deepEqual(await measuredOn(docker, "prioby"), { prioby: "v1.3.0", kernel: "7.0.0-34-generic", arch: "aarch64", cpus: 6, loadBefore: [0.52, 0.61, 0.73] })
  assert.deepEqual(asked.map((a) => a.slice(0, 2)), [["exec", "prioby"]])
})

test("loadgen: a request that is never answered is an error after the limit, and the run ends", { timeout: 20_000 }, async () => {
  const app = createServer((q, s) => { if (q.url !== "/hangs") s.end("{}") }).listen(0, "127.0.0.1")
  await new Promise((ok) => app.once("listening", ok))
  try {
    const { stdout } = await promisify(execFile)(process.execPath, [fileURLToPath(new URL("./loadgen.mjs", import.meta.url)), `http://127.0.0.1:${app.address().port}`, "1", "2",
      JSON.stringify([["GET", "/fine", 9], ["GET", "/hangs", 1]]), "200"], { timeout: 15_000 })
    const r = JSON.parse(stdout)
    assert.ok(r.errors["GET /hangs"] > 0 && r.errors["GET /hangs"] === r.counts["GET /hangs"], stdout)
    assert.ok(r.counts["GET /fine"] > 0 && !r.errors["GET /fine"], stdout)
    assert.ok(r.endedAt - r.startedAt < 5000, stdout)
  } finally { app.closeAllConnections(); app.close() }
})

test("sampling-rate: docker stats parsing and summary", () => {
  assert.equal(percent("12.5%"), 12.5)
  assert.equal(mib("1.5GiB"), 1536)
  assert.equal(mib("512KiB"), 0.5)
  assert.equal(mib("300MiB"), 300)
  assert.deepEqual(stat([3, 1, 2]), { median: 2, mean: 2, max: 3 })
  assert.deepEqual(stat([]), { median: 0, mean: 0, max: 0 })
})
