// The page's pure logic (ui/views.js), without a browser: node --test ui/views.test.mjs
import { test } from "node:test"
import assert from "node:assert/strict"
import { compareRows, dataStart, rangeOf, timeOf, toLocalInput, sortValue, groupApps, healthLine, nodeMismatch, gettingStarted, compareWindows, compareCommand, buildsOf, fullName, chartTable, estimateRuns, waitTotals, ranFor } from "./views.js"
import { WAITS } from "../tools/compare/compare.mjs"

const side = (calls, nsPerCall) => ({ calls, ns: calls * nsPerCall, nsPerCall })
const row = (fn, a, b, more) => ({ fn, a, b, ratio: b.nsPerCall / a.nsPerCall, ...more })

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
  // a route is no function: the page makes no link of it
  const [get] = compareRows({ waits: { [WAITS.at(-1)[0]]: [row("GET /", side(20, 1e6), side(20, 1e6), { route: true })] }, cpu: [] }, () => null, [])
  assert.deepEqual([get.route, get.what], [true, "per request"])
})

test("ranFor: an app that started a moment ago ran for the slices with data of it, not for the whole range", () => {
  assert.equal(ranFor([[0, 0, 0, 2, 0], [0, 0, 0, 0, 7], [0, 0, 0, 0, 0]], 60e3), 120e3)
  assert.equal(ranFor([[0, 0], [0, 0], [0, 0]], 60e3), 60e3) // all of it in the slice that is still filling
})

test("compareRows: what the gate said of each row, what got slower first", () => {
  const cpu = (fn, a, b, more) => ({ fn, a: { ns: 1, calls: 0, nsPerCall: null, share: a }, b: { ns: 1, calls: 0, nsPerCall: null, share: b }, ...more }), slower = (how, ratio) => ({ gate: "slower", how, ratio })
  const rows = compareRows({
    waits: {
      Net: [row("few", side(5, 1e6), side(5, 9e6), { why: "too few calls to judge" }), row("faster", side(50, 4e6), side(50, 1e6)), row("same", side(50, 1e6), side(50, 1.1e6)), row("time", side(50, 1e6), side(50, 5e6), slower("time", 5)),
        row("items", side(60, 2e7), side(6000, 1e6), slower("calls", 100)), row("fresh", side(0, null), side(90, 2e7), slower("new", null))],
      Failed: [row("down", side(0, null), side(6000, 1e6), slower("failed", null))],
    },
    cpu: [cpu("share", 0.9, 0.99, slower("cpu", 10)), cpu("other", 0.1, 0.01, { ratio: 1 }), { ...row("counted", side(10, 1e6), side(10, 0.5e6)), a: { ...side(10, 1e6), share: 0.2 }, b: { ...side(10, 0.5e6), share: 0.1 } }],
  }, () => null, ["CPU", "x"])
  const by = Object.fromEntries(rows.map((r) => [r.fn, r])), show = (r) => [r.before, r.what, r.after, r.slower]
  assert.deepEqual(rows.map((r) => r.fn), ["time", "items", "fresh", "down", "share", "same", "other", "counted", "faster", "few"])
  assert.deepEqual(show(by.time), ["1.00 ms", "per call", "5.00 ms", "5.0× the time"]); assert.deepEqual(show(by.items), ["60", "calls", "6,000", "100× the calls"])
  assert.deepEqual(show(by.fresh), ["—", "per call", "20.0 ms", "new"]); assert.deepEqual(show(by.down), ["0", "calls", "6,000", "fails more often"]); assert.deepEqual(show(by.share), ["90.0%", "share of CPU", "99.0%", "10× the CPU"])
  // a share that fell because another function grew is no change; one that has a note has no number to read as a verdict
  assert.equal(by.other.change, 0); assert.equal(by.counted.what, "CPU per call"); assert.equal(by.counted.change, -50); assert.equal(by.few.change, null); assert.equal(by.few.note, "too few calls to judge")
})

test("buildsOf: each build once, oldest first; a canary after the build it runs beside; one namespace or all", () => {
  const at = (version, namespace, last, cpuNs) => ({ container: "api", version, namespace, last, spark: { cpuNs } })
  const apps = [at("7", "staging", 50e5, [1, 1, 1, 1]), at("7", "prod", 99e5 + 1e4, [1, 1, 1, 1]), at("9", "prod", 99e5, [0, 0, 1, 1]), at("8", "prod", 60e5, [0, 1, 0, 0]), { ...at("1", "prod", 1e5, [1, 0, 0, 0]), container: "db" }]
  assert.deepEqual(buildsOf(apps, "api"), ["8", "7", "9"]); assert.deepEqual(buildsOf(apps, "api", "staging"), ["7"]); assert.deepEqual(buildsOf(apps, "shop"), [])
})

test("fullName: a link of v1.3.0 has a Kubernetes container's name alone", () => {
  const apps = ["orders/app", "billing/web", "crm/web", "shop"].map((container) => ({ container, namespace: container.split("/")[0] }))
  assert.deepEqual(["app", "shop", "orders/app", "web", "none", "pp"].map((x) => fullName(apps, x)), ["orders/app", "shop", "orders/app", "web", "none", "pp"])
  assert.deepEqual([fullName(apps, "web", "crm"), fullName(apps, "web", "orders")], ["crm/web", "web"])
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
  assert.deepEqual(healthLine(h(), now), { state: "good", text: "1 host · CPU from 1 · waits from 1 · last data 8 s ago" })
  assert.equal(healthLine(h({ parcaError: "ECONNREFUSED" }), now).state, "bad")
  assert.equal(healthLine(h({ collectors: [{ error: "timeout" }] }), now).state, "warn")
  assert.equal(healthLine(h({ nodes: [{ node: "n1", agent: now - 6 * 6e4, collector: 0 }] }), now).state, "bad") // no CPU samples any more
  // one host under two names: the collector's NODE_NAME is not the agent's --node
  const split = h({ nodes: [{ node: "docker-host", agent: 0, collector: now - 8e3 }, { node: "ob-node", agent: now - 8e3, collector: 0 }] })
  assert.match(healthLine(split, now).text, /node names differ/); assert.equal(healthLine(split, now).state, "warn")
  assert.deepEqual(nodeMismatch(split), { agent: ["ob-node"], collector: ["docker-host"], fix: nodeMismatch(split).fix }); assert.match(nodeMismatch(split).fix, /NODE_NAME/)
  assert.equal(nodeMismatch(h()), null)
  assert.equal(nodeMismatch({ ...split, collectors: [{ node: "docker-host", cpu: "prioby" }] }), null) // samples the CPU itself: ob-node is another host
  assert.equal(nodeMismatch(h({ nodes: [{ node: "n1", agent: now, collector: 0 }, { node: "n2", agent: now, collector: now }] })), null) // a host with no collector: not a mismatch
})

test("gettingStarted: what is missing, from the hosts, types and apps", () => {
  const hosts = { parcaError: null, configured: [], collectors: [], nodes: [] }
  const fresh = gettingStarted({ hosts, types: [], apps: [], shown: 0 })
  assert.deepEqual(fresh.map((s) => s.ok), [true, null, null, false, null, false])
  const busy = gettingStarted({ hosts: { ...hosts, configured: ["h:9464"], collectors: [{ node: "n1", seriesWritten: 3, checks: [{ name: "BTF", status: "warn", detail: "none" }] }], nodes: [{ node: "n1", agent: 1 }] }, types: [], apps: [{}], shown: 0 })
  assert.deepEqual(busy.map((s) => [s.title, s.ok]), [["The page reaches Parca", true], ["A Prioby collector answers", true], ["Start-up warnings", null], ["The collector writes to Parca", true], ["CPU samples arrive", true], ["Apps are labelled", true], ["Your apps show up", null]])
  assert.match(busy[2].detail, /n1: BTF: none/)
})

test("compare by time: the windows from the URL, else the range and the period before it; the CLI command to match", () => {
  assert.deepEqual(compareWindows(new URLSearchParams(""), [1000, 1600]), { aFrom: 400 - 10e3, aTo: 1000 - 10e3, bFrom: 1000, bTo: 1600 })
  assert.deepEqual(compareWindows(new URLSearchParams("aFrom=1&aTo=2&bFrom=5&bTo=9"), [1000, 1600]), { aFrom: 1, aTo: 2, bFrom: 5, bTo: 9 })
  assert.equal(compareCommand({ container: "bun-shop", a: { from: 1, to: 2 }, b: { from: 5, to: 9 }, since: "1h", match: "own-files", top: 15, gate: 25 }),
    "node tools/compare/compare.mjs --parca \"$PARCA\" --container 'bun-shop' --a '1/2' --b '5/9' --match 'own-files' --top 15 --fail-over 25")
  assert.equal(compareCommand({ container: "it's", a: { version: "1.0" }, b: { version: "2.0" }, since: "6h", match: "", top: 10, gate: 25 }),
    "node tools/compare/compare.mjs --parca \"$PARCA\" --container 'it'\\''s' --a 'version=1.0' --b 'version=2.0' --since 6h --top 10 --fail-over 25")
  assert.match(compareCommand({ container: "api", namespace: "prod", a: { version: "1" }, b: { version: "2" }, since: "1h", match: "", top: 15, gate: 25 }), / --container 'api' --namespace 'prod' --a /)
})

test("chartTable: a row per time, a column per line, — for a gap", () => {
  const html = chartTable([{ name: "calls", points: [[0, 1], [10e3, 2]] }, { name: "per <call>", points: [[10e3, null]] }], (v) => `${v}/s`)
  assert.equal((html.match(/<tr>/g) ?? []).length, 3); assert.match(html, /per &lt;call&gt;/); assert.match(html, /<td class="n">2\/s<\/td><td class="n">—<\/td>/)
})

test("a function's share is of the app's own waits; without a function of its own, of all that was measured", () => {
  const out = { waits: { Network: [], Disk: [] }, self: { Network: { getUser: 3, getOrders: 4 } }, unnamed: { Network: { a: { total: 200 } }, Disk: { a: { total: 5 } } } }
  assert.deepEqual([waitTotals({ ...out, match: "own-code" }), waitTotals({ ...out, match: null })], [{ Network: 7, Disk: 0 }, { Network: 200, Disk: 5 }])
})

test("a function's runs, estimated from its steps: a connect and a DNS lookup come once per connection, not once per run", () => {
  const part = (k, ...steps) => ({ sig: { k }, steps: steps.map(([fn, calls]) => ({ fn, calls })) })
  assert.equal(estimateRuns([part("cpu", ["request", null]), part("net", ["request", 393]), part("connect", ["request", 1]), part("dns", ["request", 1])]), 393)
  assert.equal(estimateRuns([part("connect", ["dial", 50])]), 50) // a function that only connects
  assert.equal(estimateRuns([part("net", ["query", 100], ["call", 98]), part("disk", ["(itself)", 700])]), 100)
  assert.equal(estimateRuns([part("net", ["query", 100], ["loop", 700])]), null)
})
