#!/usr/bin/env node
// End-to-end test of Prioby on one Docker host: the try-it stack (deploy/compose.yml) with the Prioby UI, the demo
// shop in two builds, a Node.js app with the SDK, a Parca outage. Each scenario is in tests/e2e/README.md.
// usage: node tests/e2e/run.mjs [--keep] [--shots]
//   --keep   leave both stacks running at the end (remove: see README)
//   --shots  also save the UI screenshots to docs/img/ui-*.png
// Needs: Docker with Compose on Linux >= 5.10 with BTF (Docker Desktop works), Node >= 20, ports 7080, 7181, 9180 free.
// Takes about 7 minutes, longer when it builds the images for the first time. Writes tests/e2e/results/e2e-<time>.json. Exit 1 if a scenario failed.
import { execFileSync } from "node:child_process"
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"

const ROOT = resolve(dirname(new URL(import.meta.url).pathname), "../..")
const KEEP = process.argv.includes("--keep"), SHOTS = process.argv.includes("--shots")
// Every optional collector flag on (S16): what is not supported on this kernel is skipped by the collector and reported.
const OPT = { PRIOBY_LOCK: "true", PRIOBY_FILEIO: "true", PRIOBY_RUNQ: "true", PRIOBY_IN: "true", PRIOBY_CHAN: "true", PRIOBY_GC: "true", PRIOBY_UNIX: "true", PRIOBY_OFF_CPU: "true" }
const ENV = { ...process.env, PARCA_PORT: "7080", UI_PORT: "7181", NODE_NAME: "e2e-node", PRIOBY_CALLS: "main.scoreOrders", ...OPT }
const TRY = ["compose", "-p", "prioby-e2e", "-f", "deploy/compose.yml", "-f", "deploy/compose.build.yml", "--profile", "parca"]
const DEMO = ["compose", "-p", "prioby-e2e-demo", "-f", "deploy/demo/compose.yml", "-f", "tests/e2e/compose.yml"]
const UI = "http://127.0.0.1:7181", SHOP = "http://127.0.0.1:9180", PARCA = "http://127.0.0.1:7080"
const NET = "Waits on the database and other services (network)", FAILED = "Calls that failed (no reply, reset, refused)", DNS = "DNS lookups", FSYNC = "Disk flushes (fsync)", ADB = "Async database calls (SDK)", AHTTP = "Async HTTP calls (SDK)"

const sh = (cmd, args, opts = {}) => execFileSync(cmd, args, { cwd: ROOT, env: { ...ENV, ...opts.env }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: opts.timeout ?? 900e3, maxBuffer: 64e6 })
const docker = (...a) => sh("docker", a)
const sleep = (s) => new Promise((r) => setTimeout(r, s * 1000))
const log = (s) => console.log(`${new Date().toISOString().slice(11, 19)} ${s}`)
async function json(url) { const r = await fetch(url, { signal: AbortSignal.timeout(120e3) }); const b = await r.json(); if (!r.ok) throw new Error(`${url}: ${r.status} ${b.error ?? ""}`); return b }
async function until(what, fn, seconds = 120) {
  let last
  for (const end = Date.now() + seconds * 1e3; Date.now() < end; await sleep(3)) { try { const v = await fn(); if (v) return v } catch (e) { last = e } }
  throw new Error(`timed out after ${seconds} s waiting for ${what}${last ? `: ${last.message}` : ""}`)
}
const check = (ok, msg) => { if (!ok) throw new Error(msg) }
const near = (got, want, tol) => Math.abs(got - want) <= tol * want
const ms = (ns) => +(ns / 1e6).toFixed(2)
const shopStats = () => json(`${SHOP}/stats`)
const nodeStats = () => JSON.parse(docker(...DEMO, "exec", "-T", "shop-node", "node", "-e", "fetch('http://127.0.0.1:8080/stats').then(r=>r.text()).then(console.log)"))
const row = (rows, fn) => rows.find((r) => r.fn === fn)
const enc = encodeURIComponent
// Parca's query_range for one query since the test started, summed by the given labels
const series = async (query, sumBy = [], from = t0, to = Date.now()) => {
  const q = new URLSearchParams({ query, start: new Date(from).toISOString(), end: new Date(to).toISOString(), step: "10s" })
  for (const l of sumBy) q.append("sumBy", l)
  return (await json(`${PARCA}/api/profiles/query_range?${q}`)).series.map((s) => ({ labels: Object.fromEntries(s.labelset.labels.map((l) => [l.name, l.value])), total: s.samples.reduce((t, x) => t + Number(x.value), 0) }))
}

const results = []
let stop = false
async function scenario(id, title, fn) {
  if (stop) { results.push({ id, title, status: "not run" }); log(`SKIP ${id} ${title} (an earlier scenario it needs failed)`); return }
  log(`---- ${id} ${title}`)
  try {
    const detail = await fn()
    const skipped = detail?.skip
    results.push({ id, title, status: skipped ? "skipped" : "pass", detail })
    log(`${skipped ? "SKIP" : "PASS"} ${id} ${JSON.stringify(detail)}`)
  } catch (e) {
    results.push({ id, title, status: "fail", detail: e.message })
    log(`FAIL ${id} ${e.message}`)
    return false
  }
  return true
}

// ---------- preflight ----------
const before = docker("ps", "--format", "{{.Names}}").split("\n").filter(Boolean)
for (const n of ["demo-shop", "e2e-shop-node"]) if (before.includes(n)) { console.error(`container ${n} is running: stop the demo first (docker compose -f deploy/demo/compose.yml down)`); process.exit(2) }
for (const port of [7080, 7181, 9180]) {
  const used = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(1000) }).then(() => true, (e) => e.cause?.code !== "ECONNREFUSED")
  if (used) { console.error(`port ${port} is in use; free it first`); process.exit(2) }
}
const host = { kernel: docker("run", "--rm", "busybox:1.37", "uname", "-r").trim(), arch: docker("version", "-f", "{{.Server.Arch}}").trim(), docker: docker("version", "-f", "{{.Server.Version}}").trim() }
log(`host: Linux ${host.kernel} ${host.arch}, Docker ${host.docker}`)
const t0 = Date.now()

try {
  // ---------- install ----------
  stop = !await scenario("S1", "Install: the try-it stack (Parca, collector, UI) starts and turns healthy", async () => {
    docker(...TRY, "up", "-d", "--build")
    const health = (s) => docker("inspect", "-f", "{{.State.Health.Status}}", docker(...TRY, "ps", "-q", s).trim()).trim()
    await until("prioby healthy", () => health("prioby") === "healthy", 180)
    await until("ui healthy", () => health("ui") === "healthy", 90)
    const types = await until("Parca answering", () => json(`${PARCA}/api/profiles/types`))
    const page = await (await fetch(UI)).text()
    check(page.includes("<title>Prioby</title>"), "the UI page did not load")
    return { services: docker(...TRY, "ps", "--format", "{{.Service}}").trim().split("\n").sort(), parcaTypes: types.types.length }
  })

  await scenario("S2", "Host checks: prioby -check passes on this host and sees Parca and the containers", () => {
    const out = docker(...TRY, "exec", "-T", "prioby", "/prioby", "-check", "-server", "http://parca:7070")
    for (const want of ["ok    Parca server", "ok    container labels: docker", "info  node label: e2e-node"]) check(out.includes(want), `-check output lacks "${want}":\n${out}`)
    return { fails: (out.match(/^FAIL/gm) ?? []).length, warnings: out.split("\n").filter((l) => l.startsWith("warn")) }
  })

  // ---------- the demo app, build 1.0 ----------
  stop ||= !await scenario("S3", "Demo shop 1.0 and the Node.js app with the SDK run under load; the UI lists them", async () => {
    sh("docker", [...DEMO, "up", "-d", "--build"], { env: { SHOP_VERSION: "1.0", SHOP_CPU_ITERS: "1000000" } })
    await until("shop answering", () => shopStats())
    const app = await until("demo-shop 1.0 with network and disk waits in the UI", async () => {
      const a = (await json(`${UI}/api/apps?since=15m`)).apps.find((x) => x.container === "demo-shop" && x.version === "1.0")
      return a?.netCalls > 0 && a?.fsyncCalls > 0 && a
    }, 180)
    await sleep(75) // let the load run
    docker(...DEMO, "stop", "load", "load-node")
    await sleep(25) // the collector writes every 10 s, the SDK every 10 s: let the last windows arrive
    return { nodes: app.nodes, firstSeen: { netCalls: app.netCalls, fsyncCalls: app.fsyncCalls } }
  })

  let v1
  await scenario("S4", "Database and network waits: named per function, time per call matches the app's own timing", async () => {
    v1 = await json(`${UI}/api/app?since=15m&container=demo-shop&version=1.0&match=${encodeURIComponent("^main\\.")}`)
    const st = await shopStats(), out = {}
    // Go's HTTP client writes on its own goroutine: the shipping call is tied to main.getShippingQuote on Linux 6.6 and newer only
    const goCalls = Number(host.kernel.split(".")[0]) + Number(host.kernel.split(".")[1]) / 100 >= 6.06
    for (const [fn, key] of [["main.listProducts", "listProducts"], ...(goCalls ? [["main.getShippingQuote", "getShippingQuote"]] : [])]) {
      const r = row(v1.waits[NET], fn)
      check(r, `${fn} missing from the network waits: ${v1.waits[NET].map((x) => x.fn)}`)
      const app = st[key].totalMs / st[key].calls
      out[fn] = { prioby: ms(r.a.nsPerCall), app: +app.toFixed(2), calls: r.a.calls, appCalls: st[key].calls }
      check(near(r.a.nsPerCall / 1e6, app, 0.15), `${fn}: ${ms(r.a.nsPerCall)} ms per call, the app measured ${app.toFixed(2)} ms (more than 15% apart)`)
      check(near(r.a.calls, st[key].calls, 0.05), `${fn}: ${r.a.calls} calls, the app made ${st[key].calls} (more than 5% apart)`)
    }
    const ports = (await series('prioby_net:calls:count:calls:count:delta{container="demo-shop"}', ["dport"])).map((s) => s.labels.dport)
    check(ports.includes("5432") && ports.includes("8080"), `destination ports ${ports}: want 5432 (Postgres) and 8080 (shipping)`)
    return { ...out, dports: ports.sort() }
  })

  await scenario("S5", "Disk flushes: every fsync counted, named, timed", async () => {
    const st = await shopStats(), r = row(v1.waits[FSYNC], "main.saveReceiptSync")
    check(r, `main.saveReceiptSync missing from the disk flushes: ${v1.waits[FSYNC].map((x) => x.fn)}`)
    const app = st.saveReceiptSync
    check(near(r.a.calls, app.calls, 0.02), `fsync calls ${r.a.calls}, the app made ${app.calls} (more than 2% apart)`)
    check(r.a.nsPerCall / 1e6 <= 1.1 * app.totalMs / app.calls, `fsync ${ms(r.a.nsPerCall)} ms per call is longer than the whole saveReceiptSync (${(app.totalMs / app.calls).toFixed(2)} ms)`)
    return { fsyncs: r.a.calls, appCalls: app.calls, msPerFsync: ms(r.a.nsPerCall), appMsPerCall: +(app.totalMs / app.calls).toFixed(2) }
  })

  await scenario("S6", "Labels: container, version and node on the waits and on the CPU samples", async () => {
    const out = {}
    for (const t of ["prioby_fsync:calls:count:calls:count:delta", "parca_agent:samples:count:cpu:nanoseconds:delta"]) {
      const sets = (await series(`${t}{container="demo-shop"}`, ["container", "version", "node"])).map((s) => s.labels)
      check(sets.some((l) => l.version === "1.0" && l.node === "e2e-node"), `${t}: labels ${JSON.stringify(sets)}`)
      out[t.split(":")[0]] = sets
    }
    return out
  })

  await scenario("S7", "CPU per function; calls counted exactly with -calls", async () => {
    const st = await shopStats(), r = row(v1.cpu, "main.scoreOrders")
    check(r && r.a.share > 0, `main.scoreOrders missing from CPU: ${v1.cpu.map((x) => x.fn)}`)
    if (!r.a.calls) return { skip: "no call counts: this kernel has no uprobe_multi (Linux 6.6+), so -calls is off", share: r.a.share }
    check(near(r.a.calls, st.scoreOrders.calls, 0.02), `scoreOrders calls ${r.a.calls}, the app made ${st.scoreOrders.calls}`)
    return { calls: r.a.calls, appCalls: st.scoreOrders.calls, cpuMsPerCall: ms(r.a.nsPerCall), appMsPerCall: +(st.scoreOrders.totalMs / st.scoreOrders.calls).toFixed(2), share: +r.a.share.toFixed(3) }
  })

  await scenario("S8", "SDK data: async database and HTTP waits per function, and memory, from the Node.js app", async () => {
    const s = (await json(`${UI}/api/sdk?since=15m`)).senders.find((x) => x.service === "e2e-shop-node")
    check(s, "e2e-shop-node is not on the SDK page")
    check(s.container === "e2e-shop-node", `joined to container "${s.container}"`)
    check(s.db.calls > 0 && s.http.calls > 0 && s.memory.includes("inuse_space"), `SDK data: ${JSON.stringify(s)}`)
    const a = await json(`${UI}/api/app?since=15m&container=e2e-shop-node&match=${encodeURIComponent("listProducts|getShippingQuote|renderCatalogRows")}`)
    const st = nodeStats(), out = {}
    for (const [title, fn] of [[ADB, "listProducts"], [AHTTP, "getShippingQuote"]]) {
      const r = row(a.waits[title], fn)
      check(r, `${fn} missing from ${title}: ${a.waits[title].map((x) => x.fn)}`)
      const app = st[fn].totalMs / st[fn].calls
      check(near(r.a.nsPerCall / 1e6, app, 0.2), `${fn}: ${ms(r.a.nsPerCall)} ms per call, the app measured ${app.toFixed(2)} ms`)
      out[fn] = { prioby: ms(r.a.nsPerCall), app: +app.toFixed(2), calls: r.a.calls, appCalls: st[fn].calls }
    }
    const mem = Object.values(a.memory)[0]
    check(mem?.rows.some((r) => r.fn === "renderCatalogRows" && r.shareA > 0), `renderCatalogRows missing from memory: ${JSON.stringify(mem?.rows.map((r) => r.fn))}`)
    return { ...out, memory: Object.keys(a.memory) }
  })

  await scenario("S16", "Optional probes (-lock, -fileio, -runq, -in, -chan, -gc, -unix, -off-cpu): each loads or is skipped with a reason; incoming requests per route match the app", async () => {
    const logs = docker(...TRY, "logs", "prioby")
    const attached = [...logs.matchAll(/probe (\w+) attached/g)].map((m) => m[1]), skipped = [...logs.matchAll(/^.*skipped: .*$/gm)].map((m) => m[0])
    // -fileio and -in need nothing past 5.10 and -lock 5.15 (the host's -check lines): they must load
    for (const p of ["lock_wait", "fileio_wait", "request_time", "offcpu_wait"]) check(attached.includes(p), `probe ${p} not attached: ${skipped.join("; ") || logs.slice(-2000)}`)
    const st = await shopStats(), sel = '{container="demo-shop",version="1.0"}'
    const routes = Object.fromEntries((await series(`prioby_in:requests:count:requests:count:delta${sel}`, ["route"])).map((s) => [s.labels.route, s.total]))
    for (const r of ["GET /db", "GET /net", "POST /disk", "GET /cpu"]) check(routes[r] > 0, `route ${r} missing from prioby_in: ${JSON.stringify(routes)}`)
    check(near(routes["GET /db"], st.listProducts.calls, 0.05), `GET /db: ${routes["GET /db"]} requests, the app served ${st.listProducts.calls} (more than 5% apart)`)
    const writes = (await series(`prioby_fileio:calls:count:calls:count:delta${sel}`, ["op"])).find((s) => s.labels.op === "write")?.total ?? 0
    check(writes > 0, "no file writes in prioby_fileio: POST /disk writes a receipt file")
    // lock, run-queue, channel and GC waits depend on the kernel and the load: counted, not required
    const seen = {}
    for (const [k, t] of [["lock", "prioby_lock"], ["runq", "prioby_runq"], ["chan", "prioby_chan"], ["gc", "prioby_gc"], ["offCpu", "prioby_offcpu"]]) {
      const c = t === "prioby_gc" ? "pauses:count:pauses:count" : "calls:count:calls:count"
      seen[k] = (await series(`${t}:${c}:delta${sel}`).catch(() => [])).reduce((n, s) => n + s.total, 0)
    }
    return { attached, skipped, routes, dbRequests: routes["GET /db"], appDbCalls: st.listProducts.calls, fileWrites: writes, seen }
  })

  await scenario("S17", "Accuracy: a program's own count and clock against the UI, for each way of waiting, next to a busy neighbour", async () => {
    const did = {}, says = {}, out = {}
    for (const c of ["e2e-truth", "e2e-truth-busy"]) {
      const d = JSON.parse(await until(`${c}'s own numbers`, () => docker("logs", c).trim()))
      const a = await json(`${UI}/api/app?since=15m&container=${c}&match=${enc(`^(${Object.keys(d).join("|")})$`)}`)
      Object.assign(did, d)
      for (const fn in d) says[fn] = (title) => row(a.waits[title] ?? [], fn)?.a ?? { calls: 0, ns: 0 }
    }
    const hold = (what, [calls, seconds], got) => {
      out[what] = `${got.calls} calls ${ms(got.ns / got.calls)} ms, itself ${calls} calls ${(1e3 * seconds / calls).toFixed(2)} ms`
      check(Math.abs(got.calls - calls) <= Math.max(2, 0.03 * calls), `${what}: ${out[what]}`)
      check(Math.abs(got.ns / got.calls / 1e6 - 1e3 * seconds / calls) <= Math.max(5, 0.1 * 1e3 * seconds / calls), `${what}: ${out[what]}`)
    }
    for (const fn of ["often", "seldom", "uploads", "in_pieces", "then_idle", "over_tls", "events", "hurries"]) hold(fn, did[fn], says[fn](NET))
    for (const fn of ["gives_up", "is_refused"]) hold(fn, did[fn], says[fn](FAILED))
    // The same request from two functions: the sum is exact, each one's share comes from sampled stacks.
    const [x, y] = ["three_of_four", "one_of_four"].map((fn) => says[fn](NET))
    hold("the same request from two functions", did.three_of_four.map((v, i) => v + did.one_of_four[i]), { calls: x.calls + y.calls, ns: x.ns + y.ns })
    out.share = +(x.calls / (x.calls + y.calls)).toFixed(2)
    check(Math.abs(out.share - 0.75) < 0.2, `three_of_four made 75% of these requests, Prioby says ${100 * out.share}%`)
    const looked = Object.keys(did).reduce((n, fn) => n + says[fn](DNS).calls, 0)
    check(looked >= 0.97 * did.looks_up[0], `${looked} DNS lookups, looks_up alone made ${did.looks_up[0]}`)
    return { ...out, dns: looked }
  })

  // ---------- build 2.0: scoreOrders does five times the work (twice is too few CPU samples in 75 s of load) ----------
  stop ||= !await scenario("S9", "Compare two builds in the UI: the gate names the function that got slower; an unchanged database call stays within 20%", async () => {
    sh("docker", [...DEMO, "up", "-d", "shop"], { env: { SHOP_VERSION: "2.0", SHOP_CPU_ITERS: "5000000" } })
    await until("shop 2.0 answering", () => shopStats())
    docker(...DEMO, "start", "load")
    await until("demo-shop 2.0 in the UI", async () => (await json(`${UI}/api/apps?since=15m`)).apps.some((x) => x.container === "demo-shop" && x.version === "2.0" && x.netCalls > 0), 180)
    await sleep(75)
    docker(...DEMO, "stop", "load")
    await sleep(25)
    const c = await json(`${UI}/api/compare?since=1h&container=demo-shop&a=1.0&b=2.0&failOver=20&match=${encodeURIComponent("^main\\.")}`)
    check(c.regressions.some((r) => r.startsWith("main.scoreOrders:")), `gate did not flag main.scoreOrders: ${JSON.stringify(c.regressions)}`)
    const lp = row(c.waits[NET], "main.listProducts")
    check(lp && near(lp.b.nsPerCall, lp.a.nsPerCall, 0.2), `listProducts changed by more than 20%: ${JSON.stringify(lp)}`)
    const so = row(c.cpu, "main.scoreOrders")
    return { regressions: c.regressions, scoreOrdersCpuUsPerCall: [so.a.nsPerCall, so.b.nsPerCall].map((v) => v && Math.round(v / 1e3)), listProductsMs: [ms(lp.a.nsPerCall), ms(lp.b.nsPerCall)] }
  })

  await scenario("S10", "Compare in CI: compare.mjs gives the UI's numbers and exits 1 on the regression", async () => {
    const dir = mkdtempSync(join(tmpdir(), "prioby-e2e-"))
    const args = ["tools/compare/compare.mjs", "--parca", PARCA, "--container", "^demo-shop$", "--a", "version=1.0", "--b", "version=2.0", "--since", "1h", "--match", "^main\\.", "--fail-over", "20", "--out", dir]
    let code = 0
    try { sh(process.execPath, args) } catch (e) { code = e.status }
    check(code === 1, `compare.mjs exited ${code}, want 1`)
    const cli = JSON.parse(readFileSync(join(dir, readdirSync(dir).find((f) => f.endsWith(".json"))), "utf8"))
    const ui = await json(`${UI}/api/compare?since=1h&container=demo-shop&a=1.0&b=2.0&failOver=20&match=${encodeURIComponent("^main\\.")}`)
    // the waits stopped with the load: equal. CPU: the idle app still gets a sample now and then, also between the two
    // queries; per call within 2%, same gate.
    check(JSON.stringify(cli.waits) === JSON.stringify(ui.waits), `waits differ:\nCLI ${JSON.stringify(cli.waits)}\nUI  ${JSON.stringify(ui.waits)}`)
    check(JSON.stringify(cli.regressions.map((r) => r.split(":")[0])) === JSON.stringify(ui.regressions.map((r) => r.split(":")[0])), `gate differs: CLI ${cli.regressions} / UI ${ui.regressions}`)
    for (const r of cli.cpu) {
      const u = row(ui.cpu, r.fn)
      check(u, `${r.fn} in the CLI's CPU table, not in the UI's`)
      for (const w of ["a", "b"]) if (r[w].nsPerCall) check(near(u[w].nsPerCall, r[w].nsPerCall, 0.02), `${r.fn} CPU per call, side ${w}: CLI ${r[w].nsPerCall}, UI ${u[w].nsPerCall}`)
    }
    return { exit: code, rows: cli.cpu.length + Object.values(cli.waits).flat().length, regressions: cli.regressions.length }
  })

  await scenario("S11", "Hosts: the collector's status and checks, and Parca's last data per host", async () => {
    const h = await json(`${UI}/api/hosts?since=15m`)
    const c = h.collectors.find((x) => x.node === "e2e-node")
    check(c, `no collector status: ${JSON.stringify(h.collectors)}`)
    check(!c.checks.some((x) => x.status === "fail"), `failed checks: ${JSON.stringify(c.checks)}`)
    check(Date.now() / 1000 - c.lastWrite < 120 && c.windowsDropped === 0 && c.writeErrors === 0, `status: ${JSON.stringify(c)}`)
    const n = h.nodes.find((x) => x.node === "e2e-node")
    check(n && n.agent > t0 && n.collector > t0, `Parca's data per host: ${JSON.stringify(h.nodes)}`)
    return { version: c.version, seriesWritten: c.seriesWritten, checks: c.checks.map((x) => `${x.status} ${x.name}`) }
  })

  await scenario("S12", "Call paths and history: the flame graph, one function's callers, callees and calls over time, any profile type", async () => {
    const NETW = "prioby_net:net_wait:nanoseconds:calls:count:delta", NETC = "prioby_net:calls:count:calls:count:delta", CPU = "parca_agent:samples:count:cpu:nanoseconds:delta"
    const sel = (t, v) => `${t}{container="demo-shop",version="${v}"}`, r = `from=${t0}&to=${Date.now()}`
    const { tree } = await json(`${UI}/api/flame?${r}&query=${enc(sel(NETW, "1.0"))}`)
    const find = (n, path) => n.n === "main.listProducts" ? [...path, n] : (n.c ?? []).reduce((got, c) => got ?? find(c, [...path, n]), null)
    const path = find(tree, [])
    check(path, "main.listProducts is not in the flame graph of the network waits")
    check(JSON.stringify(path.at(-1).c ?? []).includes("database/sql"), "no database/sql call under main.listProducts in the flame graph")
    const table = row(v1.waits[NET], "main.listProducts")
    const f = await json(`${UI}/api/function?${r}&query=${enc(sel(NETW, "1.0"))}&calls=${enc(sel(NETC, "1.0"))}&fn=main.listProducts`)
    check(near(f.total, table.a.ns, 0.01) && near(f.calls, table.a.calls, 0.01), `function panel ${f.calls} calls ${ms(f.total)} ms, the app table ${table.a.calls} calls ${ms(table.a.ns)} ms`)
    check(f.callers.some((c) => c.fn.startsWith("main.")) && f.callees.some((c) => c.fn.startsWith("database/sql")), `callers ${JSON.stringify(f.callers)} callees ${JSON.stringify(f.callees)}`)
    const sliced = f.points.reduce((t, p) => t + p[2], 0)
    check(near(sliced, f.calls, 0.02), `calls over time add up to ${sliced}, the whole range has ${f.calls}`)
    const c = await json(`${UI}/api/chart?${r}&query=${enc(`${NETC}{container="demo-shop"}`)}&by=version`)
    const parca = await series(`${NETC}{container="demo-shop"}`, ["version"])
    for (const v of ["1.0", "2.0"]) {
      const got = c.series.find((x) => x.labels.version === v)?.points.reduce((t, p) => t + p[1], 0), want = parca.find((x) => x.labels.version === v)?.total
      check(got && near(got, want, 0.01), `chart, version ${v}: ${got} calls, Parca ${want}`)
    }
    const containers = (await json(`${UI}/api/values?${r}&type=${CPU}&label=container`)).values.map((x) => x[0])
    check(containers.includes("demo-shop") && containers.includes("e2e-shop-node"), `CPU by container: ${containers}`)
    return { path: path.map((n) => n.n).slice(-4), calls: f.calls, msPerCall: ms(f.total / f.calls), callers: f.callers.map((x) => x.fn), slices: f.points.length, slicedCalls: sliced }
  })

  await scenario("S13", "The UI in a browser: every page renders its data; flame graphs, the function panel and the build diff work", () => {
    const dir = mkdtempSync(join(tmpdir(), "prioby-e2e-shots-"))
    writeFileSync(join(dir, "shots.mjs"), browserScript())
    docker("rm", "-f", "prioby-e2e-browser")
    let out
    try {
      out = sh("docker", ["run", "--name", "prioby-e2e-browser", "--network", "prioby-e2e_default", "-v", `${dir}:/s`, "-w", "/s", "mcr.microsoft.com/playwright:v1.49.0-noble",
        "sh", "-c", "npm i -s playwright@1.49.0 >/dev/null 2>&1 && node shots.mjs"], { timeout: 600e3 })
    } catch (e) { throw new Error(`browser: ${e.stdout ?? ""}${e.stderr ?? e.message}`) } finally { try { docker("rm", "-f", "prioby-e2e-browser") } catch {} }
    const r = JSON.parse(out.trim().split("\n").at(-1))
    if (SHOTS) for (const f of readdirSync(dir).filter((f) => f.endsWith(".png"))) copyFileSync(join(dir, f), join(ROOT, "docs/img", f))
    check(!r.missing.length, `missing on the pages: ${r.missing.join("; ")}`)
    check(!r.errors.length, `browser errors: ${r.errors.join("; ")}`)
    return { pages: r.pages, clicks: r.clicks, screenshots: SHOTS ? "docs/img/ui-*.png" : "not saved (--shots)" }
  })

  await scenario("S14", "Parca outage: the collector keeps its windows, resends them, and drops none", async () => {
    docker(...DEMO, "start", "load")
    await sleep(15)
    const t1 = Date.now()
    docker(...TRY, "stop", "parca")
    await sleep(40)
    const during = (await json(`${UI}/api/hosts`)).collectors.find((x) => x.node === "e2e-node")
    check(during.pendingWindows > 0 && during.writeErrors > 0, `during the outage: ${JSON.stringify(during)}`)
    docker(...TRY, "start", "parca")
    const after = await until("the pending windows written", async () => { const c = (await json(`${UI}/api/hosts`)).collectors.find((x) => x.node === "e2e-node"); return c?.pendingWindows === 0 && c }, 120)
    check(after.windowsDropped === 0, `windows dropped: ${after.windowsDropped}`)
    const fsyncs = (await series('prioby_fsync:calls:count:calls:count:delta{container="demo-shop"}', [], t1, t1 + 40e3)).reduce((t, s) => t + s.total, 0)
    check(fsyncs > 0, "no fsyncs stored for the outage window: the resent windows are missing")
    docker(...DEMO, "stop", "load")
    return { pendingDuring: during.pendingWindows, writeErrors: after.writeErrors, dropped: after.windowsDropped, fsyncsFromTheOutageWindow: fsyncs }
  })
} finally {
  stop = false
  if (!KEEP) await scenario("S15", "Remove: both stacks go away and nothing else on the host is touched", () => {
    docker(...DEMO, "down", "-v", "--remove-orphans")
    docker(...TRY, "down", "-v", "--remove-orphans")
    const left = docker("ps", "-a", "--filter", "label=com.docker.compose.project=prioby-e2e", "-q").trim() + docker("ps", "-a", "--filter", "label=com.docker.compose.project=prioby-e2e-demo", "-q").trim()
    check(!left, `containers left: ${left}`)
    const now = docker("ps", "--format", "{{.Names}}").split("\n")
    const gone = before.filter((n) => !now.includes(n))
    check(!gone.length, `containers that were running before and are not now: ${gone}`)
    return { untouched: before.length }
  })
  else log("--keep: remove with: docker compose -p prioby-e2e-demo -f deploy/demo/compose.yml -f tests/e2e/compose.yml down -v; docker compose -p prioby-e2e -f deploy/compose.yml -f deploy/compose.build.yml --profile parca down -v")
}

const summary = Object.fromEntries(["pass", "fail", "skipped", "not run"].map((s) => [s, results.filter((r) => r.status === s).length]))
mkdirSync(join(ROOT, "tests/e2e/results"), { recursive: true })
const file = join("tests/e2e/results", `e2e-${new Date(t0).toISOString().replace(/[:.]/g, "-")}.json`)
writeFileSync(join(ROOT, file), JSON.stringify({ started: new Date(t0).toISOString(), minutes: +((Date.now() - t0) / 6e4).toFixed(1), host, summary, results }, null, 2) + "\n")
console.log(`\n${results.map((r) => `${r.status.toUpperCase().padEnd(7)} ${r.id.padEnd(4)} ${r.title}`).join("\n")}\n\n${JSON.stringify(summary)}; saved ${file}`)
process.exit(summary.fail || summary["not run"] ? 1 : 0)

// ---------- the browser part (runs in the Playwright image, on the stack's network) ----------
function browserScript() { return String.raw`
import { chromium } from "playwright"
const UI = "http://ui:7171", missing = [], errors = [], pages = {}
const b = await chromium.launch()
const pg = await b.newPage({ viewport: { width: 1400, height: 1000 }, bypassCSP: true }) // waitForFunction needs eval, which the page's policy forbids
pg.on("pageerror", (e) => errors.push(e.message))
pg.on("console", (m) => { if (m.type() === "error") errors.push(m.text() + " " + m.location().url) })
// the last 15 minutes: the whole test fits, so the charts show its load rather than an empty hour
await pg.addInitScript(() => { if (location.protocol === "http:") localStorage.setItem("prioby.since", "15m") }) // about:blank has no storage
const ready = () => pg.waitForFunction(() => document.querySelector("#main") && !document.querySelector("#main[aria-busy], #main .loading"), null, { timeout: 120000 })
async function open(hash) { // from nothing: the page before stays on screen until the next one is ready
  await pg.goto("about:blank")
  await pg.goto(UI + "/" + hash)
  await ready()
}
async function page(name, hash, want) {
  await open(hash)
  const text = await pg.locator("#main").innerText()
  for (const w of want) if (!text.includes(w)) missing.push(name + ": " + w)
  pages[name] = text.length
  await pg.screenshot({ path: "ui-" + name + ".png", fullPage: true })
}
const APP = "#/app?container=demo-shop&version=2.0&match=%5Emain%5C."
const NETQ = encodeURIComponent('prioby_net:net_wait:nanoseconds:calls:count:delta{container="demo-shop"}')
await page("apps", "#/apps", ["demo-shop", "2.0", "e2e-shop-node"])
// the words are those that the steps in README.md, docs/quickstart.md and docs/how-to-use.md name
// not main.getShippingQuote: it mostly waits, so a short run may give it no CPU sample, and Go's HTTP wait is not tied to it (S4)
await page("app", APP, ["Data from", "Biggest wait in your code", "Peak times", "main.listProducts", "main.saveReceiptSync", "main.scoreOrders", "Flame graphs"])
await page("compare", "#/compare?container=demo-shop&a=1.0&b=2.0&failOver=20&match=%5Emain%5C.", ["2.0 is slower than 1.0", "main.scoreOrders", "Next:"])
await page("sdk", "#/sdk", ["e2e-shop-node", "inuse_space"])
await page("fn", "#/fn?container=demo-shop&version=2.0&fn=main.listProducts", ["What its time is spent on", "Postgres :5432", "How long one call takes", "Its steps", "Called from"])
await page("hosts", "#/hosts", ["Collector on e2e-node", "samples the CPU", "last write"])
await page("explore", "#/explore?query=" + NETQ, ["Flame graph", "prioby_net:net_wait"])
const clicks = {}, want = (name, ok) => { clicks[name] = ok; if (!ok) missing.push(name) }
const boxes = (sel) => pg.waitForFunction((s) => document.querySelectorAll(s + " .fg-n").length > 5, sel, { timeout: 60000 }).then(() => true, () => false)
// Explore: click main.listProducts in the flame graph, its panel names the database call under it
await open("#/explore?query=" + NETQ)
want("explore: flame graph", await boxes("#fg"))
await pg.locator("#fg .fg-n", { hasText: "main.listProducts" }).first().click()
want("explore: panel of the clicked function", await pg.waitForFunction(() => document.querySelector("#fpanel")?.innerText.includes("database/sql"), null, { timeout: 60000 }).then(() => true, () => false))
await pg.locator("#fg .fg-bar input").fill("database/sql")
await pg.evaluate(() => scrollTo(0, 0)) // the header sticks to the top of the view
await pg.screenshot({ path: "ui-explore.png", fullPage: true })
// One app: a function's trace (where its time went, its steps, charts) and a flame graph that opens on click
await open(APP)
want("app: requests per route", await pg.locator("#routes", { hasText: "Requests to this app" }).waitFor({ timeout: 60000 }).then(() => true, () => false))
await pg.locator("button.fnbtn", { hasText: "main.listProducts" }).first().click()
want("app: function panel", await pg.waitForFunction(() => [...document.querySelectorAll(".panel")].some((p) => ["Its steps", "Called by"].every((w) => p.textContent.includes(w)) && p.querySelectorAll("svg.chart").length), null, { timeout: 60000 }).then(() => true, () => false))
await pg.screenshot({ path: "ui-function.png", fullPage: false, clip: await pg.locator(".panel").first().boundingBox().then((b) => ({ x: 0, y: Math.max(0, b.y - 80), width: 1400, height: Math.min(b.height + 120, 1000) })) })
await pg.locator("details.flame summary").first().click()
want("app: flame graph opens", await boxes("details.flame[open]"))
// no link leaves the page (to Parca's own page or anywhere else); container names may contain "parca", so look at hrefs
for (const h of ["#/apps", APP, "#/explore", "#/hosts"]) {
  await open(h)
  const out = await pg.locator("a[href^='http'], a[href^='//']").evaluateAll((as) => as.map((a) => a.href))
  if (out.length) missing.push(h + ": links out of the page: " + out.join(" "))
}
// as a reader's browser has it, with the page's security policy: it refuses nothing that the page needs
const strict = await b.newPage()
strict.on("console", (m) => { if (m.type() === "error") errors.push(m.text()) })
await strict.goto(UI + "/" + APP)
want("app: under the page's security policy", await strict.locator("button.fnbtn", { hasText: "main.listProducts" }).first().waitFor({ timeout: 60000 }).then(() => true, () => false))
want("the theme script runs", !!await strict.locator("html").getAttribute("data-theme"))
await b.close()
console.log(JSON.stringify({ pages, clicks, missing, errors: errors.filter((e) => !e.includes("favicon")) }))
process.exit(0)
`
}
