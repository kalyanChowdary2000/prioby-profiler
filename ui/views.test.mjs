// The page's pure logic (ui/views.js), without a browser: node --test ui/views.test.mjs
import { test } from "node:test"
import assert from "node:assert/strict"
import { compareRows, dataStart, rangeOf, timeOf, toLocalInput, sortValue, groupApps, healthLine, nodeMismatch, gettingStarted, compareWindows, compareCommand, chartTable } from "./views.js"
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
  // a rise compare.mjs's gate called noise (too few CPU samples, under 1 ms more per call) is not shown as slower
  const noisy = compareRows({ waits: { Net: [{ ...row("dns", side(50, 1e5), side(50, 2e5)), gate: "noise" }] }, cpu: [] }, () => null, ["CPU", "x"])
  assert.equal(noisy[0].change, null); assert.equal(noisy[0].note, "+100%, within noise")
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

test("groupApps: an app's builds fold into one row, newest version first; null stays not measured", () => {
  const row = (version, last, cpu, net) => ({ container: "shop", namespace: "", version, last, cpuNs: cpu, netNs: net, netCalls: net && 1, fsyncNs: null, fsyncCalls: null, memBytes: null, memKind: null,
    allocBytes: null, runtime: null, nodes: ["n1"], collector: net != null, sdk: false, spark: { cpuNs: [cpu, 0] } })
  const [g, other] = groupApps([row("1.0", 10, 2, 5), row("2.0", 20, 3, 7), { ...row("1.0", 5, 1, null), container: "db" }], 2)
  assert.deepEqual(g.versions, ["2.0", "1.0"]); assert.equal(g.version, ""); assert.equal(g.cpuNs, 5); assert.equal(g.netNs, 12); assert.equal(g.last, 20)
  assert.equal(g.fsyncNs, null); assert.deepEqual(g.spark.cpuNs, [5, 0]); assert.equal(g.collector, true)
  assert.equal(other.version, "1.0"); assert.deepEqual(other.versions, ["1.0"]); assert.equal(other.netNs, null) // one build: the row as it is
})

test("healthLine: Parca, agents and collectors in one line", () => {
  const now = 1e7, h = (o) => ({ parcaError: null, collectors: [], nodes: [{ node: "n1", agent: now - 8e3, collector: now - 20e3 }], ...o })
  assert.deepEqual(healthLine(h(), now), { state: "good", text: "1 host · agent sending on 1 · collector on 1 · last data 8 s ago" })
  assert.equal(healthLine(h({ parcaError: "ECONNREFUSED" }), now).state, "bad")
  assert.equal(healthLine(h({ collectors: [{ error: "timeout" }] }), now).state, "warn")
  assert.equal(healthLine(h({ nodes: [{ node: "n1", agent: now - 6 * 6e4, collector: 0 }] }), now).state, "bad") // the agent stopped
  // one host under two names: the collector's NODE_NAME is not the agent's --node
  const split = h({ nodes: [{ node: "docker-host", agent: 0, collector: now - 8e3 }, { node: "ob-node", agent: now - 8e3, collector: 0 }] })
  assert.match(healthLine(split, now).text, /node names differ/); assert.equal(healthLine(split, now).state, "warn")
  assert.deepEqual(nodeMismatch(split), { agent: ["ob-node"], collector: ["docker-host"], fix: nodeMismatch(split).fix }); assert.match(nodeMismatch(split).fix, /NODE_NAME/)
  assert.equal(nodeMismatch(h()), null)
  assert.equal(nodeMismatch(h({ nodes: [{ node: "n1", agent: now, collector: 0 }, { node: "n2", agent: now, collector: now }] })), null) // a host with no collector: not a mismatch
})

test("gettingStarted: what is missing, from the hosts, types and apps", () => {
  const hosts = { parcaError: null, configured: [], collectors: [], nodes: [] }
  const fresh = gettingStarted({ hosts, types: [], apps: [], shown: 0 })
  assert.deepEqual(fresh.map((s) => s.ok), [true, null, null, false, null, false])
  const busy = gettingStarted({ hosts: { ...hosts, configured: ["h:9464"], collectors: [{ node: "n1", seriesWritten: 3, checks: [{ name: "BTF", status: "warn", detail: "none" }] }], nodes: [{ node: "n1", agent: 1 }] }, types: [], apps: [{}], shown: 0 })
  assert.deepEqual(busy.map((s) => [s.title, s.ok]), [["The page reaches Parca", true], ["A Prioby collector answers", true], ["Start-up warnings", null], ["The collector writes to Parca", true], ["The Parca agent sends CPU", true], ["Apps are labelled", true], ["Your apps show up", null]])
  assert.match(busy[2].detail, /n1: BTF: none/)
})

test("compare by time: the windows from the URL, else the range and the period before it; the CLI command to match", () => {
  assert.deepEqual(compareWindows(new URLSearchParams(""), [1000, 1600]), { aFrom: 400 - 10e3, aTo: 1000 - 10e3, bFrom: 1000, bTo: 1600 })
  assert.deepEqual(compareWindows(new URLSearchParams("aFrom=1&aTo=2&bFrom=5&bTo=9"), [1000, 1600]), { aFrom: 1, aTo: 2, bFrom: 5, bTo: 9 })
  assert.equal(compareCommand({ container: "bun-shop", a: { from: 1, to: 2 }, b: { from: 5, to: 9 }, since: "1h", match: "own-files", top: 15, gate: 25 }),
    "node tools/compare/compare.mjs --parca \"$PARCA\" --container '^bun-shop$' --a '1/2' --b '5/9' --match 'own-files' --top 15 --fail-over 25")
  assert.equal(compareCommand({ container: "it's", a: { version: "1.0" }, b: { version: "2.0" }, since: "6h", match: "", top: 10, gate: 25 }),
    "node tools/compare/compare.mjs --parca \"$PARCA\" --container '^it'\\''s$' --a 'version=1.0' --b 'version=2.0' --since 6h --top 10 --fail-over 25")
  assert.match(compareCommand({ container: "api", namespace: "prod", a: { version: "1" }, b: { version: "2" }, since: "1h", match: "", top: 15, gate: 25 }), / --container '\^api\$' --namespace 'prod' --a /)
})

test("chartTable: a row per time, a column per line, — for a gap", () => {
  const html = chartTable([{ name: "calls", points: [[0, 1], [10e3, 2]] }, { name: "per <call>", points: [[10e3, null]] }], (v) => `${v}/s`)
  assert.equal((html.match(/<tr>/g) ?? []).length, 3); assert.match(html, /per &lt;call&gt;/); assert.match(html, /<td class="n">2\/s<\/td><td class="n">—<\/td>/)
})
