#!/usr/bin/env node
// End-to-end test of Prioby on one Docker host: the try-it stack (deploy/compose.yml) with the Prioby UI, the demo
// shop in two builds, a Node.js app with the SDK, a Parca outage. Each scenario is in tests/e2e/README.md.
// usage: node tests/e2e/run.mjs [--keep] [--shots]
//   --keep   leave both stacks running at the end (remove: see README)
//   --shots  also save the UI screenshots to docs/img/ui-*.png
// Needs: Docker with Compose on Linux >= 5.10 with BTF (Docker Desktop works), Node >= 20, ports 7080, 7181, 9180 free.
// Takes about 8 minutes. Writes tests/e2e/results/e2e-<time>.json. Exit 1 if a scenario failed.
import { execFileSync } from "node:child_process"
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"

const ROOT = resolve(dirname(new URL(import.meta.url).pathname), "../..")
const KEEP = process.argv.includes("--keep"), SHOTS = process.argv.includes("--shots")
const ENV = { ...process.env, PARCA_PORT: "7080", UI_PORT: "7181", NODE_NAME: "e2e-node", PRIOBY_CALLS: "main.scoreOrders", PARCA_LINK: "http://localhost:7080" }
const TRY = ["compose", "-p", "prioby-e2e", "-f", "deploy/compose.yml", "--profile", "parca"]
const DEMO = ["compose", "-p", "prioby-e2e-demo", "-f", "deploy/demo/compose.yml", "-f", "tests/e2e/compose.yml"]
const UI = "http://127.0.0.1:7181", SHOP = "http://127.0.0.1:9180", PARCA = "http://127.0.0.1:7080"
const NET = "Waits on the database and other services (network)", FSYNC = "Disk flushes (fsync)", ADB = "Async database calls (SDK)", AHTTP = "Async HTTP calls (SDK)"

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
  stop = !await scenario("S1", "Install: the try-it stack (Parca, agent, collector, UI) starts and turns healthy", async () => {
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
    // Go's HTTP client waits on its own goroutine, so the shipping call is timed (port 8080) but not tied to
    // main.getShippingQuote (docs/support.md); the database call is.
    for (const [fn, key] of [["main.listProducts", "listProducts"]]) {
      const r = row(v1.waits[NET], fn)
      check(r, `${fn} missing from the network waits: ${v1.waits[NET].map((x) => x.fn)}`)
      const app = st[key].totalMs / st[key].calls
      out[fn] = { prioby: ms(r.a.nsPerCall), app: +app.toFixed(2), calls: r.a.calls, appCalls: st[key].calls }
      check(near(r.a.nsPerCall / 1e6, app, 0.15), `${fn}: ${ms(r.a.nsPerCall)} ms per call, the app measured ${app.toFixed(2)} ms (more than 15% apart)`)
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

  await scenario("S6", "Labels: container, version and node on the collector's and the agent's data", async () => {
    const out = {}
    for (const t of ["prioby_fsync:calls:count:calls:count:delta", "parca_agent:samples:count:cpu:nanoseconds:delta"]) {
      const sets = (await series(`${t}{container="demo-shop"}`, ["container", "version", "node"])).map((s) => s.labels)
      check(sets.some((l) => l.version === "1.0" && l.node === "e2e-node"), `${t}: labels ${JSON.stringify(sets)}`)
      out[t.split(":")[0]] = sets
    }
    return out
  })

  await scenario("S7", "CPU per function from the stock agent; calls counted exactly with -calls", async () => {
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

  // ---------- build 2.0: scoreOrders does twice the work ----------
  stop ||= !await scenario("S9", "Compare two builds in the UI: the gate names the function that got slower; an unchanged database call stays within 20%", async () => {
    sh("docker", [...DEMO, "up", "-d", "shop"], { env: { SHOP_VERSION: "2.0", SHOP_CPU_ITERS: "2000000" } })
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
    // waits come from the collector and stopped with the load: equal. CPU: the agent keeps sampling the idle app
    // between the two queries, so its totals may differ by a few samples; per call within 2%, same gate.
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

  await scenario("S12", "The UI in a browser: every page renders its data, and a function's link opens its flame graph in Parca", () => {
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
    return { pages: r.pages, parca: r.parca, screenshots: SHOTS ? "docs/img/ui-*.png" : "not saved (--shots)" }
  })

  await scenario("S13", "Parca outage: the collector keeps its windows, resends them, and drops none", async () => {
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
  if (!KEEP) await scenario("S14", "Remove: both stacks go away and nothing else on the host is touched", () => {
    docker(...DEMO, "down", "-v", "--remove-orphans")
    docker(...TRY, "down", "-v", "--remove-orphans")
    const left = docker("ps", "-a", "--filter", "label=com.docker.compose.project=prioby-e2e", "-q").trim() + docker("ps", "-a", "--filter", "label=com.docker.compose.project=prioby-e2e-demo", "-q").trim()
    check(!left, `containers left: ${left}`)
    const now = docker("ps", "--format", "{{.Names}}").split("\n")
    const gone = before.filter((n) => !now.includes(n))
    check(!gone.length, `containers that were running before and are not now: ${gone}`)
    return { untouched: before.length }
  })
  else log("--keep: remove with: docker compose -p prioby-e2e-demo -f deploy/demo/compose.yml -f tests/e2e/compose.yml down -v; docker compose -p prioby-e2e -f deploy/compose.yml --profile parca down -v")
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
const pg = await b.newPage({ viewport: { width: 1400, height: 1000 } })
pg.on("pageerror", (e) => errors.push(e.message))
pg.on("console", (m) => { if (m.type() === "error") errors.push(m.text()) })
async function page(name, hash, want) {
  await pg.goto(UI + "/" + hash)
  await pg.waitForFunction(() => document.querySelector("#main") && !document.querySelector("#main .loading"), null, { timeout: 120000 })
  const text = await pg.locator("#main").innerText()
  for (const w of want) if (!text.includes(w)) missing.push(name + ": " + w)
  pages[name] = text.length
  await pg.screenshot({ path: "ui-" + name + ".png", fullPage: true })
}
await page("apps", "#/apps", ["demo-shop", "2.0", "e2e-shop-node"])
await page("app", "#/app?container=demo-shop&version=2.0&match=%5Emain%5C.", ["main.listProducts", "main.getShippingQuote", "main.saveReceiptSync", "main.scoreOrders"])
await page("compare", "#/compare?container=demo-shop&a=1.0&b=2.0&failOver=20&match=%5Emain%5C.", ["Gate: fail", "main.scoreOrders"])
await page("sdk", "#/sdk", ["e2e-shop-node", "inuse_space"])
await page("hosts", "#/hosts", ["e2e-node", "Last write to Parca"])
// follow the flame-graph link of main.listProducts to Parca's own page (the link says localhost:7080: the browser here reaches Parca as parca:7070)
await pg.goto(UI + "/#/app?container=demo-shop&version=2.0&match=%5Emain%5C.")
await pg.waitForFunction(() => !document.querySelector("#main .loading"), null, { timeout: 120000 })
const href = await pg.locator("tr", { hasText: "main.listProducts" }).first().locator("a[title='Flame graph in Parca']").getAttribute("href")
const u = new URL(href), parca = { filter: u.searchParams.get("profile_filters"), query: u.searchParams.get("expression_a") }
await pg.goto("http://parca:7070/" + u.search)
await pg.waitForTimeout(8000)
const close = pg.getByRole("button", { name: "Close" }); if (await close.count()) await close.first().click()
const body = await pg.locator("body").innerText()
parca.typeShown = body.includes("prioby_net:net_wait")
if (!parca.typeShown) missing.push("Parca: the profile type prioby_net:net_wait is not preselected")
await pg.screenshot({ path: "ui-parca-link.png" })
await b.close()
console.log(JSON.stringify({ pages, parca, missing, errors: errors.filter((e) => !e.includes("favicon")) }))
process.exit(0)
`
}
