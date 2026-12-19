// The page's pure logic (ui/views.js), without a browser: node --test ui/views.test.mjs
import { test } from "node:test"
import assert from "node:assert/strict"
import { compareRows, dataStart, rangeOf, timeOf, toLocalInput, sortValue } from "./views.js"
import { WAITS } from "../tools/compare/compare.mjs"

const side = (calls, nsPerCall) => ({ calls, ns: calls * nsPerCall, nsPerCall })
const row = (fn, a, b) => ({ fn, a, b })

test("compareRows: every wait kind of compare.mjs has a row, past the kinds with a label of their own", () => {
  // one row in each of WAITS' tables, as /api/compare answers; the page labels only the first few (UI-1: it threw here)
  const out = { waits: Object.fromEntries(WAITS.map(([title], i) => [title, [row(`f${i}`, side(20, 1e6), side(20, 2e6))]])), cpu: [] }
  const labels = ["Network", "Disk"]
  const rows = compareRows(out, (title, i) => labels[i] && [labels[i], "c"], ["CPU", "var(--cpu)"])
  assert.equal(rows.length, WAITS.length)
  assert.deepEqual(rows.find((r) => r.fn === "f0").sig, ["Network", "c"])
  const last = rows.find((r) => r.fn === `f${WAITS.length - 1}`)
  assert.deepEqual(last.sig, [WAITS.at(-1)[0], "var(--wait)"]) // no label: its title
  assert.equal(last.change, 100)
})

test("compareRows: judged like the gate, most slower first", () => {
  const out = {
    waits: { Net: [row("few", side(5, 1e6), side(5, 9e6)), row("slower", side(10, 1e6), side(10, 1.5e6))] },
    cpu: [
      { fn: "perCall", a: { ...side(10, 1e6), share: 0.2 }, b: { ...side(10, 0.5e6), share: 0.1 } },
      { fn: "share", a: { ns: 1, calls: 0, nsPerCall: null, share: 0.1 }, b: { ns: 1, calls: 0, nsPerCall: null, share: 0.13 } },
      { fn: "tiny", a: { ns: 1, calls: 0, nsPerCall: null, share: 0.001 }, b: { ns: 1, calls: 0, nsPerCall: null, share: 0.5 } },
      { fn: "fewCpu", a: { ...side(3, 1e6), share: 0.3 }, b: { ...side(3, 1e6), share: 0.6 } },
    ],
  }
  const rows = compareRows(out, () => null, ["CPU", "x"])
  assert.deepEqual(rows.map((r) => r.fn), ["slower", "share", "perCall", "few", "tiny", "fewCpu"])
  const by = Object.fromEntries(rows.map((r) => [r.fn, r]))
  assert.equal(by.slower.change, 50)
  assert.equal(by.perCall.change, -50)
  assert.equal(by.perCall.what, "CPU per call")
  assert.ok(Math.abs(by.share.change - 30) < 1e-9)
  assert.equal(by.few.note, "too few calls to judge")
  assert.equal(by.tiny.note, "too small to judge")
  assert.equal(by.fewCpu.change, null) // counted calls on both sides, too few: compare.mjs does not fall back to the share
})

test("dataStart: the first slice with data, the server's dataFrom when given", () => {
  const apps = [{ spark: { cpuNs: [0, 0, 0, 5], netNs: [0, 0, 0, 0] } }, { spark: { cpuNs: [0, 0, 7, 0], netNs: [0, 0, 0, 0] } }]
  assert.equal(dataStart({ apps, from: 0, to: 400, buckets: 4 }), 200)
  assert.equal(dataStart({ apps: [{ spark: { cpuNs: [1, 0, 0, 0] } }], from: 0, to: 400, buckets: 4 }), null) // from the start
  assert.equal(dataStart({ apps: [], from: 0, to: 400, buckets: 4 }), null)
  assert.equal(dataStart({ apps, from: 0, to: 400, buckets: 4, dataFrom: 50 }), 50)
  assert.equal(dataStart({ apps, from: 100, to: 400, buckets: 4, dataFrom: 50 }), null)
})

test("rangeOf: from/to, a preset, or nothing", () => {
  const P = ["15m", "1h"], q = (s) => new URLSearchParams(s)
  assert.deepEqual(rangeOf(q("container=x&from=1000&to=2000"), P), { from: 1000, to: 2000 })
  assert.deepEqual(rangeOf(q("since=15m"), P), { since: "15m" })
  assert.equal(rangeOf(q("since=3y"), P), null)
  assert.equal(rangeOf(q("from=2000&to=1000"), P), null)
  assert.equal(rangeOf(q(""), P), null)
})

test("times: the day on ranges over a day, datetime-local values read back", () => {
  const t = Date.UTC(2026, 11, 19, 13, 51)
  assert.ok(timeOf(t, 2 * 864e5).length > timeOf(t, 36e5).length)
  assert.equal(new Date(toLocalInput(t)).getTime(), t)
})

test("sortValue reads times as shown", () => {
  assert.ok(sortValue("5.97 s") > sortValue("604 ms"))
})

test("compareRows: idle kinds are shown, not judged; a zero CPU per call in build A is no change", () => {
  const w = (calls, a, b) => ({ fn: "f", a: { calls, nsPerCall: a }, b: { calls, nsPerCall: b } })
  const out = { waits: { "Channel waits (Go)": [w(20, 1e6, 9e6)] }, cpu: [{ fn: "g", a: { calls: 20, nsPerCall: 0, share: 0 }, b: { calls: 20, nsPerCall: 5e6, share: 0.1 } }] }
  const rows = compareRows(out, () => null, ["CPU", "c"], new Set(["Channel waits (Go)"]))
  const idle = rows.find((r) => r.fn === "f"), cpu = rows.find((r) => r.fn === "g")
  assert.equal(idle.change, null); assert.equal(idle.note, "includes idle time, not judged")
  assert.equal(cpu.change, null)
})
