// node --test ui/server.test.mjs : every endpoint of the Prioby UI against a fake Parca and a fake collector.
import { test, before, after } from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { createServer } from "node:http"
import { connect } from "node:net"
import v8 from "node:v8"
import { gzipSync } from "node:zlib"
import { FakeParca } from "../tools/compare/fake-parca.mjs"

// One window of data, 10 to 20 s old. shop 1.0 (container id aaa): 10 database calls of 30 ms, one kept as slow, 10 requests, async
// calls and memory from an SDK; shop 2.0 (bbb): no call, on a host with -off-cpu; shop 1.0 also in the namespace team-b (ddd). bun (ccc):
// its SDK sends JS CPU (prioby_cpu); the agent sees only kernel frames in it. lonely (eee): a Go app on a host with no collector, whose
// heap Parca scrapes. A service of the host, a kernel thread. In prod, orders and billing call their container app; orders-1 is a pod
// on cgroup v2, whose SDK does not know its container's id and whose container restarted (f0, then f1).
const AT = Math.floor(Date.now() / 1e4) * 1e4 - 1e4 + 1, DEPLOY = AT - 2 * 864e5, NETQ = "prioby_net:net_wait:nanoseconds:calls:count:delta", CALLSQ = "prioby_net:calls:count:calls:count:delta", AGENT = "parca_agent:samples:count:cpu:nanoseconds:delta"
const main = (fn) => [["main.handler", "/src/main.go", 1], [fn, "/src/shop.go", 9]], js = (fn, file) => [["processTicksAndRejections"], [fn, file]]
function parca() {
  const p = new FakeParca(), put = (type, labels, ...stacks) => p.put(type, labels, AT, stacks)
  const on = (container_id, labels) => ({ container_id, node: "n1", ...labels }), one = on("aaa", { container: "shop", version: "1.0" }), two = on("bbb", { container: "shop", version: "2.0" })
  const pod = (workload, id) => on(id, { container: "app", workload, namespace: "prod", pod: `${workload}-1`, version: "7" })
  for (const l of [one, two, { ...one, container_id: "ddd", namespace: "team-b" }, on("eee", { container: "lonely", node: "n2" }), on("cron.service", { container: "cron.service", node: "n2" }), pod("orders", "f1"), pod("orders", "f0"), pod("billing", "f2")]) put(AGENT, l, [main(l.workload ? `main.${l.workload}` : "main.scoreOrders"), 1e9])
  // two days ago, out of the other tests' ranges: a deploy, and a shell opened in the container
  for (const [comm, cpu] of [["node", 9e8], ["bash", 1e8]]) for (const [type, v] of [["prioby_start:starts:count:starts:count:delta", 1], [AGENT, cpu]]) p.put(type, { container: "worker", version: "3", comm, node: "n1" }, DEPLOY, [[[["work"]], v]])
  put(AGENT, { node: "n1" }, [[["kthread"]], 5e9]); put(AGENT, on("ccc", { container: "bun" }), [[["el0_svc"]], 2e9])
  const call = { proto: "tcp", dport: "5432", le: "33554432", prioby_version: "1.0" }
  put(NETQ, { ...one, ...call }, [main("main.listProducts"), 300e6]); put(CALLSQ, { ...one, ...call }, [main("main.listProducts"), 10])
  put(NETQ, { ...pod("orders", "f1"), ...call }, [main("main.orders"), 20e6]); put(CALLSQ, { ...pod("orders", "f1"), ...call }, [main("main.orders"), 5])
  for (const [start, duration, more] of [["1700000000500000000", 30e6, { reply: "none" }], ["1700000000000000000", 45e6]]) put("prioby_slow:net_wait:nanoseconds:calls:count:delta", { ...one, start, duration: String(duration), dport: "5432", ...more }, [main("main.listProducts"), duration])
  for (const [route, status, le, n, ns] of [["GET /orders/:id", "2xx", "4194304", 8, 24e6], ["GET /orders/:id", "5xx", "134217728", 1, 100e6], ["POST /pay", "2xx", "16777216", 1, 10e6]]) { // 8 of 2-4 ms, 1 of 64-128 ms (a 500); 1 POST
    put("prioby_in:request_time:nanoseconds:requests:count:delta", { ...one, route, status, le }, [main("main.serveOrders"), ns]); put("prioby_in:requests:count:requests:count:delta", { ...one, route, status, le }, [main("main.serveOrders"), n]) }
  put("prioby_offcpu:offcpu_wait:nanoseconds:calls:count:delta", two, [main("main.idle"), 9e9]); put("prioby_offcpu:calls:count:calls:count:delta", two, [main("main.idle"), 3])
  put("parca_agent:wallclock:nanoseconds:samples:count:delta", one, [main("main.idle"), 1e9])
  const sdk = (l) => ({ sdk_version: "0.1.0", ...l }), node = sdk({ container_id: "aaa", service: "shop", comm: "node", version: "1.0" }), bun = sdk({ container_id: "ccc", service: "bun", comm: "bun" }), inPod = sdk({ pod: "orders-1", container: "app", namespace: "prod", service: "orders", comm: "node" })
  for (const l of [node, inPod]) { const db = { kind: "db", operation: 'SELECT "orders"' }, query = js("query", "/app/node_modules/pg/client.js"); put("prioby_async:async_wait:nanoseconds:calls:count:delta", { ...l, ...db }, [query, 8e6]); put("prioby_async:calls:count:calls:count:delta", { ...l, ...db }, [query, 4]) }
  for (const [l, bytes] of [[node, 1024], [bun, 5e7], [inPod, 2048]]) put("prioby_memory:inuse_space:bytes:space:bytes", l, [js("load", "/app/src/app.ts"), bytes])
  put("prioby_cpu:samples:count:cpu:nanoseconds:delta", bun, [js("handleOrder", "/app/src/app.ts"), 6e8], [js("priceOrder", "/app/src/app.ts"), 3e8], [js("map", "/app/node_modules/lodash/map.js"), 1e8])
  put("prioby_cpu:samples:count:cpu:nanoseconds:delta", { container_id: "eee", prioby_version: "1.1.0", comm: "ruby" }, [js("work", "/app/work.rb"), 5e8]) // the collector's -ruby-cpu: not an SDK
  put("memory:inuse_space:bytes:space:bytes", { container: "lonely" }, [main("main.cache"), 5e6]) // Parca's scrape of a Go app's pprof
  return p
}
const asked = [] // every request to the fake Parca: path, query and range
const answers = (p) => async (req, res) => {
  const u = new URL(req.url, "http://x")
  if (req.method === "POST" && req.headers["content-type"] !== "application/x-www-form-urlencoded") return res.writeHead(501).end("{}") // as Parca's gateway before 0.30: not with a charset
  if (req.method === "POST") for await (const d of req) for (const [k, v] of new URLSearchParams(String(d))) u.searchParams.append(k, v)
  const q = u.searchParams, [status, headers, body] = p.answer(u)
  asked.push(`${u.pathname} ${q.get("query") ?? q.get("merge.query") ?? ""} ${q.get("start") ?? q.get("merge.start")} ${q.get("end") ?? q.get("merge.end")} ${q.getAll("groupBy.fields")}`)
  res.writeHead(status, headers); res.end(body)
}

let fake, collector, base, server
before(async () => {
  const listen = (s) => new Promise((r) => s.listen(0, "127.0.0.1", () => r(s.address().port)))
  fake = createServer({ maxHeaderSize: 8 << 10 }, answers(parca())) // 8 KB: what many a proxy takes
  collector = createServer((req, res) => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify({ version: "0.1.0", node: "n1", checks: [{ name: "BTF", status: "ok" }], lastWrite: Math.floor(Date.now() / 1000), windowsDropped: 0 })) })
  const [pp, cp] = await Promise.all([listen(fake), listen(collector)])
  Object.assign(process.env, { PARCA: `127.0.0.1:${pp}`, PRIOBY_STATUS: `127.0.0.1:${cp},127.0.0.1:1` })
  server = (await import("./server.mjs")).server
  base = `http://127.0.0.1:${await listen(server)}`
})
after(() => { for (const s of [fake, collector, server]) s.close() })
const get = async (p, init) => { const r = await fetch(base + p, init); return [r.status, r.headers.get("content-type").startsWith("application/json") ? await r.json() : await r.text()] }

test("the page and its scripts", async () => {
  const [s, html] = await get("/")
  assert.equal(s, 200); assert.match(html, /<title>Prioby<\/title>/); assert.doesNotMatch(html, /parca/i)
  for (const f of ["app.js", "views.js"]) {
    const r = await fetch(`${base}/${f}`)
    assert.equal(r.status, 200); assert.equal(r.headers.get("content-type"), "text/javascript")
  }
  assert.equal((await get("/constructor"))[0], 404)
  const csp = (await fetch(base + "/")).headers.get("content-security-policy") // only the page's own scripts, in no other site's frame
  assert.match(csp, /default-src 'none'; script-src 'self' 'sha256-[\w+/]{43}='; /); assert.match(csp, /frame-ancestors 'none'/)
})

test("an app of many containers: a question too long for an address goes as a form, with the same answer", async () => {
  const ids = Array.from({ length: 400 }, (_, i) => `${i}`.padStart(64, "0")).concat("aaa"), query = `${NETQ}{version="1.0",container_id=~"^(${ids.join("|")})$"}`
  const params = new URLSearchParams({ since: "1h", fn: "main.listProducts", query, calls: query.replace(NETQ, CALLSQ) })
  const [status, long] = await get("/api/steps", { method: "POST", body: params }), [, short] = await get(`/api/steps?${new URLSearchParams({ since: "1h", fn: "main.listProducts", query: `${NETQ}{version="1.0"}`, calls: `${CALLSQ}{version="1.0"}` })}`)
  assert.ok(`${params}`.length > 5e4); assert.equal(status, 200); assert.deepEqual(long, short)
  assert.equal((await get(`/api/steps?${params}`))[0], 200) // a link with every container in it: 60 KB
})

// what fetch does not send: it stopped the process, with no login needed
test("an address that is none is a 400, and the page goes on", async () => {
  const raw = (target) => new Promise((done, fail) => { let got = ""; const c = connect(new URL(base).port, "127.0.0.1", () => c.write(`GET ${target} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`)); c.on("data", (d) => got += d).on("close", () => done(got)).on("error", fail) })
  for (const target of ["//", "///", "http://", "//["]) assert.match(await raw(target), /^HTTP\/1\.1 400 /, target)
  assert.equal((await get("/healthz"))[0], 200)
})

const enc = encodeURIComponent

test("off-CPU time: the collector's is timed and has calls; a stock agent's samples are scaled", async () => {
  const off = async (v) => (await get(`/api/app?container=shop&version=${v}&match=main.idle`))[1].offCpu
  const timed = await off("2.0"), sampled = await off("1.0")
  assert.deepEqual(timed.rows, [{ fn: "main.idle", ns: 9e9, calls: 3 }]); assert.match(timed.query, /^prioby_offcpu:offcpu_wait/); assert.equal(timed.threshold, undefined)
  assert.deepEqual(sampled.rows, [{ fn: "main.idle", ns: 1e10 }]); assert.equal(sampled.threshold, 0.1)
})

test("types, labels and the values of one label, largest first", async () => {
  const [, { types }] = await get("/api/types"), [, { labels }] = await get("/api/labels")
  assert.ok(types.some((t) => t.id === NETQ))
  assert.equal(types.find((t) => t.name === "parca_agent").unit, "nanoseconds") // CPU samples are stored as count × period
  assert.ok(["container", "node", "version"].every((l) => labels.includes(l)))
  assert.deepEqual((await get(`/api/values?type=${AGENT}&label=version`))[1].values, [["7", 3e9], ["1.0", 2e9], ["2.0", 1e9]])
})

test("chart: one series per label value, with the calls of each step", async () => {
  const [s, out] = await get(`/api/chart?query=${enc(NETQ + "{}")}&calls=${enc(CALLSQ + "{}")}&by=container,version`)
  assert.equal(s, 200); assert.equal(out.unit, "nanoseconds"); assert.ok(out.step >= 10)
  assert.equal(out.series.length, 2); assert.deepEqual(out.series[0].labels, { container: "shop", version: "1.0" })
  assert.equal(out.series[0].points[0][1], 300e6); assert.equal(out.series[0].points[0][2], 10)
})

test("flame graph: the call path, root first", async () => {
  const [s, { tree, unit }] = await get(`/api/flame?query=${enc(NETQ + '{version="1.0"}')}`)
  assert.equal(s, 200); assert.equal(unit, "nanoseconds")
  assert.equal(tree.v, 300e6); assert.equal(tree.c[0].n, "main.handler"); assert.equal(tree.c[0].c[0].n, "main.listProducts")
})

test("one function: its callers with their calls, and a point per slice of the range", async () => {
  const [s, out] = await get(`/api/function?query=${enc(NETQ + '{version="1.0"}')}&calls=${enc(CALLSQ + '{version="1.0"}')}&fn=main.listProducts&slices=4&from=${Date.now() - 4e5}&to=${Date.now()}`)
  assert.equal(s, 200)
  assert.equal(out.total, 300e6); assert.equal(out.calls, 10)
  assert.deepEqual(out.callers, [{ fn: "main.handler", v: 300e6, calls: 10 }])
  assert.equal(out.points.length, 4); assert.deepEqual(out.points.at(-1).slice(1), [300e6, 10]); assert.equal(out.width, 1e5)
})

test("apps: one row per container and version and per service of the host, waits joined, kernel threads left out", async () => {
  const [s, { apps }] = await get("/api/apps?since=1h")
  assert.equal(s, 200)
  assert.deepEqual(apps.map((a) => `${a.namespace}/${a.container}@${a.version}`), ["prod/billing/app@7", "/bun@", "/cron.service@", "/lonely@", "prod/orders/app@7", "/shop@1.0", "team-b/shop@1.0", "/shop@2.0"])
  // two workloads whose container is called app: two apps. The SDK in orders' pod knows the pod, not its container's id
  const [billing] = apps.splice(0, 1), [orders] = apps.splice(3, 1)
  assert.deepEqual([orders.netCalls, orders.sdk, orders.memBytes, orders.runtime], [5, true, 2048, "node"]); assert.deepEqual([billing.netCalls, billing.sdk, billing.memBytes], [0, false, null])
  assert.deepEqual(apps.filter((a) => a.unit).map((a) => a.container), ["cron.service"]); apps.splice(1, 1) // a systemd unit is not a container
  const bun = apps.shift(), lonely = apps.shift()
  assert.equal(bun.sdk, true); assert.equal(bun.runtime, "bun") // a Bun app whose SDK sends JS CPU: L3 too
  assert.equal(bun.memBytes, 5e7); assert.equal(bun.memKind, "heap") // Bun's JS heap total, not a Python/Ruby window
  assert.equal(lonely.collector, false); assert.equal(lonely.netNs, null) // no collector on its host: not measured, not 0
  assert.equal(lonely.sdk, false) // its prioby_cpu comes from the collector's -ruby-cpu, not an SDK
  assert.equal(lonely.memBytes, 5e6); assert.equal(lonely.memKind, "go") // Go's own heap, from Parca's pprof scrape
  assert.equal(apps.splice(1, 1)[0].namespace, "team-b") // the same container name in another namespace is its own app
  assert.equal(apps[0].netCalls, 10); assert.equal(apps[0].netNs, 300e6); assert.deepEqual(apps[0].nodes, ["n1"])
  // activity over the range for the sparklines, the same totals; live memory from the SDK, by container id
  assert.equal(apps[0].spark.cpuNs.reduce((a, b) => a + b), 1e9); assert.equal(apps[0].spark.netCalls.reduce((a, b) => a + b), 10)
  assert.equal(apps[0].memBytes, 1024); assert.equal(apps[0].memKind, "live"); assert.equal(apps[0].runtime, "node"); assert.equal(apps[1].memBytes, null)
  assert.equal(apps[0].collector, true); assert.equal(apps[1].netCalls, 0)
  assert.equal(apps[0].sdk, true); assert.equal(apps[1].sdk, false) // the L3 badge
})

test("Kubernetes: an app is its workload and container; a container's name alone does when one app has it", async () => {
  const [s, out] = await get("/api/app?container=orders/app&namespace=prod&match=auto")
  assert.equal(s, 200); assert.deepEqual(out.cpu.map((r) => r.fn).sort(), ["main.handler", "main.orders"]) // nothing of billing's
  assert.equal(out.queries.cpu, `${AGENT}{container="app",workload="orders",namespace="prod"}`)
  assert.equal(out.waits["Async database calls (SDK)"].length, 0); assert.ok(out.memory.inuse_space) // the pod's SDK data; its database calls are in a package
  const [two, { error }] = await get("/api/app?container=app&namespace=prod")
  assert.equal(two, 404); assert.match(error, /billing\/app, orders\/app/)
  const { collect, parcaClient } = await import("../tools/compare/compare.mjs"), p = parcaClient(process.env.PARCA), range = [Date.now() - 36e5, Date.now()]
  const ids = async (name) => (await collect(p, name, null, range)).side.containerIds
  assert.deepEqual(await ids("orders/app"), ["f0", "f1"]); assert.deepEqual(await ids("(orders|billing)/app"), ["f0", "f1", "f2"]); assert.deepEqual(await ids("lone.*"), ["eee"]); assert.deepEqual(await ids("ap.?"), ["f0", "f1", "f2"])
  const text = (await get("/metrics"))[1]
  assert.match(text, /^prioby_app_calls\{container="app",workload="orders",version="7",namespace="prod",kind="network"\} 5$/m)
})

test("over a day: an app that runs is live, and the data's start is told to 10 s", async () => {
  const [, { apps, dataFrom }] = await get("/api/apps?since=24h"), shop = apps.find((a) => a.container === "shop")
  assert.ok(Date.now() - shop.last < 6e4, `${Date.now() - shop.last} ms`); assert.equal(dataFrom, AT - 1)
})

test("one app page asks Parca for each merge once; readers of the same page share one run", async () => {
  asked.length = 0
  const url = "/api/app?container=shop&version=2.0&since=20m&match=auto"
  const [[s1], [s2]] = await Promise.all([get(url), get(url)])
  assert.equal(s1, 200); assert.equal(s2, 200)
  const merges = asked.filter((x) => x.startsWith("/api/profiles/query "))
  assert.ok(merges.length > 30, `${merges.length} merges`); assert.equal(new Set(merges).size, merges.length) // collect() and hotOf() share theirs
  assert.ok(asked.filter((x) => x.startsWith("/api/profiles/types")).length <= 1) // the types are kept
})

test("profile types: an empty answer from a busy Parca is not kept; the next call asks again", async () => {
  const { parcaClient } = await import("../tools/compare/compare.mjs")
  const answers = [[], [{ name: "a", sampleType: "x" }, { name: "b", sampleType: "y" }]]
  let n = 0
  const srv = createServer((req, res) => { n++; res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify({ types: answers.shift() ?? [] })) })
  await new Promise((r) => srv.listen(0, "127.0.0.1", r))
  try {
    const c = parcaClient(`127.0.0.1:${srv.address().port}`)
    assert.deepEqual(await c.types(), [])
    assert.deepEqual((await c.types()).map((t) => t.name), ["a", "b"])
    assert.deepEqual((await c.types()).map((t) => t.name), ["a", "b"])
    assert.equal(n, 2) // the good answer is kept: no third question
  } finally { srv.close() }
})

test("table sort reads the numbers as shown", async () => {
  const { sortValue, bySortValue } = await import("./views.js")
  const near = (x, y) => assert.ok(Math.abs(x - y) < 1e-6 * y, `${x} ≈ ${y}`)
  near(sortValue("8.56 s"), 8.56e9); near(sortValue("0.27 ms\n32,241 calls"), 0.27e6); assert.equal(sortValue("512.0 µs"), 512e3)
  near(sortValue("594.5 ms1,598 calls × 0.37 ms"), 594.5e6); assert.equal(sortValue("32,241"), 32241); assert.equal(sortValue("+4.5%"), 4.5); assert.equal(sortValue("−3.0%"), -3); assert.equal(sortValue("1.0 GiB"), 2 ** 30)
  assert.equal(sortValue("36 min ago"), 36 * 6e10); assert.equal(sortValue("5e7f49b11bdb"), "5e7f49b11bdb"); assert.equal(sortValue(" — "), "—")
  assert.deepEqual([sortValue("2 ms"), "—", sortValue("1 s"), sortValue("900 µs")].sort(bySortValue(-1)), [1e9, 2e6, 900e3, "—"])
})

test("small charts: every slice holds as many query steps as the next, so a steady load is a flat line", async () => {
  const { sparkSlices } = await import("./server.mjs")
  for (const secs of [300, 900, 3600, 21600, 86400, 604800]) {
    const from = 1798157123456, span = secs * 1e3, { step, n } = sparkSlices([from, from + span]), steps = new Array(n).fill(0)
    for (let t = Math.ceil(from / step / 1e3) * step * 1e3; t < from + span; t += step * 1e3) steps[Math.floor((t - from) / span * n)]++
    assert.equal(new Set(steps).size, 1, `${secs} s: ${steps}`)
    assert.ok(n <= 40 && secs / n >= 30, `${secs} s: ${n} slices`)
  }
})

test("one app: waits per function with time per call, and the queries behind them", async () => {
  const [s, out] = await get("/api/app?container=shop&version=1.0")
  assert.equal(s, 200)
  const row = out.waits["Waits on the database and other services (network)"].find((r) => r.fn === "main.listProducts")
  assert.equal(row.a.calls, 10); assert.equal(row.a.nsPerCall, 30e6)
  assert.match(out.queries.cpu, /^parca_agent:.*\{container="shop",version="1\.0"\}$/) // no JS CPU from an SDK: the agent's
  assert.equal(out.queries.callTime, null) // no program counts calls with PRIOBY_COUNT: the page asks for no such data
  assert.equal(out.sides.a.jsCpu, false)
  assert.equal(out.cpu.find((r) => r.fn === "main.scoreOrders").a.share, 1)
})

test("one Bun app: CPU per function from the SDK's JS CPU, and its function pages read the same", async () => {
  const [s, out] = await get("/api/app?container=bun&match=")
  assert.equal(s, 200); assert.equal(out.sides.a.jsCpu, true)
  assert.equal(out.queries.cpu, 'prioby_cpu:samples:count:cpu:nanoseconds:delta{container_id=~"^(?:ccc)$"}')
  assert.deepEqual(out.cpu.map((r) => [r.fn, r.a.ns]), [["processTicksAndRejections", 1e9], ["handleOrder", 6e8], ["priceOrder", 3e8], ["map (node_modules/lodash/map.js)", 1e8]]) // a generic name keyed with its file
  assert.ok(!out.cpu.some((r) => r.fn === "el0_svc")); assert.equal(out.cpuTotalNs.a, 1e9)
  const [, f] = await get(`/api/function?query=${enc(out.queries.cpu)}&fn=handleOrder&slices=4`)
  assert.equal(f.total, 6e8)
})

test("blind: an app on a runtime whose functions nobody can name from outside, unless its SDK sent them; the kernel's are no rows", async () => {
  const p = new FakeParca(), kernel = [["el0_svc", "vmlinux", 0], ["do_page_fault", "vmlinux", 0]]
  for (const comm of ["bun", "deno", "postgres"]) p.put(AGENT, { container: `my-${comm}`, container_id: comm, comm }, AT, [[kernel, 2e9], [[["curl_multi_perform", "?", 0], ...kernel], 1e9]])
  await holding(p, async () => {
    for (const [app, blind] of [["bun", "Bun"], ["deno", "Deno"], ["postgres", null]]) {
      const [, out] = await get(`/api/app?container=my-${app}&match=auto`)
      assert.deepEqual([out.blind, out.cpu.map((r) => r.fn), out.cpuTotalNs.a, out.unnamed.cpu.a.unnamed, out.self.cpu], [blind, ["curl_multi_perform"], 3e9, 2e9, { curl_multi_perform: 1e9 }], app)
    }
  })
  assert.equal((await get("/api/app?container=bun&match="))[1].blind, null) // this one's SDK sends them
})

test("blind: not beside a program whose functions have names (bun run starts a Node.js server), whatever the page lists", async () => {
  const p = new FakeParca()
  p.put(AGENT, { container: "my-runner", container_id: "r", comm: "bun" }, AT, [[[["0x1", "", 0]], 1e9]])
  p.put(AGENT, { container: "my-runner", container_id: "r", comm: "node" }, AT, [[[["listOrders", "/app/server.js", 9]], 1e9]])
  await holding(p, async () => { for (const match of ["auto", "", "listOrders", "nothing"]) assert.equal((await get(`/api/app?container=my-runner&match=${match}`))[1].blind, null, match) })
})

test("one app, match=auto: its own code is picked; namespaces listed for one-click filters", async () => {
  const [s, out] = await get("/api/app?container=shop&version=1.0&match=auto")
  assert.equal(s, 200)
  assert.equal(out.match, "own-code")
  assert.deepEqual(out.roots.map((r) => r.root), ["your code", "main"])
  const [, all] = await get("/api/app?container=shop&version=1.0&match=")
  assert.equal(all.match, null)
})

test("match=auto with no namespace in the names: the app's own source files, not packages or the runtime", async () => {
  const [, out] = await get("/api/app?container=bun&match=auto")
  assert.equal(out.match, "own-code"); assert.equal(out.roots[0].root, "your code")
  assert.deepEqual((await get("/api/app?container=bun&match=own-files"))[1].cpu, out.cpu) // the older pattern, in links and in the gate
  assert.deepEqual(out.cpu.map((r) => r.fn), ["handleOrder", "priceOrder"])
  assert.equal(out.self.cpu.handleOrder, 6e8)
})

test("match=auto: the variable in orders.get(\"/\", ...) is no package, also when the container has its name", async () => {
  const { scopeOf } = await import("./server.mjs"), fns = { 'orders.get("/", ...) (api/src/orders.ts)': 60, "db.query": 30, "yaml.load": 5 }
  const cpu = { total: 100, fns, files: { 'orders.get("/", ...) (api/src/orders.ts)': "/app/src/orders.ts", "db.query": "/app/src/db.py" } }
  const s = scopeOf(new URLSearchParams({ container: "orders-api", match: "auto" }), [{ cpu, waits: {} }])
  assert.equal(s.match.source, "own-code"); assert.deepEqual(s.roots.map((r) => r.root), ["your code", "yaml"])
})

test("match takes the plain text of a name, which may not match itself as a regular expression", async () => {
  const { scopeOf } = await import("./server.mjs"), name = 'app.get("/orders", ...) (src/server.ts)'
  const { match } = scopeOf(new URLSearchParams({ container: "shop", match: name }), [{ cpu: { total: 0, fns: {} }, waits: {} }])
  assert.ok(match.test(name) && !match.test("main.go"))
})

test("hot: waits of the app's own code only, never the time of incoming requests", async () => {
  const [, out] = await get("/api/app?container=shop&version=1.0&match=auto")
  assert.equal(out.waits["Incoming requests"][0].fn, "main.serveOrders") // shown in its own table
  assert.deepEqual(out.hot.map((h) => h.kind), ["Waits on the database and other services (network)"])
})

test("patterns are bounded: long, nested-quantifier and back-reference patterns are refused; ranges at most 7 days", async () => {
  for (const m of ["a".repeat(201), "(a+)+$", "(\\w*)*x", "(a)\\1", "((.+))+x$", "(?:(.+))+x$", "((a+))+$", "(?=a).*.*.*x", "(?<!a).*.*.*x", ".{0,80}.{0,80}.{0,80}x"]) assert.equal((await get(`/api/app?container=shop&match=${enc(m)}`))[0], 400, m)
  assert.equal((await get(`/api/flame?query=${enc(NETQ + "{}")}&hide=${enc("(x+)+")}`))[0], 400)
  assert.equal((await get("/api/apps?since=8d"))[0], 400)
  assert.equal((await get(`/api/apps?from=1&to=${8 * 864e5}`))[0], 400)
  assert.equal((await get("/api/apps?since=7d"))[0], 200)
  const t = performance.now(), row = new RegExp(".*.*.*.*\u0001") // a row of wildcards is no nested one: with server.mjs loaded it ends early
  for (let i = 0; i < 20; i++) assert.equal(row.test("n".repeat(383) + i), false)
  assert.ok(performance.now() - t < 5e3, `${performance.now() - t} ms`)
})

// Compare reads a side in ten parts: a Parca that holds ten minutes of each side, in place of the one above
async function holding(p, f) {
  const saved = fake.listeners("request")[0]
  fake.removeAllListeners("request").on("request", answers(p))
  try { return await f() } finally { fake.removeAllListeners("request").on("request", saved) }
}
const shop = (ms) => { const stack = (fn) => [["main.handler", "/src/main.go", 1], [fn, "/src/shop.go", 9], ["net.(*conn).Read", "/usr/local/go/src/net/net.go", 180]]; return { cpu: [[stack("main.scoreOrders"), 40]], net: [[stack("main.listProducts"), 100, ms], [stack("main.listOrders"), 100, 8], [stack("main.search"), 60, 12]] } }

test("compare two builds: the same verdict, reasons and rows as compare.mjs, and each merge asked once", async () => {
  const { compareApp, parcaClient } = await import("../tools/compare/compare.mjs"), now = Math.floor(Date.now() / 1e4) * 1e4, from = now - 24e5
  const p = new FakeParca().side({ from, labels: { version: "1.0", container_id: "aaa" }, ...shop(5) }).side({ from: from + 12e5, labels: { version: "2.0", container_id: "bbb" }, ...shop(25) })
  await holding(p, async () => {
    const answer = p.answer.bind(p), seen = []
    p.answer = (url) => { if (url.pathname.endsWith("/query")) seen.push(url.search); return answer(url) }
    const url = `/api/compare?container=shop&a=1.0&b=2.0&from=${now - 36e5}&to=${now}`, [s, out] = await get(url)
    assert.equal(s, 200, JSON.stringify(out)); assert.equal(seen.length, new Set(seen).size); assert.ok(seen.length > 60)
    assert.equal(out.gate.result, "slower"); assert.equal(out.failOver, 25); assert.deepEqual(out.regressions, ["main.listProducts: a network call to :5432 takes 25 ms, was 5.0 ms (5.0 times)"])
    const side = (version) => ({ version, range: [now - 36e5, now] }), cli = await compareApp(parcaClient(process.env.PARCA), { container: "shop", a: side("1.0"), b: side("2.0") })
    assert.deepEqual(out.gate, JSON.parse(JSON.stringify(cli.gate)))
    // match: auto (or a pattern that names it) lists the app's own code, none every function; the verdict is the same
    const fns = async (q) => { const [, o] = await get(url + q); assert.equal(o.gate.result, "slower"); return o.waits["Waits on the database and other services (network)"].map((r) => r.fn) }
    assert.ok(!(await fns("&match=auto")).includes("net.(*conn).Read")); assert.ok((await fns("&match=")).includes("net.(*conn).Read")); assert.deepEqual(await fns("&match=listProducts"), ["main.listProducts"])
    assert.deepEqual((await get(url + "&failOver=900"))[1].regressions, [])
    const [none, { error }] = await get(url.replace("b=2.0", "b=3.0"))
    assert.equal(none, 404); assert.match(error, /^B: no data for app shop in version 3\.0 .* It has data then in version 1\.0, 2\.0\.$/)
  })
})

test("starts: when the app's own program started, not a shell in its container", async () => {
  const [s, out] = await get(`/api/starts?from=${DEPLOY - 36e5}&to=${DEPLOY + 6e4}`)
  assert.equal(s, 200); assert.equal(out.recorded, true); assert.deepEqual(out.starts.map(({ container, version }) => [container, version]), [["worker", "3"]]); assert.ok(Math.abs(out.starts[0].at - DEPLOY) <= 1e4)
})

test("compare two time windows of one app (no version label), as compare.mjs --a <from>/<to>", async () => {
  const p = new FakeParca().side({ from: 1.6e12, n: 180, ...shop(5) }), url = (a, b) => `/api/compare?container=shop&aFrom=${a[0]}&aTo=${a[1]}&bFrom=${b[0]}&bTo=${b[1]}`
  await holding(p, async () => {
    const [s, out] = await get(url([1.6e12, 1.6e12 + 6e5], [1.6e12 + 9e5, 1.6e12 + 15e5]))
    assert.equal(s, 200, JSON.stringify(out)); assert.equal(out.sides.a.version, null); assert.equal(out.gate.result, "pass"); assert.match(out.gate.notes.join(), /^B had 1\.00 times A's traffic[^.]+\.$/)
    const same = (await get(url([1.6e12, 1.6e12 + 6e5], [1.6e12 + 3e5, 1.6e12 + 9e5])))[1].gate
    assert.equal(same.result, "unknown"); assert.match(same.why[0], /do not overlap/)
  })
  assert.equal((await get("/api/compare?container=shop&aFrom=5&aTo=1&b=2.0"))[0], 400)
  assert.equal((await get(`/api/compare?container=shop&aFrom=1&aTo=${8 * 864e5}&b=2.0`))[0], 400) // a window of 8 days
})

test("own-code scope: a Go app's internal packages, Java by its names, Rust with no files by its crate; past the runtime and libraries", async () => {
  const { scopeOf } = await import("./server.mjs")
  const scope = (container, fns, files) => scopeOf(new URLSearchParams({ container, match: "auto" }), [{ cpu: { total: 100, fns, files }, waits: {} }])
  // the code of most Go services: next to nothing in main, the work in internal/
  const go = scope("orders", { "main.main": 100, "github.com/acme/orders/internal/orders.List": 90, "database/sql.(*DB).Query": 80, "github.com/lib/pq.(*conn).Query": 70 }, { "main.main": "/src/cmd/orders/main.go", "github.com/acme/orders/internal/orders.List": "/src/internal/orders/list.go", "database/sql.(*DB).Query": "/usr/local/go/src/database/sql/sql.go", "github.com/lib/pq.(*conn).Query": "/go/pkg/mod/github.com/lib/pq@v1.10.9/conn.go" })
  assert.deepEqual(["github.com/acme/orders/internal/orders.List", "database/sql.(*DB).Query", "github.com/lib/pq.(*conn).Query"].map((f) => go.match.test(f, { "github.com/acme/orders/internal/orders.List": "/src/internal/orders/list.go", "database/sql.(*DB).Query": "/usr/local/go/src/database/sql/sql.go" }[f] ?? "/go/pkg/mod/github.com/lib/pq@v1.10.9/conn.go")), [true, false, false])
  const java = scope("ob-adservice", { "int java.lang.StackStreamFactory.fetch(int)": 50, "void io.grpc.internal.ServerImpl.run()": 40, "os::javaTimeNanos": 30, "void hipstershop.AdService$AdServiceImpl.getAds(hipstershop.Demo$AdRequest)": 20 })
  assert.ok(java.match.test("void hipstershop.AdService$AdServiceImpl.getAds(hipstershop.Demo$AdRequest)")); assert.ok(!java.match.test("int java.lang.StackStreamFactory.fetch(int)"))
  // Rust with runc's Go helper in the container (a health check): the crate, not runc's main
  const rust = scope("fw-platform-restate", { "<tokio::runtime::task::Root<T> as core::future::future::Future>::poll": 90, "std::sys::thread::start": 90, "restate_worker::partition::run::{{closure}}": 20, "main.parseSignal": 1, "github.com/opencontainers/runc/libcontainer.Init": 1 })
  assert.equal(rust.own.root, "restate_worker")
  assert.ok(rust.match.test("<restate_worker::Pp as core::fmt::Debug>::fmt")); assert.ok(!rust.match.test("std::sys::thread::start"))
  // an idle app: nearly all of its time is waiting without a function
  const idle = scopeOf(new URLSearchParams({ container: "idle", match: "auto" }), [{ cpu: { total: 0, fns: {} }, waits: { net: { wait: { total: 60000, fns: { "0x4e530b0": 59000, "[not unwound]": 800, iterate: 35000, appendAudit: 1 }, files: { appendAudit: "/app/libs/store/postgres.ts" } } } } }])
  assert.equal(idle.match.source, "own-code")
  assert.equal(scope("lib-only", { "std::thread::run": 50, "tokio::task::poll": 40 }).own, null) // only libraries: no scope
})

test("SDK senders, joined to their container", async () => {
  const [, { senders }] = await get("/api/sdk")
  assert.deepEqual(senders.map((s) => `${s.namespace}/${s.container}`), ["/bun", "prod/orders/app", "/shop"]); senders.splice(1, 1) // bun: its SDK sends JS CPU and its heap total
  assert.equal(senders[1].db.calls, 4); assert.deepEqual(senders[1].memory, ["inuse_space"]); assert.deepEqual(senders[0].memory, ["inuse_space"])
  assert.equal(senders[0].jsCpuNs, 1e9); assert.deepEqual(senders[1].grpc, { calls: 0, ns: 0 })
})

test("hosts: each collector's /status, an unreachable one as an error, and Parca's last data per node", async () => {
  const [, out] = await get("/api/hosts")
  assert.equal(out.collectors.length, 2)
  assert.equal(out.collectors.find((c) => c.node === "n1").checks[0].status, "ok")
  assert.ok(out.collectors.find((c) => c.address === "127.0.0.1:1").error)
  assert.equal(out.nodes[0].node, "n1"); assert.ok(out.nodes[0].agent > 0 && out.nodes[0].collector > 0)
})

test("hosts with Parca down: the collectors' status still shows", async () => {
  const saved = fake.listeners("request")[0]
  fake.removeAllListeners("request").on("request", (req, res) => { res.writeHead(503); res.end("{}") })
  try {
    const [s, out] = await get("/api/hosts")
    assert.equal(s, 200); assert.match(out.parcaError, /503/)
    assert.equal(out.collectors.find((c) => c.node === "n1").version, "0.1.0")
  } finally { fake.removeAllListeners("request").on("request", saved) }
})

test("bad input is a 400, an unknown app a 404, other methods and paths refused", async () => {
  assert.equal((await get("/api/apps?since=soon"))[0], 400)
  assert.equal((await get("/api/apps?from=5&to=1"))[0], 400)
  assert.equal((await get(`/api/flame?query=${enc("nope:x{}")}`))[0], 400)
  assert.equal((await get(`/api/flame?query=${enc(NETQ)}`))[0], 400)
  assert.equal((await get(`/api/chart?query=${enc(NETQ + "{}")}&by=${enc("a b")}`))[0], 400)
  assert.equal((await get(`/api/function?query=${enc(NETQ + "{}")}`))[0], 400)
  assert.equal((await get(`/api/values?type=${NETQ}&label=${enc("x}")}`))[0], 400)
  assert.equal((await get("/api/app?container=shop&match=(("))[0], 400)
  assert.equal((await get("/api/app"))[0], 400)
  assert.equal((await get("/api/compare?container=shop&a=1.0"))[0], 400)
  assert.equal((await get("/api/compare?container=shop&a=1.0&b=2.0&failOver=lots"))[0], 400)
  assert.equal((await get("/api/app?container=nope"))[0], 404)
  assert.equal((await get("/api/apps", { method: "PUT" }))[0], 405); assert.equal((await get("/", { method: "POST" }))[0], 405)
  assert.equal((await get("/api/constructor"))[0], 404)
  assert.equal((await get("/etc/passwd"))[0], 404)
})

test("function load lines: every function asked, its value and calls per slice", async () => {
  const [s, out] = await get(`/api/fnseries?query=${enc(NETQ + '{version="1.0"}')}&calls=${enc(CALLSQ + '{version="1.0"}')}&fn=main.listProducts&fn=nope&slices=4`)
  assert.equal(s, 200); assert.equal(out.fns["main.listProducts"].length, 4)
  assert.deepEqual(out.fns["main.listProducts"].at(-1), [300e6, 10]); assert.deepEqual(out.fns.nope[0], [0, 0])
  assert.equal((await get(`/api/fnseries?query=${enc(NETQ + "{}")}`))[0], 400)
})

test("one function's steps: per signal, its total, calls and the functions it spent the time in", async () => {
  const [s, out] = await get(`/api/steps?fn=main.handler&query=${enc(NETQ + '{version="1.0"}')}&calls=${enc(CALLSQ + '{version="1.0"}')}`)
  assert.equal(s, 200); assert.equal(out.parts.length, 1)
  assert.equal(out.parts[0].total, 300e6); assert.equal(out.parts[0].calls, 10)
  assert.deepEqual(out.parts[0].steps, [{ fn: "main.listProducts", v: 300e6, calls: 10 }])
  assert.equal((await get(`/api/steps?query=${enc(NETQ + "{}")}`))[0], 400)
})

test("waits per destination port, and the SDK's db calls per operation (quoted values escaped)", async () => {
  const [s, out] = await get(`/api/dests?fn=main.handler&query=${enc(NETQ + '{version="1.0"}')}&calls=${enc(CALLSQ + '{version="1.0"}')}`)
  assert.equal(s, 200); assert.deepEqual(out.dests, [{ value: "5432", port: "5432", ns: 300e6, calls: 10 }])
  const [s2] = await get(`/api/dests?fn=main.handler&label=operation&query=${enc('prioby_async:async_wait:nanoseconds:calls:count:delta{version="1.0"}')}`)
  assert.equal(s2, 200)
  assert.equal((await get(`/api/dests?fn=main.handler&label=comm&query=${enc(NETQ + "{}")}`))[0], 400)
})

test("flame graph bottom-up and with frames hidden; a bad hide pattern is a 400", async () => {
  const q = enc(NETQ + '{version="1.0"}')
  const [, up] = await get(`/api/flame?query=${q}&invert=1`)
  assert.equal(up.tree.c[0].n, "main.listProducts"); assert.equal(up.tree.c[0].c[0].n, "main.handler")
  const [, hid] = await get(`/api/flame?query=${q}&hide=${enc("^main\\.handler$")}`)
  assert.equal(hid.tree.c[0].n, "main.listProducts")
  assert.equal((await get(`/api/flame?query=${q}&hide=${enc("(")}`))[0], 400)
})

test("one app: each function's own time per signal, and the page's settings", async () => {
  const [, out] = await get("/api/app?container=shop&version=1.0&match=auto")
  assert.equal(out.self.cpu["main.scoreOrders"], 2e9) // no namespace asked: both
  assert.equal(out.self[Object.keys(out.waits)[0]]["main.listProducts"], 300e6)
  const [s, cfg] = await get("/api/config")
  assert.equal(s, 200); assert.deepEqual(cfg, { sourceUrl: null, sourceStrip: null, traceUrl: null })
})

test("latency: one function's calls per bucket and its percentiles", async () => {
  const [s, out] = await get(`/api/latency?fn=main.listProducts&query=${enc(NETQ + '{version="1.0"}')}&calls=${enc(CALLSQ + '{version="1.0"}')}`)
  assert.equal(s, 200); assert.deepEqual(out.buckets, [{ le: 33554432, calls: 10, ns: 300e6 }])
  assert.equal(out.p50, 33554432); assert.equal(out.p99, 33554432)
})

test("slowest calls: slowest first, each with its function, start in ms, port and kind", async () => {
  const [s, out] = await get(`/api/slow?match=${enc("^main\\.")}&query=${enc('prioby_slow:net_wait:nanoseconds:calls:count:delta{version="1.0"}')}`)
  assert.equal(s, 200)
  assert.deepEqual(out.calls[0], { start: 1700000000000, ns: 45e6, dport: "5432", phase: "", proto: "", reply: "", fn: "main.listProducts" })
  assert.equal(out.calls[1].reply, "none")
})

test("routes: incoming requests per route with errors and percentiles from the buckets", async () => {
  const [s, out] = await get(`/api/routes?query=${enc('prioby_in:request_time:nanoseconds:requests:count:delta{version="1.0"}')}&calls=${enc('prioby_in:requests:count:requests:count:delta{version="1.0"}')}`)
  assert.equal(s, 200)
  assert.deepEqual(out.routes[0], { route: "GET /orders/:id", ns: 124e6, requests: 9, errors: 1, p50: 4194304, p95: 134217728, p99: 134217728 })
  assert.equal(out.routes[1].route, "POST /pay")
})

test("pprof: the merged profile of a query, gzipped, as a download", async () => {
  const r = await fetch(`${base}/api/pprof?query=${enc(NETQ + '{version="1.0"}')}&since=15m`)
  assert.equal(r.status, 200); assert.equal(r.headers.get("content-type"), "application/vnd.google.protobuf")
  assert.match(r.headers.get("content-disposition"), /^attachment; filename="prioby_net-net_wait-.+\.pb\.gz"$/)
  const b = Buffer.from(await r.arrayBuffer())
  assert.deepEqual([...b.subarray(0, 2)], [0x1f, 0x8b])
  const { parseProfile } = await import("../tools/compare/compare.mjs")
  assert.equal(parseProfile(b).find((s) => s.frames[0].fn === "main.listProducts").value, 300e6)
  assert.equal((await get(`/api/pprof?query=${enc(NETQ + '{version="9"}')}`))[0], 404) // Parca answers with an empty profile
  assert.equal((await get(`/api/pprof?query=${enc("nope:x{}")}`))[0], 400)
})

test("metrics: Prometheus gauges per app and per function of its own code", async () => {
  const [s, text] = await get("/metrics")
  assert.equal(s, 200)
  assert.match(text, /^# TYPE prioby_app_wait_seconds gauge$/m)
  assert.match(text, /^prioby_app_wait_seconds\{container="shop",version="1\.0",kind="network"\} 0\.3$/m)
  assert.match(text, /^prioby_app_calls\{container="shop",version="1\.0",kind="network"\} 10$/m)
  assert.match(text, /^prioby_function_wait_seconds\{container="shop",version="1\.0",kind="network",function="main\.listProducts"\} 0\.3$/m)
  assert.match(text, /^prioby_function_calls\{container="shop",version="1\.0",kind="network",function="main\.listProducts"\} 10$/m)
  for (const l of text.split("\n").filter((l) => l && !l.startsWith("#"))) assert.match(l, /^[a-z_]+\{([a-z_]+="[^"\\]*",?)+\} [0-9.e+-]+$/)
})

test("a profile too large for the page's memory is refused with what to do, before it is read", async () => {
  const saved = fake.listeners("request")[0], big = gzipSync(Buffer.alloc(v8.getHeapStatistics().heap_size_limit / 40)).toString("base64")
  fake.removeAllListeners("request").on("request", (req, res) => { if (!req.url.startsWith("/api/profiles/query?")) return saved(req, res); res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify({ pprof: big })) })
  try { const [s, { error }] = await get(`/api/flame?query=${enc(NETQ + '{version="big"}')}`); assert.equal(s, 413); assert.match(error, /shorter time range/) } finally { fake.removeAllListeners("request").on("request", saved) }
})

test("SIGTERM ends the page at once, also as a container's first process, for which it does nothing by default", async () => {
  const page = spawn(process.execPath, [new URL("server.mjs", import.meta.url).pathname], { env: { ...process.env, PORT: "0" } })
  await once(page.stdout, "data") // it listens
  page.kill("SIGTERM")
  assert.deepEqual(await once(page, "exit"), [0, null])
})

test("login: off when unset; with UI_USER/UI_PASSWORD or UI_TOKEN every route but /healthz needs it", async () => {
  assert.equal((await get("/api/types"))[0], 200)
  Object.assign(process.env, { UI_USER: "ops", UI_PASSWORD: "s3cret", UI_TOKEN: "tok" })
  try {
    for (const path of ["/", "/app.js", "/api/types", "/api/nope", "/metrics"]) {
      const r = await fetch(base + path)
      assert.equal(r.status, 401, path); assert.match(r.headers.get("www-authenticate"), /^Basic realm="Prioby"/)
    }
    const basic = (u, pw) => ({ headers: { Authorization: `Basic ${Buffer.from(`${u}:${pw}`).toString("base64")}` } })
    assert.equal((await get("/api/types", basic("ops", "wrong")))[0], 401)
    assert.equal((await get("/api/types", { headers: { Authorization: "Bearer nope" } }))[0], 401)
    assert.equal((await get("/api/types", basic("ops", "s3cret")))[0], 200)
    assert.equal((await get("/api/types", { headers: { Authorization: "Bearer tok" } }))[0], 200)
    assert.equal((await get("/healthz"))[0], 200)
    process.env.UI_USERS = "ana:pw1, bo:pw:2" // several logins, one per person (a password may hold a colon)
    assert.equal((await get("/api/types", basic("ana", "pw1")))[0], 200); assert.equal((await get("/api/types", basic("bo", "pw:2")))[0], 200)
    assert.equal((await get("/api/types", basic("ana", "pw:2")))[0], 401)
    delete process.env.UI_USERS
    delete process.env.UI_USER
    const r = await fetch(`${base}/api/types`)
    assert.equal(r.status, 401); assert.equal(r.headers.get("www-authenticate"), 'Bearer realm="Prioby"')
  } finally { for (const k of ["UI_USER", "UI_PASSWORD", "UI_TOKEN", "UI_USERS"]) delete process.env[k] }
})
