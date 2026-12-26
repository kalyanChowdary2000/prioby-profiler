// The Prioby page: Apps (an activity monitor), one app, Explore, Compare, SDK data, Health (hosts). Reads only this page's own server (/api/...).
import { H, fmt, int, pct, amount, perCall, flameGraph, timeChart, chartLines, rateFormat, spark, sortValue, bySortValue, timeOf, zone, toLocalInput, rangeOf, dataStart, compareRows,
  ago, mergeApps, groupApps, healthLine, nodeMismatch, gettingStarted, compareWindows, changesOf, aroundChange, inWords, lessOf, compareCommand, buildsOf, fullName, GAP, estimateRuns, waitTotals, ranFor } from "./views.js"

const $ = (s) => document.querySelector(s)

// ---------- the time range: in the URL (since=, or from= and to=), else the menu's remembered choice ----------
// A range dragged on a chart or typed in the From/To fields is from/to; the menu is since.
let custom = null // [from, to] epoch ms
const PRESETS = [...$("#since").options].map((o) => o.value)
const rangeParams = () => custom ? { from: custom[0], to: custom[1] } : { since: $("#since").value }
let ownTime = null // [from, to]: the build on screen has a part of the range to itself (compare.mjs, side.cut): what the page asks of its queries is of that time
const timeOfBuild = ({ cut, from, to }) => cut ? [Date.parse(from), Date.parse(to)] : null
const rangeBounds = () => ownTime ?? pageBounds()
const pageBounds = () => custom ?? (() => { const m = /^(\d+)([mhd])$/.exec($("#since").value); const now = Date.now(); return [now - Number(m[1]) * { m: 6e4, h: 36e5, d: 864e5 }[m[2]], now] })()
// this page's hash with the range r in place of its own
const hashWith = (r) => { const { page, q } = route(); for (const k of ["since", "from", "to"]) q.delete(k); for (const [k, v] of Object.entries(r)) q.set(k, v); return `#/${page}?${q}` }
// a new range goes into the URL, which redraws the page (Back goes to the range before)
function setRange(r) { const h = hashWith(r); if (location.hash === h) render(); else location.hash = h }
const setCustom = (from, to) => setRange(from ? { from, to } : { since: $("#since").value })
// the range of the URL on screen; a URL without one keeps the range there is
function applyRange(q) {
  const r = rangeOf(q, PRESETS)
  if (r?.since) { $("#since").value = r.since; custom = null } else if (r) custom = [r.from, r.to]
  const [from, to] = pageBounds()
  $("#custom").hidden = !custom
  if (custom) $("#custom span").textContent = `${timeOf(from, 864e5)} – ${timeOf(to, 864e5)} ${zone()}` // with the date: a picked range may be any day
  $("#tfrom").value = toLocalInput(from); $("#tto").value = toLocalInput(to)
}
// "Data starts at": when the first slices of the range hold nothing (Parca keeps only so much, or nothing ran)
function coverage(out) {
  const start = dataStart(out)
  if (!start) return ""
  const held = out.to - start, len = held >= 36e5 ? `${fmt(held / 36e5, 1)} h` : `${Math.max(1, Math.round(held / 6e4))} min`
  return `<p class="small muted coverage">Data in this range starts at <b>${timeOf(start, out.to - out.from)}</b> ${H(zone())} (its last ${len}): Parca holds nothing earlier, or nothing ran then. The charts are empty before it.</p>`
}

const ownTimeNote = () => ownTime ? `<p class="small muted coverage">Its functions are shown from <b>${timeOf(ownTime[0], 864e5)}</b> to <b>${timeOf(ownTime[1], 864e5)}</b> ${H(zone())}, while its pods ran no other build: they keep their names from build to build, and the SDK's data names only the pod.</p>` : ""

async function get(path, params = {}) {
  const qs = new URLSearchParams()
  for (const [k, v] of Object.entries({ ...rangeParams(), ...(ownTime && params.query && { from: ownTime[0], to: ownTime[1] }), ...params })) for (const x of [v].flat()) qs.append(k, x) // an array: the name repeated
  // an app of many containers names each one: more than an address holds (or a proxy lets through), so it goes as a form
  const r = await (`${qs}`.length > 4e3 ? fetch(`api/${path}`, { method: "POST", body: qs }) : fetch(`api/${path}?${qs}`))
  const body = await r.json().catch(() => ({ error: `HTTP ${r.status}` }))
  if (!r.ok || body.error) throw new Error(body.error ?? `HTTP ${r.status}`)
  return body
}
const route = () => { const [path, qs] = location.hash.slice(2).split("?"); return { page: path || "apps", q: new URLSearchParams(qs) } }
// links carry the range on screen
const go = (page, params) => { location.hash = `#/${page}?${new URLSearchParams({ ...params, ...rangeParams() })}` }
const href = (page, params) => `#/${page}?${H(new URLSearchParams({ ...params, ...rangeParams() }))}`
const table = (head, rows, empty = "No data in this time range.") => rows.length
  ? `<div class="card"><table><thead><tr>${head.map(([t, c]) => `<th scope="col" tabindex="0"${c ? ` class="${c}"` : ""}>${t}</th>`).join("")}</tr></thead><tbody>${rows.join("")}</tbody></table></div>`
  : `<p class="muted">${empty}</p>`
const MEMORY = [
  ["Node.js", "inuse_space", "bytes still alive, sampled about once per 32 KiB allocated"],
  ["Python", "window_inuse_space", "with PRIOBY_MEMORY=1 (off by default): bytes still alive of the objects allocated during 0.2 s of every 10 s; not the process's memory"],
  ["Ruby", "window_inuse_space", "with PRIOBY_MEMORY=1 (off by default): bytes still alive of the objects allocated during 0.2 s of every 10 s, one frame per sample; not the process's memory"],
  ["Java", "alloc_space", "bytes allocated (the allocation rate), not what is still alive"],
  [".NET", "alloc_space", "with PRIOBY_MEMORY=1 (off by default): bytes allocated (the allocation rate), not what is still alive"],
  ["Bun", "inuse_space", "the JS heap's total size only, one [JS heap] frame: Bun has no sampling heap profiler, so no memory per function"],
]
// what each profile type is, in words
const TYPE_NAMES = {
  "prioby_net:net_wait": "Waits on the database and other services (Prioby)", "prioby_net:calls": "Network calls (Prioby)",
  "prioby_fsync:fsync_wait": "Disk flush waits (Prioby)", "prioby_fsync:calls": "Disk flushes (Prioby)",
  "prioby_calls:calls": "Function calls (Prioby -calls)", "prioby_async:async_wait": "Async waits (Prioby SDK)", "prioby_async:calls": "Async calls (Prioby SDK)",
  "prioby_memory:inuse_space": "Live memory (Prioby SDK)", "prioby_memory:window_inuse_space": "Memory, sampled 0.2 s windows (Prioby Python/Ruby SDK)", "prioby_memory:alloc_space": "Memory allocated (Prioby SDK)", "prioby_ping:wait": "Health check (ignore)", "prioby_ping:calls": "Health check (ignore)",
  "parca_agent:samples": "CPU time", "parca_agent:wallclock": "Off-CPU and on-CPU time (Parca agent)",
  "prioby_cpu:samples": "JS CPU (Prioby Bun SDK), or CPU of Ruby and Bun (Prioby -ruby-cpu)", "prioby_in:request_time": "Incoming requests: time (Prioby -in)", "prioby_in:requests": "Incoming requests (Prioby -in)",
  "prioby_gc:gc_pause": "Go GC pauses (Prioby -gc)", "prioby_gc:pauses": "Go GC pause count (Prioby -gc)", "prioby_slow:net_wait": "Slowest single calls (Prioby)", "prioby_slow:calls": "Slowest single calls: count (Prioby)",
  "prioby_lock:lock_wait": "Lock waits (Prioby -lock)", "prioby_lock:calls": "Lock wait count (Prioby -lock)", "prioby_fileio:fileio_wait": "File reads and writes (Prioby -fileio)", "prioby_fileio:calls": "File read and write count (Prioby -fileio)",
  "prioby_offcpu:offcpu_wait": "Off-CPU time (Prioby -off-cpu)", "prioby_offcpu:calls": "Off-CPU wait count (Prioby -off-cpu)",
  "prioby_runq:runq_wait": "Waiting for a CPU (Prioby -runq)", "prioby_runq:calls": "Run-queue wait count (Prioby -runq)", "prioby_chan:chan_wait": "Go channel waits (Prioby -chan)", "prioby_chan:calls": "Go channel wait count (Prioby -chan)",
  "fireweave_net:net_wait": "Network waits, old name (before 0.1.0)", "fireweave_net:calls": "Network calls, old name", "fireweave_fsync:fsync_wait": "Disk flush waits, old name", "fireweave_fsync:calls": "Disk flushes, old name",
}
const typeName = (t) => TYPE_NAMES[`${t.name}:${t.sampleType}`] ?? `${t.name} ${t.sampleType} (${t.sampleUnit})`
const types = async () => (await get("types")).types // the server keeps them a minute
// the calls type that goes with a wait type (same name), for time per call
const callsOf = (t, all) => t.sampleType !== "calls" && /^(prioby|fireweave)_/.test(t.name) ? all.find((x) => x.name === t.name && x.sampleType === "calls") : null
const later = [] // work to do once a page's HTML is in place

// ---------- shared pieces ----------
// Two charts over time for a wait: calls per second and time per call.
function waitCharts(query, calls, title) {
  const id = `c${later.length}`
  later.push(async () => {
    const el = document.getElementById(id)
    try {
      const out = await get("chart", { query, calls })
      const [from, to] = rangeBounds()
      timeChart(el.querySelector(".a"), { title: `${title}: calls per second`, series: out.series.map((s) => ({ name: "calls", points: s.points.map(([t, , c]) => [t, c / out.step]) })), format: (v) => `${fmt(v)}/s`, from, to, onRange: setCustom })
      timeChart(el.querySelector(".b"), { title: `${title}: time per call`, series: chartLines(out, { perCallLine: true }), format: (v) => amount(v, out.unit), from, to, onRange: setCustom })
    } catch (e) { el.innerHTML = `<p class="err small">${H(e.message)}</p>` }
  })
  return `<div class="charts" id="${id}"><div class="a"></div><div class="b"></div></div>`
}
function rateChart(query, title) {
  const id = `c${later.length}`
  later.push(async () => {
    const el = document.getElementById(id)
    try {
      const out = await get("chart", { query }), [from, to] = rangeBounds()
      timeChart(el, { title, series: chartLines(out), format: rateFormat(out.unit, out.delta), from, to, onRange: setCustom })
    } catch (e) { el.innerHTML = `<p class="err small">${H(e.message)}</p>` }
  })
  return `<div class="chart1" id="${id}"></div>`
}
// A flame graph that loads when the reader opens it.
function flameToggle(query, label = "Flame graph") {
  const id = `f${later.length}`
  later.push(() => {
    const d = document.getElementById(id)
    d.addEventListener("toggle", async () => {
      if (!d.open || d.dataset.done) return
      d.dataset.done = 1
      const body = d.querySelector(".body")
      body.innerHTML = `<div class="loading">Loading…</div>`
      flameBox(body, { query })
    })
  })
  return `<details class="flame" id="${id}"><summary>${label}</summary><div class="body"></div></details>`
}
const choose = (buttons, one) => buttons.forEach((x) => { x.classList.toggle("on", x === one); x.setAttribute("aria-pressed", x === one) })
// A flame graph with its controls: top-down (from the thread's start) or bottom-up (from where the time is spent,
// up to its callers), and a pattern of frames to leave out (the runtime, a library).
function flameBox(el, params, opts = {}) {
  el.innerHTML = `<div class="toolbar fgctl"><div class="seg" role="group" aria-label="Direction"><button type="button" data-inv="0" class="on" aria-pressed="true" title="From the thread's start down to where the time is spent">Top-down</button><button type="button" data-inv="1" aria-pressed="false" title="From where the time is spent up to its callers">Bottom-up</button></div>
    <input type="search" class="fghide" placeholder="Hide frames (regex, e.g. ^runtime\\.)" aria-label="Hide frames matching"></div><div class="fgbody"></div>`
  const body = el.querySelector(".fgbody"), input = el.querySelector(".fghide")
  let inv = "0"
  const load = async () => {
    body.innerHTML = `<div class="loading">Loading…</div>`
    try { flameGraph(body, await get("flame", { ...params, invert: inv, hide: input.value.trim() }), opts) } catch (e) { body.innerHTML = `<p class="err">${H(e.message)}</p>` }
  }
  el.querySelector(".seg").addEventListener("click", (e) => { const b = e.target.closest("[data-inv]"); if (!b || b.dataset.inv === inv) return; inv = b.dataset.inv; choose(el.querySelectorAll("[data-inv]"), b); load() })
  input.addEventListener("change", load)
  load()
}
// A link to a source line when SOURCE_URL is set (/api/config), else the plain text.
let config = null, knownTypes = null // profile types Parca has (a kind whose probe is off has none: it is left out)
const loadConfig = async () => {
  knownTypes = await get("types").then((r) => new Set(r.types.map((t) => t.id)), () => null)
  return config ??= await get("config").catch(() => ({}))
}
// an app's name in an address: its container's, and on Kubernetes {workload}, its Deployment's (Docker: the container's too)
const appIn = (url, key, app) => url.replaceAll(key, encodeURIComponent(app.split("/").pop())).replaceAll("{workload}", encodeURIComponent(app.split("/")[0]))
function srcLink(container, file, line, text) {
  if (!config?.sourceUrl || !file) return H(text)
  const path = config.sourceStrip ? file.replace(new RegExp(config.sourceStrip), "") : file
  return `<a class="mono" target="_blank" rel="noopener" href="${H(appIn(config.sourceUrl, "{container}", container).replaceAll("{file}", path.replace(/^\//, "")).replaceAll("{line}", line ?? ""))}">${H(text)}</a>`
}
// The function panel: over time, who called it, what it called, its file and lines.
async function functionPanel(el, { query, calls, fn }) {
  el.innerHTML = `<div class="loading">Loading ${H(fn)}…</div>`
  let f
  try { f = await get("function", { query, calls: calls ?? "", fn }) } catch (e) { el.innerHTML = `<p class="err">${H(e.message)}</p>`; return }
  const withCalls = f.calls != null
  const list = (title, rows) => `<h3>${title}</h3>` + table([["Function"], ["Total", "n"], ["Share", "n"], ...(withCalls ? [["Calls", "n"], ["Per call", "n"]] : [])],
    rows.map((r) => `<tr><td class="fn">${H(r.fn)}</td><td class="n">${amount(r.v, f.unit)}</td><td class="n">${pct(r.v / f.total)}</td>${withCalls ? `<td class="n">${int(r.calls)}</td><td class="n">${perCall(r.v, r.calls, f.unit)}</td>` : ""}</tr>`), "None.")
  el.innerHTML = `<div class="panel-head"><b class="mono">${H(fn)}</b> <span class="muted">${amount(f.total, f.unit)}${withCalls ? `, ${int(f.calls)} calls, ${perCall(f.total, f.calls, f.unit)} per call` : ""}</span>
      ${f.file ? `<div class="small mono muted">${H(f.file)}${f.lines.length && !(query.startsWith("parca_agent:") && /\.go$/.test(f.file)) ? ": " + f.lines.map(([l, v]) => `line ${l} (${pct(v / f.total)})`).join(", ") : ""}</div>` : ""}
      <a class="small" href="#/explore?${H(new URLSearchParams({ query, search: fn, ...(ownTime ? { from: ownTime[0], to: ownTime[1] } : rangeParams()) }))}">Open its flame graph</a></div>
    <div class="charts"><div class="a"></div><div class="b"></div></div>
    <div class="grid2"><div>${list("Called from", f.callers)}</div><div>${list("Calls into", f.callees)}</div></div>`
  const [from, to] = rangeBounds()
  timeChart(el.querySelector(".a"), { title: withCalls ? "Calls in each slice of the range" : "Total in each slice of the range", series: [{ name: fn, points: f.points.map(([t, v, c]) => [t, withCalls ? c : v]) }], format: withCalls ? (v) => int(v) : (v) => amount(v, f.unit), from, to, onRange: setCustom })
  if (withCalls) timeChart(el.querySelector(".b"), { title: "Time per call in each slice", series: [{ name: fn, points: f.points.map(([t, v, c]) => [t, c ? v / c : null]) }], format: (v) => amount(v, f.unit), from, to, onRange: setCustom })
}
// A function's life on the app page: where its time went across every signal (CPU, network, disk, the SDK's calls),
// then its steps (the functions it called, each with what it waited on, calls and time per call); click a step to
// follow it down, a crumb to go back. Then its load and time per call over the range.
let fnKind = null // the kind button picked on the app page: { container, k }
let appSignals = null // [{k, label, color, query, callsQ, verb, unit}] of the app on screen, set by app() and fnPage()
// a source file worth showing for fn: from a wait profile or the Bun SDK's JS CPU, never the agent's Go CPU lines, never Go's standard library
// for a function outside it (the collector can stick an inlined library frame's file on the caller)
const stdGo = (f) => /^[a-z0-9_]+(\/[a-z0-9_]+)*\.[^/]*$/.test(f) && !f.startsWith("main.") // net/http.x, database/sql.(*DB).y
const goroot = (file) => /\/go\/src\/[a-z]/.test(file) && !/\/pkg\/mod\//.test(file)
const fileOf = (fn, parts) => parts.find((p) => (p.sig.k !== "cpu" || p.sig.js) && p.file && !(goroot(p.file) && !stdGo(fn)))?.file ?? ""
// The steps of a function, one row per function it calls, a column per kind of work, biggest first.
// link(f): a step's link, or null to drill in place.
function stepsTable(parts, total, link) {
  const by = new Map()
  for (const p of parts) for (const s of p.steps) { const g = by.get(s.fn) ?? { fn: s.fn, k: {} }; g.k[p.sig.k] = { ...s, sig: p.sig }; by.set(s.fn, g) }
  const all = [...by.values()].map((g) => ({ ...g, v: measured(Object.fromEntries(Object.entries(g.k).map(([k, x]) => [k, x.v]))) })).sort((x, y) => y.v - x.v)
  const steps = all.filter((s) => s.v >= total * 0.005).slice(0, 15), small = all.length - steps.length // under 0.5% is noise
  const sigs = parts.map((p) => p.sig).filter((sg) => steps.some((s) => s.k[sg.k]))
  const name = (s) => s.fn === "(itself)" ? `<span class="muted">itself: its own code and its own calls (nothing deeper named)</span>` : link ? `<a class="mono" href="${link(s.fn)}">${H(s.fn)}</a>` : `<button type="button" class="fnbtn" data-step="${H(s.fn)}">${H(s.fn)}</button>`
  const cell = (x) => !x ? `<td class="n muted">—</td>` : `<td class="n">${amount(x.v, "nanoseconds")}${x.calls ? `<div class="small muted">${int(x.calls)} ${x.sig.unit} × <b>${perCall(x.v, x.calls, "nanoseconds")}</b></div>` : ""}</td>`
  return table([["Step (a function it called)"], ...sigs.map((sg) => [`<span class="kind" style="--k:${sg.color}"><i></i>${H(sg.label)}</span>`, "n"]), ["Share of its time", "n"]],
    steps.map((s) => `<tr><td class="fn">${name(s)}</td>${sigs.map((sg) => cell(s.k[sg.k])).join("")}<td class="n"><b>${pct(s.v / total)}</b><div class="stack mini" style="width:${Math.max(4, 120 * s.v / steps[0].v).toFixed(0)}px">${sigs.filter((sg) => s.k[sg.k]).map((sg) => `<span style="--k:${sg.color};flex:${s.k[sg.k].v}" title="${H(sg.label)}: ${amount(s.k[sg.k].v, "nanoseconds")}"></span>`).join("")}</div></td></tr>`), "No steps below it.") +
    `<p class="small muted">Under a time: how many × the time of one.${small ? ` ${small} smaller step${small > 1 ? "s" : ""} (under 0.5% of its time) not shown.` : ""}</p>`
}
const say = (p) => `${amount(p.total, "nanoseconds")} ${p.sig.verb}${p.calls ? ` (${int(p.calls)} ${p.sig.unit}, ${perCall(p.total, p.calls, "nanoseconds")} each)` : ""}`
// The trace of a function in a row of the app page: where its time went, its steps (click to follow), who calls it.
async function lifePanel(el, fn, trail = []) {
  el.innerHTML = `<div class="loading">Tracing ${H(fn)}…</div>`
  const sigs = appSignals
  let out
  try { out = await get("steps", { fn, query: sigs.map((s) => s.query), calls: sigs.map((s) => s.callsQ ?? "") }) } catch (e) { el.innerHTML = `<p class="err">${H(e.message)}</p>`; return }
  const parts = out.parts.map((p, i) => ({ ...p, sig: sigs[i] })).filter((p) => p.total > 0)
  const total = measured(Object.fromEntries(parts.map((p) => [p.sig.k, p.total]))), dup = (p) => parts.some((x) => x.sig.k === "net") && (p.sig.k === "db" || p.sig.k === "http")
  if (!total) { el.innerHTML = `<p class="muted">No data for ${H(fn)} in this time range.</p>`; return }
  const callers = new Map()
  for (const p of parts) for (const c of p.callers) callers.set(c.fn, (callers.get(c.fn) ?? 0) + c.v)
  const file = fileOf(fn, parts)
  const crumb = [...trail, fn].map((f, i, a) => i < a.length - 1 ? `<button type="button" class="linkbtn" data-life="${i}" title="${H(f)}">${H(short(f))}</button> ›` : `<b class="mono">${H(f)}</b>`).join(" ")
  const { q } = route()
  el.innerHTML = `<div class="life">
    <div class="crumbs small">${crumb} · <a href="${fnHref(q.get("container"), q.get("version") ?? "", fn)}">open its own page →</a></div>
    ${file ? `<div class="small mono muted">${srcLink(q.get("container"), file, null, file)}</div>` : ""}
    <h3>Where its time went · ${amount(total, "nanoseconds")} measured</h3>
    <div class="stack">${parts.filter((p) => !dup(p)).map((p) => `<span style="--k:${p.sig.color};flex:${p.total}" title="${H(p.sig.label)}: ${amount(p.total, "nanoseconds")}">${p.total / total > 0.12 ? H(p.sig.label) + " " + pct(p.total / total) : ""}</span>`).join("")}</div>
    <ul class="says">${parts.map((p) => `<li><span class="kind" style="--k:${p.sig.color}"><i></i>${H(p.sig.label)}</span> ${say(p)}${dup(p) ? ` <span class="muted small">(the same waits as Network, seen by the SDK; not added)</span>` : ""}</li>`).join("")}</ul>
    <h3>Its steps · click one to follow it</h3>${stepsTable(parts, total, null)}
    ${callers.size ? `<p class="small muted">Called by: ${[...callers].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([f]) => f === "(root)" ? "the thread's start" : `<button type="button" class="linkbtn" data-step="${H(f)}" title="${H(f)}">${H(short(f))}</button>`).join(", ")}</p>` : ""}
    <h3>Over time</h3><div class="charts"><div class="a"></div><div class="b"></div></div></div>`
  el.querySelector(".life").addEventListener("click", (e) => {
    const s = e.target.closest("[data-step]"), back = e.target.closest("[data-life]")
    if (s) { e.stopPropagation(); lifePanel(el, s.dataset.step, [...trail, fn]) }
    if (back) { e.stopPropagation(); const i = Number(back.dataset.life); lifePanel(el, trail[i], trail.slice(0, i)) }
  })
  try {
    const fs = await Promise.all(parts.map((p) => get("function", { query: p.sig.query, calls: p.sig.k === "cpu" ? "" : p.sig.callsQ ?? "", fn, slices: 30 }))), [from, to] = rangeBounds()
    timeChart(el.querySelector(".a"), { title: "Time in each slice, by kind", series: parts.map((p, i) => ({ name: p.sig.label, color: p.sig.color, points: fs[i].points.map(([t, v]) => [t, v]) })), format: (v) => amount(v, "nanoseconds"), from, to, onRange: setCustom })
    const withC = parts.map((p, i) => [p, fs[i]]).filter(([p, f]) => p.sig.k !== "cpu" && f.calls != null)
    if (withC.length) timeChart(el.querySelector(".b"), { title: "Time per call", series: withC.map(([p, f]) => ({ name: p.sig.label, color: p.sig.color, points: f.points.map(([t, v, c]) => [t, c ? v / c : null]) })), format: (v) => amount(v, "nanoseconds"), from, to, onRange: setCustom })
  } catch (e) { el.querySelector(".charts").innerHTML = `<p class="err small">${H(e.message)}</p>` }
}
const short = (f) => f.length > 60 ? `${f.slice(0, 32)}…${f.slice(-26)}` : f // router.post("/orders/…") (routes/orders.ts): both ends tell functions apart
// Clicking a function name in a table opens its panel in a row below it.
function onFunctionClicks() {
  $("#main").addEventListener("click", (e) => {
    const b = e.target.closest("button.fnbtn")
    if (!b || b.dataset.step) return // a step inside a life panel: the panel handles it
    const tr = b.closest("tr"), next = tr.nextElementSibling
    if (next?.classList.contains("details")) { next.remove(); return }
    const d = document.createElement("tr")
    d.className = "details"
    d.innerHTML = `<td colspan="${tr.children.length}"><div class="panel"></div></td>`
    tr.after(d)
    if (appSignals && b.closest("#fns")) lifePanel(d.querySelector(".panel"), b.dataset.fn)
    else functionPanel(d.querySelector(".panel"), { query: b.dataset.query, calls: b.dataset.calls || null, fn: b.dataset.fn })
  })
}
// Clicking an app row opens it; a summary box scrolls to its section.
function onPageClicks() {
  $("#main").addEventListener("click", (e) => {
    const j = e.target.closest("[data-jump]")
    if (j) { document.getElementById(j.dataset.jump)?.scrollIntoView({ behavior: "smooth" }); return }
    const tr = e.target.closest("tr.go")
    if (tr && !e.target.closest("a")) location.hash = tr.dataset.href
  })
}
const fnButton = (fn, query, calls) => `<button type="button" class="fnbtn" data-fn="${H(fn)}" data-query="${H(query)}" data-calls="${H(calls ?? "")}" title="Over time, callers and callees">${H(fn)}</button>`

// ---------- Apps ----------
// Prioby's and Parca's own (Compose: <project>-parca-1, -parca-agent-1, -prioby-1, -ui-1; Kubernetes: parca-agent, prioby; systemd: prioby.service).
// shortcut: by name only; a user's app named like them is hidden too (the checkbox shows it).
const OWN_STACK = (c) => /parca|prioby/.test(c) && /(^|[-_/])(parca|parca-agent|prioby|ui)(-\d+|-run-[0-9a-f]+)?(\.service)?$/.test(c) // -run-…: docker compose run
// The install commands, as in README.md and docs/how-to-use.md; keep them in step.
const REL = "https://github.com/kalyanChowdary2000/prioby-profiler/releases/download/v1.5.0"
const SETUP = {
  docker: { title: "Get started: one file", sub: "One Linux host with Docker. Parca, the store, comes with it.", lines: ["mkdir prioby && cd prioby", `curl -fsSLO ${REL}/compose.yml`, "echo COMPOSE_PROFILES=parca > .env", "docker compose up -d"], foot: "Then open <b>http://localhost:7171</b>. Remove it: <code>docker compose down</code>." },
  parca: { title: "Another host, or your own Parca", sub: "Prioby sends to a Parca server that already runs: the first host's, or your own.", lines: ["mkdir prioby && cd prioby", `curl -fsSLO ${REL}/compose.yml`, "echo PARCA=10.0.0.5:7070 > .env", "docker compose up -d"], foot: "Use your Parca's address. A Parca agent of your own can stay: Prioby then leaves the CPU to it (docs/existing-parca.md)." },
  k8s: { title: "Kubernetes in 4 steps", sub: "From a clone of the repository. One collector per node.", lines: ["# the Parca server, as Parca documents it", "kubectl apply -f https://github.com/parca-dev/parca/releases/download/v0.30.1/kubernetes-manifest.yaml", "kubectl apply -f deploy/kubernetes/prioby.yaml", "kubectl apply -f deploy/kubernetes/ui.yaml", "kubectl -n parca rollout status deploy/prioby-ui && kubectl -n parca port-forward svc/prioby-ui 7171 &"], foot: "Then open <b>http://localhost:7171</b>. All steps: docs/kubernetes.md." },
}
const setupCode = (k) => SETUP[k].lines.map((l) => l.startsWith("#") ? `<span class="c">${H(l)}</span>` : `<span class="p">$ </span>${H(l)}`).join("\n")
const setupCard = (k = "docker") => `<div class="setup" id="setup"><h2>${SETUP[k].title}</h2><p class="sub">${SETUP[k].sub}</p>
  <div class="seg" role="tablist">${[["docker", "Docker"], ["parca", "Your own Parca"], ["k8s", "Kubernetes"]].map(([v, t]) => `<button type="button" role="tab" data-setup="${v}" class="${v === k ? "on" : ""}" aria-selected="${v === k}">${t}</button>`).join("")}</div>
  <pre><button type="button" class="copy" data-copy="${k}">Copy</button>${setupCode(k)}</pre><p class="foot">${SETUP[k].foot}</p></div>`
// copied puts text on the clipboard and says how that went. A browser gives a page navigator.clipboard only over https and on localhost.
async function copied(text) {
  try {
    if (navigator.clipboard) await navigator.clipboard.writeText(text)
    else {
      const had = document.activeElement, t = document.body.appendChild(Object.assign(document.createElement("textarea"), { value: text }))
      t.select()
      const ok = document.execCommand("copy")
      t.remove()
      had?.focus({ preventScroll: true })
      if (!ok) return "Copy failed"
    }
    return "Copied"
  } catch { return "Copy failed" }
}
function onSetupClicks() {
  $("#setup")?.addEventListener("click", async (e) => {
    const tab = e.target.closest("[data-setup]"), copy = e.target.closest("[data-copy]")
    if (tab) { $("#setup").outerHTML = setupCard(tab.dataset.setup); onSetupClicks() }
    if (copy) copy.textContent = await copied(SETUP[copy.dataset.copy].lines.filter((l) => l[0] !== "#").join("\n")) // zsh takes a pasted comment for a command
  })
}
// The plan's layers: L1 the kernel (Prioby's collector: no code change), L3 the SDK (one line in the app). L2, a faster
// CPU sampling rate, is a setting the data does not show, so it has no badge.
const LAYER = { L1: "L1 kernel: Prioby's eBPF collector. No code change.", L3: "L3 SDK: async calls and memory, sent by the Prioby SDK inside the app." }
const layer = (l) => `<span class="layer ${l}" title="${LAYER[l]}">${l}</span>`
const layerOfKind = (k) => SIGNALS.find((s) => s[0] === k)?.[3] === "SDK" ? "L3" : "L1"
// Click a column title to sort a table by it, again to reverse (the Apps table keeps its own sort).
function onTableSort() {
  document.addEventListener("click", (e) => {
    const th = e.target.closest(".card thead th")
    if (!th || th.classList.contains("sort") || e.target.closest("a, button, input, select")) return
    const body = th.closest("table").tBodies[0], i = th.cellIndex
    if (!body) return
    body.querySelectorAll("tr.details").forEach((d) => d.remove()) // an open function panel belongs to the row above it
    const rows = [...body.rows].map((tr) => [tr, sortValue(tr.cells[i]?.textContent ?? "")]), cur = th.getAttribute("aria-sort")
    const dir = cur === "descending" ? 1 : cur === "ascending" ? -1 : typeof rows[0]?.[1] === "number" ? -1 : 1 // numbers: most first
    th.parentElement.querySelectorAll("th").forEach((x) => x.removeAttribute("aria-sort"))
    th.setAttribute("aria-sort", dir === 1 ? "ascending" : "descending")
    rows.sort(([, a], [, b]) => bySortValue(dir)(a, b)).forEach(([tr]) => body.append(tr))
  })
}
// The Apps page is an activity monitor: one row per app and build, sortable by CPU, memory, network, disk and
// time waiting, each with its activity over the range. Numbers are per second of the range, like Activity Monitor.
const KINDS = { cpu: ["CPU", "var(--cpu)"], mem: ["Memory", "var(--mem)"], net: ["Network", "var(--net)"], disk: ["Disk", "var(--disk)"], wait: ["Waiting", "var(--wait)"] }
const LIVE_MS = 120e3 // data newer than this: the app is live
// per-app figures from the /api/apps answer; d: range length in ms; held: heldOf
const heldOf = (out) => out.to - Math.max(out.from, out.dataFrom ?? out.from) // the part of the range that Parca holds data of: rates are over it
function figures(a, d, buckets, held) {
  const sec = held / 1000, slice = d / buckets
  return { ...a, wait: a.netNs + a.fsyncNs, allocRate: a.allocBytes == null ? null : a.allocBytes / sec, cpuPct: 100 * a.cpuNs / (held * 1e6), netRate: a.netCalls / sec, netPer: a.netCalls ? a.netNs / a.netCalls : null,
    diskRate: a.fsyncCalls / sec, diskPer: a.fsyncCalls ? a.fsyncNs / a.fsyncCalls : null, live: Date.now() - a.last < LIVE_MS,
    // the last slice of the range is still filling: left out of the lines, the peaks and "now"
    series: Object.fromEntries(Object.entries({ cpu: a.spark.cpuNs.map((v) => 100 * v / (slice * 1e6)), net: a.spark.netCalls.map((v) => v / (slice / 1000)), disk: a.spark.fsyncCalls.map((v) => v / (slice / 1000)),
      wait: a.spark.netNs.map((v, i) => (v + a.spark.fsyncNs[i]) / 1e6), netPer: a.spark.netNs.map((v, i) => a.spark.netCalls[i] ? v / a.spark.netCalls[i] : 0) }).map(([k, v]) => [k, v.slice(0, -1)])) }
}
const SORTS = { name: (a) => a.container, cpu: (a) => a.cpuPct, mem: (a) => a.memBytes ?? -1, net: (a) => a.netRate, netPer: (a) => a.netPer ?? -1, disk: (a) => a.diskRate, diskPer: (a) => a.diskPer ?? -1, wait: (a) => a.wait, last: (a) => a.last }
const cpuText = (p) => p >= 10 ? `${fmt(p, 0)}%` : `${fmt(p, 1)}%`
const rate = (r) => r ? (r >= 10 ? `${fmt(r, 0)}/s` : `${fmt(r, 2)}/s`) : "—"
const ms = (ns) => ns == null ? "—" : amount(ns, "nanoseconds")
const bar = (v, max, text, color = "var(--accent)") => `<div class="barcell"><span>${text}</span><div class="track"><i style="--k:${color};width:${max ? Math.max(v ? 3 : 0, 100 * v / max).toFixed(1) : 0}%"></i></div></div>`
// Memory is what each SDK can send (docs/sdk/README.md), labelled as what it is: Node.js its sampled live heap; Python
// and Ruby the objects allocated during 0.2 s of every 10 s still alive (not the process's memory); Java and .NET the
// allocation rate; Bun its JS heap's total
const MEM_WHAT = { live: "Live heap from the Prioby SDK (Node.js: sampled, latest)", heap: "Bun SDK: the JS heap's total size (latest); not per function", window: "Python/Ruby SDK: bytes still alive of the objects allocated during 0.2 s of every 10 s (latest); not the process's memory",
  go: "Go live heap (inuse_space, latest): Parca's scrape of the app's own net/http/pprof" }
const noMem = (a) => a.runtime === "bun" ? "No JS heap total from the Bun SDK in this time range" : "Memory comes from the Prioby SDK: Node.js live heap; Bun its JS heap's total; Python and Ruby a sampled window (PRIOBY_MEMORY=1); Java, and .NET with PRIOBY_MEMORY=1, the allocation rate. Go: its live heap when Parca scrapes its net/http/pprof with a container label (docs/install.md)"
const memCell = (a, max) => a.memBytes != null ? `<span title="${H(MEM_WHAT[a.memKind] ?? "")}">${bar(a.memBytes, max, amount(a.memBytes, "bytes") + ({ window: " window", go: " Go heap", heap: " JS heap" }[a.memKind] ?? ""), "var(--mem)")}</span>`
  : a.allocRate != null ? `<span title="Java/.NET SDK: bytes allocated per second (the allocation rate), not what is still alive">${amount(a.allocRate, "bytes")}/s alloc</span>` : `<span class="muted" title="${H(noMem(a))}">—</span>`
let appsState = { list: [], filter: "", all: false }
const MAX_ROWS = 100 // then "Show all": a cluster can have hundreds of containers
function appsTable() {
  const sort = localStorage.getItem("prioby.sort") || "cpu", dir = localStorage.getItem("prioby.dir") || (sort === "name" ? "asc" : "desc")
  const key = SORTS[sort] ?? SORTS.cpu, list = [...appsState.list].sort((x, y) => { const a = key(x), b = key(y); return (dir === "asc" ? 1 : -1) * (typeof a === "string" ? a.localeCompare(b) : a - b) })
  const max = (f) => Math.max(0, ...list.map(f)), mx = { cpu: max((a) => a.cpuPct), wait: max((a) => a.wait), mem: max((a) => a.memBytes ?? 0) }
  const act = ["mem", "netPer", "diskPer", "name", "last"].includes(sort) ? { mem: "cpu", netPer: "net", diskPer: "disk", name: "cpu", last: "cpu" }[sort] : sort
  const th = (k, t, n = true) => `<th scope="col" class="sort${n ? " n" : ""}" data-sort="${k}"${k === sort ? ` aria-sort="${dir === "asc" ? "ascending" : "descending"}"` : ""} tabindex="0">${t}</th>`
  const f = appsState.filter.toLowerCase(), matching = list.filter((a) => !f || a.container.toLowerCase().includes(f)), shown = appsState.all ? matching : matching.slice(0, MAX_ROWS)
  const rows = shown.map((a) => {
    const link = href("app", { container: a.container, version: a.version, ...(a.namespace ? { namespace: a.namespace } : {}) })
    const tag = a.versions?.length > 1 ? `<span class="tag" title="${H(`${a.versions.length} builds, newest first: ${a.versions.join(", ")}`)}">${H(a.versions[0])} +${a.versions.length - 1}</span>` : a.version ? `<span class="tag">${H(a.version)}</span>` : ""
    return `<tr class="go" data-href="${link}">
      <td><span class="dot${a.live ? " on" : ""}" title="${a.live ? "live: data in the last 2 minutes" : "no data in the last 2 minutes"}"></span>${a.namespace ? `<span class="muted small" title="Kubernetes namespace">${H(a.namespace)}/</span>` : ""}<a href="${link}"><b>${H(a.container)}</b></a> ${tag}<span class="layers">${layer("L1")}${a.sdk ? layer("L3") : ""}</span></td>
      <td class="n">${bar(a.cpuPct, mx.cpu, cpuText(a.cpuPct), "var(--cpu)")}</td>
      <td class="n">${memCell(a, mx.mem)}</td>
      <td class="n">${rate(a.netRate)}</td><td class="n">${ms(a.netPer)}</td><td class="n">${rate(a.diskRate)}</td><td class="n">${ms(a.diskPer)}</td>
      <td class="n">${bar(a.wait, mx.wait, a.wait ? amount(a.wait, "nanoseconds") : "—", "var(--wait)")}</td>
      <td>${spark(a.series[act], KINDS[act][1], { w: 110, h: 26, title: `${KINDS[act][0]} over the range` })}</td>
      <td class="muted small">${ago(a.last)}</td></tr>`
  })
  return `<div class="card"><table><thead><tr>${th("name", "App", false)}${th("cpu", "% CPU")}${th("mem", "Memory")}${th("net", "Net calls")}${th("netPer", "Net per call")}${th("disk", "Disk flushes")}${th("diskPer", "Per flush")}${th("wait", "Time waiting")}<th>Activity · ${KINDS[act][0]}</th>${th("last", "Last data", false)}</tr></thead><tbody>${rows.join("")}</tbody></table></div>` +
    (matching.length > shown.length ? `<p><button type="button" class="iconbtn" id="appsall">Show all ${int(matching.length)} apps</button> <span class="muted small">the first ${MAX_ROWS} by this sort are shown</span></p>` : "") +
    (f && list.length && !matching.length ? `<p class="muted">No app matches “${H(appsState.filter)}”.</p>` : "")
}
function onAppsTable() {
  const redraw = (k) => { const kb = document.activeElement?.matches("th.sort"); $("#apptable").innerHTML = appsTable(); $("#appseg").outerHTML = appsSeg(); if (kb) $(`#apptable th[data-sort="${k}"]`)?.focus() }
  $("#main").addEventListener("click", (e) => {
    if (e.target.closest("#appsall")) { appsState.all = true; $("#apptable").innerHTML = appsTable(); return }
    const th = e.target.closest("th.sort"), seg = e.target.closest("[data-seg]")
    const k = th?.dataset.sort ?? seg?.dataset.seg
    if (!k || !$("#apptable")) return
    const cur = localStorage.getItem("prioby.sort") || "cpu", dir = localStorage.getItem("prioby.dir") || "desc"
    localStorage.setItem("prioby.dir", th && k === cur ? (dir === "asc" ? "desc" : "asc") : k === "name" ? "asc" : "desc")
    localStorage.setItem("prioby.sort", k)
    redraw(k)
  })
}
const appsSeg = () => { const s = localStorage.getItem("prioby.sort") || "cpu"; return `<div class="seg" id="appseg" role="group" aria-label="Sort by">${Object.entries(KINDS).map(([k, [t, c]]) => `<button type="button" data-seg="${k}" class="${k === s ? "on" : ""}" aria-pressed="${k === s}"><i style="background:${c}"></i>${t}</button>`).join("")}</div>` }
const tile = ({ color, label, big, sub = "", link, jump, sparkline = "" }) => {
  const tag = link ? `a href="${link}"` : jump ? `button type="button" data-jump="${jump}"` : "div", end = link ? "a" : jump ? "button" : "div"
  return `<${tag} class="tile" style="--k:${color}"><span class="label">${label}</span>${big}<span class="sub">${sub}</span>${sparkline}</${end}>`
}
// where Parca's data starts, when that is well inside the range: before it there is no data, not no activity
const sum = (arrs) => arrs.length ? arrs[0].map((_, i) => arrs.reduce((t, a) => t + a[i], 0)) : []
// Getting started: what to install and what is missing, step by step (apps: /api/apps' rows; shown: those listed)
const startSteps = (apps, shown) => Promise.all([get("hosts"), types().catch(() => [])]).then(([hosts, ts]) => `<h2>Getting started</h2><div class="checks" aria-live="polite">` +
  gettingStarted({ hosts, types: ts, apps, shown }).map((x) => checkLine(x.ok, H(x.title), H(x.detail), H(x.fix))).join("") + `</div>`, (e) => `<p class="err">${H(e.message)}</p>`)
async function apps() {
  let out
  try { out = await get("apps") } catch (e) { later.push(onSetupClicks); return `<h1>Apps</h1><p class="err">${H(e.message)}</p>` + await startSteps([], 0) + setupCard() }
  const d = out.to - out.from
  const showOwn = localStorage.getItem("prioby.showOwn") === "1", own = out.apps.filter((a) => OWN_STACK(a.container)).length, grouped = localStorage.getItem("prioby.group") !== "0"
  const others = out.apps.filter((a) => showOwn || !OWN_STACK(a.container)), units = others.filter((a) => a.unit).length
  // the host's services (ssh.service, docker.service, ...) would bury the containers: shown when asked for, or when there are no containers
  const showUnits = (localStorage.getItem("prioby.units") ?? (units === others.length ? "1" : "0")) === "1", mine = others.filter((a) => showUnits || !a.unit)
  const list = (grouped ? groupApps(mine, out.buckets) : mine.map((a) => ({ ...a, versions: [a.version].filter(Boolean) }))).map((a) => figures(a, d, out.buckets, heldOf(out)))
  appsState.list = list
  const start = list.length ? "" : await startSteps(out.apps, 0) // no app to show
  later.push(() => {
    $("#appq")?.addEventListener("input", (e) => { appsState.filter = e.target.value; $("#apptable").innerHTML = appsTable() })
    $("#own")?.addEventListener("change", (e) => { localStorage.setItem("prioby.showOwn", e.target.checked ? "1" : "0"); render() })
    $("#units")?.addEventListener("change", (e) => { localStorage.setItem("prioby.units", e.target.checked ? "1" : "0"); render() })
    $("#group")?.addEventListener("change", (e) => { localStorage.setItem("prioby.group", e.target.checked ? "1" : "0"); render() })
    $("#intro")?.addEventListener("click", () => { localStorage.setItem("prioby.intro", localStorage.getItem("prioby.intro") === "0" ? "1" : "0"); render() })
  })
  later.push(onSetupClicks)
  const hosts = new Set(list.flatMap((a) => a.nodes)), live = list.filter((a) => a.live).length
  const cpu = list.reduce((t, a) => t + a.cpuPct, 0), wait = list.reduce((t, a) => t + a.wait, 0), calls = list.reduce((t, a) => t + a.netCalls + a.fsyncCalls, 0)
  const busiest = [...list].sort((x, y) => y.cpuPct - x.cpuPct)[0], waiter = [...list].sort((x, y) => y.wait - x.wait)[0]
  const intro = localStorage.getItem("prioby.intro") !== "0" || !list.length
  return (intro ? `<section class="hero"><div class="pitch"><span class="eyebrow">Prioby · profiler for waits</span><h1>See every app, and the exact function behind every slow wait.</h1>
    <p>CPU profilers miss the time apps spend waiting on databases, other services and the disk. Prioby times every one of those waits in the Linux kernel, names the function that made it, and shows it next to CPU and memory. No code changes, any language.</p>
    <div class="steps"><div><b><span>1</span>Install</b>One file on any Linux host with Docker. No code changes, no agent beside it.</div><div><b><span>2</span>It finds your apps</b>Every container and service: Go, Rust, Java, .NET, Python, Ruby, Node.js.</div><div><b><span>3</span>Read the answer</b>Slowest functions, time per call, peaks, before vs after a deploy.</div></div></div>
    ${setupCard()}</section>` : "") +
    start + coverage(out) + `<div class="tiles">${tile({ color: "var(--accent)", label: "Apps watched", big: `<b>${int(list.length)}</b>`, sub: `<span class="dot${live ? " on" : ""}"></span>${int(live)} live now · ${int(hosts.size)} host${hosts.size === 1 ? "" : "s"}` })}
    ${tile({ color: "var(--cpu)", label: "CPU in use", big: `<b>${cpuText(cpu)}</b>`, sub: `${fmt(cpu / 100, 2)} cores on average`, sparkline: spark(sum(list.map((a) => a.series.cpu)), "var(--cpu)", { w: 200, h: 30, title: "CPU over the range" }) })}
    ${tile({ color: "var(--net)", label: "Calls and flushes timed", big: `<b>${int(calls)}</b>`, sub: "every one measured, not sampled", sparkline: spark(sum(list.map((a) => sum([a.series.net, a.series.disk]))), "var(--net)", { w: 200, h: 30, title: "Calls per second over the range" }) })}
    ${tile({ color: "var(--wait)", label: "Time spent waiting", big: `<b>${wait ? amount(wait, "nanoseconds") : "none"}</b>`, sub: waiter?.wait ? `most: ${H(waiter.container)}` : "databases, services, disk", link: waiter?.wait ? href("app", { container: waiter.container, version: waiter.version, ...(waiter.namespace ? { namespace: waiter.namespace } : {}) }) : null, sparkline: spark(sum(list.map((a) => a.series.wait)), "var(--wait)", { w: 200, h: 30, title: "Waiting over the range" }) })}
    ${busiest ? tile({ color: "var(--disk)", label: "Busiest app", big: `<b class="fn">${H(busiest.container)}</b>`, sub: `${cpuText(busiest.cpuPct)} CPU · open it →`, link: href("app", { container: busiest.container, version: busiest.version, ...(busiest.namespace ? { namespace: busiest.namespace } : {}) }) }) : ""}</div>
    <div class="introbar"><h2 style="margin:0">Activity monitor</h2><button type="button" class="iconbtn" id="intro">${intro ? "Hide intro" : "Show getting started"}</button></div>
    <p class="lead">Every container and service on your hosts, one row per app. ${layer("L1")} the kernel measured it, no code change; ${layer("L3")} the app also sends SDK data (Node.js, Python, Ruby, Java, .NET: one line, docs/sdk). Sort by CPU, memory, network, disk or time waiting (or click any column), and click an app to see what it is doing.</p>
    <div class="toolbar">${appsSeg()}<input id="appq" type="search" placeholder="Filter apps" aria-label="Filter apps by name" size="22" value="${H(appsState.filter)}">
    <label class="check" title="One row per app, its builds folded into it (newest first); off: one row per build"><input type="checkbox" id="group"${grouped ? " checked" : ""}> Group versions</label>
    ${units ? `<label class="check" title="Programs outside containers, under the systemd unit that runs them"><input type="checkbox" id="units"${showUnits ? " checked" : ""}> Show services of the host (${units})</label>` : ""}
    ${own ? `<label class="check"><input type="checkbox" id="own"${showOwn ? " checked" : ""}> Show Prioby's own containers (${own})</label>` : ""}</div>
    <div id="apptable">${appsTable()}</div>`
}

// ---------- One app ----------
// One page for one app: which signals arrive (Parca's CPU, Prioby's network and disk waits, the SDK's async calls
// and memory), the app's totals with their lines, its peak times, then every function on one list, each with its own
// load line over the range. Live mode refreshes all of it.
const SIGNALS = [ // key in out.waits order, label, color, source
  ["net", "Network", "var(--net)", "Prioby"], ["disk", "Disk", "var(--disk)", "Prioby"], ["db", "DB call", "var(--wait)", "SDK"],
  ["http", "HTTP call", "#f2a600", "SDK"], ["grpc", "gRPC call", "#6a4ce2", "SDK"], ["fs", "File sync", "#8b5e34", "SDK"],
  ["connect", "Connecting", "#008a17", "Prioby"], ["dns", "DNS", "#ee7fac", "Prioby"], ["fail", "Failed calls", "#ec4647", "Prioby"],
  ["stream", "gRPC streams", "#6a4ce2", "Prioby"],
  ["lock", "Lock waits", "#d97706", "Prioby"], ["fileio", "File I/O", "#0e7490", "Prioby"], ["runq", "CPU queue", "#64748b", "Prioby"],
  ["chan", "Channel waits", "#9d174d", "Prioby"], // GC pauses (the last of WAITS) have no function: a line on the app page
]
async function app(q) {
  const version = q.get("version") ?? "", asked = q.get("match") // none: the server picks your code
  let container = q.get("container"), out, all, match = asked ?? "", n = seq
  appNs = q.get("namespace") ?? ""
  try { [out, all] = await Promise.all([get("app", { container, version, namespace: appNs, match: asked ?? "auto", top: 40 }), get("apps"), loadConfig()]); match = asked ?? out.match ?? "" }
  catch (e) { return `<div class="crumb"><a href="#/apps">Apps</a> › ${H(container)}</div><h1>${H(container)}</h1><p class="err">${H(e.message)}</p>` }
  container = fullName(all.apps, container, appNs)
  if (n === seq) ownTime = timeOfBuild(out.sides.a) // else another page is on its way
  const keep = { container, version, ...(appNs ? { namespace: appNs } : {}), ...(asked != null ? { match: asked } : {}) }
  const d = all.to - all.from, mine = all.apps.filter((a) => a.container === container && (!appNs || a.namespace === appNs))
  const versions = [...new Set([...[...mine].sort((x, y) => x.last - y.last).map((a) => a.version).filter(Boolean), ...(version ? [version] : [])])] // oldest first, by last data
  const zero = () => Object.fromEntries(["cpuNs", "netNs", "netCalls", "fsyncNs", "fsyncCalls"].map((k) => [k, new Array(all.buckets).fill(0)]))
  // one record over the builds picked
  const A = figures(mergeApps(mine.filter((a) => !version || a.version === version), { container, version, cpuNs: 0, netNs: 0, netCalls: 0, fsyncNs: 0, fsyncCalls: 0, last: 0, memBytes: null, memKind: null, allocBytes: null, runtime: null, collector: false, sdk: false, nodes: [], spark: zero() }), d, all.buckets, heldOf(all))
  const Q = out.queries, counted = out.cpu.some((r) => r.a.calls), keys = Object.keys(out.waits), KL = { ...KIND_LABEL, cpu: cpuLabel(out) }
  const waitsOf = (i) => out.waits[keys[i]] ?? []
  const sdkRows = waitsOf(2).length + waitsOf(3).length + waitsOf(4).length, mem = Object.entries(out.memory)
  const has = { parca: A.cpuNs > 0, prioby: A.netCalls + A.fsyncCalls > 0 || waitsOf(0).length + waitsOf(1).length > 0, sdk: sdkRows + mem.length > 0 || A.memBytes != null }
  const blind = out.blind // its runtime, when none of the app's own functions are here
  const src = (ok, name, what, none) => `<span class="src ${ok ? "on" : ""}" title="${H(what)}">${ok ? "✓" : "○"} <b>${name}</b> <span class="muted">${ok ? H(what) : H(none)}</span></span>`
  let h = `<div class="crumb"><a href="#/apps">Apps</a> › ${H(container)}</div>
    <div class="apphead"><div><h1>${H(container)}</h1><div class="meta"><span><span class="dot${A.live ? " on" : ""}"></span>${A.live ? "Live" : "Idle"} · last data ${ago(A.last)}</span><span>·</span><span>host ${H(A.nodes.join(", ") || "?")}</span></div></div>
    <div class="spacer"></div><div class="toolbar" style="margin:0">${versions.length ? `<div class="seg" role="group" aria-label="Build">${versions.length > 1 ? `<a href="${href("app", { ...keep, version: "" })}" ${version ? "" : 'class="on" aria-current="true"'}>all builds</a>` : ""}${versions.map((v) => `<a href="${href("app", { ...keep, version: v })}" ${v === version || versions.length === 1 ? 'class="on" aria-current="true"' : ""}>${H(v)}</a>`).join("")}</div>` : ""}
    <a class="iconbtn" href="${href("compare", { container, ...(versions.length > 1 ? { a: versions.at(-2), b: versions.at(-1) } : {}), ...(appNs ? { namespace: appNs } : {}) })}">Did it get slower? →</a></div></div>
    <div class="srcs"><span class="muted small">Data from:</span>${src(has.parca, "CPU", out.sides.a.jsCpu ? "the app's CPU" : "CPU per function", "no CPU data")}${src(has.prioby, "Waits", "network and disk waits per function", "no network or disk waits seen")}${src(has.sdk || sdkCpu(out), "Prioby SDK", `${sdkCpu(out) ? "JS CPU, " : ""}async calls and memory per function`, "not installed (optional, adds async calls and memory)")}</div>${coverage(all)}${ownTimeNote()}`
  const big = [[0, "waiting on databases and services"], [1, "waiting on disk flushes"], [2, "in async database calls"], [3, "in async HTTP calls"], [4, "in gRPC calls"]]
    .flatMap(([i, what]) => waitsOf(i).slice(0, 1).map((r) => ({ ...r, what }))).sort((x, y) => y.a.ns - x.a.ns)[0]
  const hot = out.hot?.[0], hotKind = hot && SIGNALS[keys.indexOf(hot.kind)]
  if (hot && hotKind) h += `<div class="answer"><span class="big" aria-hidden="true">🎯</span><div>Biggest wait in your code: <a class="mono" href="${fnHref(container, version, hot.fn)}">${H(hot.fn)}</a> spent <b>${amount(hot.ns, "nanoseconds")}</b> ${VERBS[hotKind[0]][0]}${hot.calls ? ` over ${int(hot.calls)} ${VERBS[hotKind[0]][1]}, <b>${perCall(hot.ns, hot.calls, "nanoseconds")} each</b>` : ""}.</div></div>`
  else if (blind) h += `<div class="answer"><span class="big" aria-hidden="true">🔎</span><div><b>None of this app's own functions are in this data.</b> ${has.sdk ? "Its SDK is on: in this time range none of them ran long enough to be sampled, or waited for a database or another service." : blind === "Bun" ? `It runs on Bun. The collector names its functions a few seconds after they begin to work, so give the app some traffic. If they do not come: that needs Bun 1.2.23 or newer, and a Prioby collector of v1.4.0 or newer that takes the CPU samples itself. <a href="https://github.com/kalyanChowdary2000/prioby-profiler/blob/main/docs/overview.md#how-bun-is-profiled" target="_blank" rel="noopener">How it works</a>.` : `It runs on ${blind}, which compiles them while it runs, so nobody can name them from outside.`} CPU and waits are right for the app as a whole. Any function below is other code in its container: the C library, or a health check.</div></div>`
  else if (big) h += `<div class="answer"><span class="big" aria-hidden="true">🎯</span><div>Slowest function: <code>${H(big.fn)}</code> spent <b>${amount(big.a.ns, "nanoseconds")}</b> ${big.what}${big.a.calls ? ` over ${int(big.a.calls)} calls, <b>${perCall(big.a.ns, big.a.calls, "nanoseconds")} per call</b>` : ""}.</div></div>`
  const S = A.series, at = (i) => sliceTime(i, all.from, all.to, all.buckets), nowOf = (v) => v.at(-1) ?? 0
  h += `<div class="tiles">${tile({ color: "var(--cpu)", label: "CPU", big: `<b>${cpuText(A.cpuPct)}</b>`, sub: `average · now ${cpuText(nowOf(S.cpu))}`, sparkline: spark(S.cpu, "var(--cpu)", { w: 240, h: 34, title: "CPU over the range" }) })}
    ${tile({ color: "var(--net)", label: "Network calls", big: `<b>${A.netCalls ? ms(A.netPer) : "none"}</b>`, sub: A.netCalls ? `per call · ${rate(A.netRate)} · ${int(A.netCalls)} calls` : A.collector ? "no database or service calls seen" : "not measured: no Prioby collector on its host", sparkline: spark(S.net, "var(--net)", { w: 240, h: 34, title: "Network calls per second" }) })}
    ${tile({ color: "var(--disk)", label: "Disk flushes", big: `<b>${A.fsyncCalls ? ms(A.diskPer) : "none"}</b>`, sub: A.fsyncCalls ? `per flush · ${rate(A.diskRate)} · ${int(A.fsyncCalls)} flushes` : A.collector ? "this app does not flush to disk" : "not measured: no Prioby collector on its host", sparkline: spark(S.disk, "var(--disk)", { w: 240, h: 34, title: "Disk flushes per second" }) })}
    ${A.memBytes != null ? tile({ color: "var(--mem)", label: { live: "Live heap (sampled)", go: "Go live heap", heap: "JS heap (Bun)" }[A.memKind] ?? "Memory, sampled window", big: `<b>${amount(A.memBytes, "bytes")}</b>`, sub: { live: "latest, from the Node.js SDK", go: "latest, from the app's own pprof (Parca scrapes it)", heap: "its total size, latest, from the Bun SDK; not per function" }[A.memKind] ?? "alive of the objects allocated in 0.2 s of every 10 s: not the process's memory" })
      : A.allocRate != null ? tile({ color: "var(--mem)", label: "Memory allocated", big: `<b>${amount(A.allocRate, "bytes")}/s</b>`, sub: "the allocation rate, from the SDK; not what is still alive" })
      : tile({ color: "var(--mem)", label: "Memory", big: "<b>—</b>", sub: A.runtime === "bun" ? "no JS heap total from the Bun SDK in this time range" : A.sdk ? "none from its SDK in this time range (Python, Ruby and .NET send it with PRIOBY_MEMORY=1)" : "needs the Prioby SDK (Node.js, Python, Ruby, Java, .NET), or for Go a pprof scrape (docs/install.md)" })}</div>`
  const peaks = [], first = Math.min(S.cpu.length - 1, Math.floor((d - heldOf(all)) / d * all.buckets)), avgOf = (v) => v.slice(first).reduce((t, x) => t + x, 0) / (v.length - first) // first: the first slice with data
  const pk = (color, title, values, fmtV, avgV) => { const [i, v] = peakOf(values); if (i >= 0 && v > 0) peaks.push(`<div class="peak" style="--k:${color}"><div class="h"><i></i>${title}</div><div class="v">${at(i)}</div><div class="s">${fmtV(v)}${avgV ? ` · ${fmt(v / avgV, 1)}× the average` : ""}</div></div>`) }
  pk("var(--cpu)", "Busiest CPU", S.cpu, (v) => `${cpuText(v)} CPU`, avgOf(S.cpu))
  pk("var(--net)", "Most network calls", S.net, rate, avgOf(S.net))
  pk("var(--wait)", "Slowest network calls", S.netPer, (v) => `${ms(v)} per call`, A.netPer)
  pk("var(--disk)", "Most disk flushes", S.disk, rate, avgOf(S.disk))
  if (peaks.length) h += `<h2>Peak times</h2><div class="peaks">${peaks.join("")}</div>`
  // incoming requests per route (-in): what callers of this app waited for
  const inT = keys.find((t) => t === "Incoming requests")
  if (inT && knownTypes?.has(Q[inT].split("{")[0])) {
    h += `<div id="routes"></div>`
    later.push(async () => {
      const d = await get("routes", { query: Q[inT], calls: Q[inT + " calls"] }).catch(() => null), el = document.getElementById("routes")
      if (el && d?.routes.length) el.innerHTML = `<h2>Requests to this app</h2><p class="lead">Each HTTP/1.x request it answered, from its first bytes in to the last byte of the answer out, per route (ids in the path shown as :id). p50/p95/p99 within a factor of 2 (latency buckets).</p>` +
        table([["Route"], ["Requests", "n"], ["5xx", "n"], ["Average", "n"], ["p50", "n"], ["p95", "n"], ["p99", "n"]], d.routes.map((r) => `<tr><td class="mono">${H(r.route)}</td><td class="n">${int(r.requests)}</td><td class="n">${r.errors ? pct(r.errors / r.requests) : "—"}</td><td class="n"><b>${perCall(r.ns, r.requests, "nanoseconds")}</b></td><td class="n">${le(r.p50)}</td><td class="n">${le(r.p95)}</td><td class="n">${le(r.p99)}</td></tr>`))
    })
  }
  // Go GC pauses (-gc): every goroutine stops, so they belong to the process, not to a function
  const gcT = keys.find((t) => t.startsWith("GC pauses"))
  if (gcT && knownTypes?.has(Q[gcT].split("{")[0])) {
    h += `<p class="small muted" id="gcline"></p>`
    later.push(async () => {
      const g = await get("function", { query: Q[gcT], calls: Q[gcT + " calls"], fn: "[GC stop-the-world]", slices: 4 }).catch(() => null), el = document.getElementById("gcline")
      if (el && g?.total) el.innerHTML = `Go GC pauses (every goroutine stopped): <b>${amount(g.total, "nanoseconds")}</b> over ${int(g.calls)} pauses, ${perCall(g.total, g.calls, "nanoseconds")} each.`
    })
  }
  // every function, every signal, one list
  const rows = [
    ...SIGNALS.flatMap(([k, label, color, source], i) => waitsOf(i).map((r) => ({ k, label, color, source, fn: r.fn, ns: r.a.ns, calls: r.a.calls, query: Q[keys[i]], callsQ: Q[keys[i] + " calls"] }))),
    ...out.cpu.map((r) => ({ k: "cpu", label: KL.cpu, color: "var(--cpu)", source: sdkCpu(out) ? "SDK" : out.sides.a.jsCpu ? "Prioby" : "Parca", fn: r.fn, ns: r.a.ns, calls: r.a.calls || null, query: Q.cpu, callsQ: counted ? Q.calls : null })),
  ].filter((r, _, all) => !(r.fn.endsWith("-fm") && all.some((o) => o.k === r.k && o.fn === r.fn.slice(0, -3)))) // Go's method-value wrapper: the same time as its method
    .sort((x, y) => y.ns - x.ns)
  // one row per function, a column per kind of work: a function's CPU, network and disk side by side
  const byFn = new Map()
  for (const r of rows) { const g = byFn.get(r.fn) ?? { fn: r.fn, by: {} }; g.by[r.k] = r; byFn.set(r.fn, g) }
  // its own time: charged to it as the deepest function of the code shown, not to one it calls (server: self)
  const selfKey = { cpu: "cpu", ...Object.fromEntries(SIGNALS.map(([k], i) => [k, keys[i]])) }
  const ownOf = (g) => measured(Object.fromEntries(Object.keys(g.by).map((k) => [k, Object.hasOwn(out.self?.[selfKey[k]] ?? {}, g.fn) ? out.self[selfKey[k]][g.fn] : 0])))
  const groups = [...byFn.values()].map((g, i) => ({ ...g, id: `ld${i}`, total: measured(g.by), own: Math.min(ownOf(g), measured(g.by)) })) // own: two queries a moment apart, never more than its total
    .sort((x, y) => y.total - x.total)
  const kinds = ["cpu", ...SIGNALS.map((s) => s[0])], present = kinds.filter((k) => rows.some((r) => r.k === k))
  // a column each for CPU, network and disk flushes, like an activity monitor; every other kind in one Other column
  // that names each (a kind button above shows one kind alone, most first)
  const cols = present.filter((k) => ["cpu", "net", "disk"].includes(k)), rest = present.filter((k) => !cols.includes(k))
  const otherCell = (g) => { const ks = rest.filter((k) => g.by[k]); return ks.length ? `<td class="n">${ks.map((k) => `<div class="small nowrap" title="${g.by[k].calls ? `${int(g.by[k].calls)} ${unitOf[k]} × ${perCall(g.by[k].ns, g.by[k].calls, "nanoseconds")}` : ""}"><span class="kind" style="--k:${colorOf[k]}"><i></i>${KIND_LABEL[k]}</span> ${amount(g.by[k].ns, "nanoseconds")}</div>`).join("")}</td>` : `<td class="n muted">—</td>` }
  const max = Math.max(0, ...groups.map((g) => g.total)), colorOf = Object.fromEntries([["cpu", "var(--cpu)"], ...SIGNALS.map(([k, , c]) => [k, c])])
  const whyNone = { cpu: "no CPU samples", net: "no database or service calls seen", disk: "no disk flushes (fsync) seen", db: "async DB calls need the Prioby SDK (Node.js, Python, Ruby, Java, .NET)", http: "async HTTP calls need the Prioby SDK", grpc: "Go gRPC calls are under Network (with no port); other languages need the Prioby SDK", connect: "no TCP connects timed (needs a collector with connect timing)", dns: "no DNS lookups timed (needs a collector with DNS timing)", fail: "no failed calls: every call got its reply", stream: "no Go gRPC streams read", lock: "lock waits need the collector's -lock (off by default)", fileio: "file reads and writes need the collector's -fileio (off by default)", runq: "CPU queue waits need the collector's -runq (off by default)", chan: "channel waits need the collector's -chan (off by default, Go only)" }
  // a kind timed, but none of it in the functions shown (Go resolves DNS in a goroutine of its own, outside your code)
  const timedOf = (k) => (k === "cpu" ? out.unnamed?.cpu : out.unnamed?.[keys[SIGNALS.findIndex((x) => x[0] === k)]])?.a.total ?? 0
  const why = (k) => timedOf(k) ? `${amount(timedOf(k), "nanoseconds")} of ${KL[k]} timed, none of it in the functions shown: it ran outside them${k === "dns" ? " (Go resolves names in a goroutine of its own)" : ""}. Its flame graph below shows where; "all functions" lists them.` : whyNone[k]
  const unitOf = { cpu: "calls", ...Object.fromEntries(Object.entries(VERBS).map(([k, v]) => [k, v[1]])) }
  const cell = (r) => !r ? `<td class="n muted">—</td>` : `<td class="n">${amount(r.ns, "nanoseconds")}${r.calls ? `<div class="small muted">${int(r.calls)} ${unitOf[r.k]} × <b>${perCall(r.ns, r.calls, "nanoseconds")}</b></div>` : ""}</td>`
  // Node.js: libuv makes the calls. Not for a filter of the reader's own, nor for less than 0.5% of the time that the app ran: a health check in the container
  const ran = Math.min(heldOf(all), ranFor([S.cpu, S.net, S.disk], d / all.buckets))
  const nowhere = has.sdk || blind || asked && !asked.startsWith("own-") ? [] : ["net", "disk"].filter((k) => !present.includes(k) && timedOf(k) > 5e3 * ran)
  appSignals = signalsOf(out)
  later.push(() => loadLines(groups, rows))
  const internals = blind && asked == null // nothing of the app itself: what is left is folded away
  h += `${internals ? `<details><summary>Show the internal functions of ${H(blind)} and Linux instead</summary>` : ""}<h2>Functions</h2><p class="lead">Each function once, with what it spent its time on: CPU, network (databases and services), disk flushes, SDK calls. Under a time: how many round trips, flushes or calls, × the time of one. A function's time includes the functions it calls; <b>Its own</b> is the part that is not in another function shown here. <b>Click a function to trace it</b>, or <b>open ↗</b> for its own page.</p>
    <div class="toolbar"><div class="seg" id="fkind" role="group" aria-label="Show"><button type="button" data-kind="" class="on" aria-pressed="true">All <span class="c">${groups.length}</span></button>${kinds.map((k) => { const n = groups.filter((g) => g.by[k]).length; return `<button type="button" data-kind="${k}" aria-pressed="false"${n ? ` title="Functions with ${H(KL[k])} time, most first"` : ` disabled title="${H(why(k))}"`}>${KL[k]} <span class="c">${n}</span>${layer(layerOfKind(k))}</button>` }).join("")}<button type="button" data-kind="own" aria-pressed="false" title="Functions by their own time, most first: where to look first">Its own</button></div>
    ${out.roots.length ? `<span class="muted small">Code:</span>${[...out.roots.filter((r) => r.pattern === match), ...out.roots.filter((r) => r.pattern !== match)].slice(0, 4).map((r) => `<a class="chip${r.pattern === match ? " on" : ""}"${r.pattern === match ? ' aria-current="true"' : ""} href="${href("app", { ...keep, match: r.pattern })}" title="${r.pattern.startsWith("own-") ? "Functions in the app's own source files: not its packages, the runtime or the standard library" : H(r.pattern)}">${H(r.root)}</a>`).join("")}<a class="chip${match ? "" : " on"}"${match ? "" : ' aria-current="true"'} href="${href("app", { ...keep, match: "" })}">all functions</a>` : ""}
    <input type="search" id="fmatch" placeholder="Filter: a name or a regex" aria-label="Only functions matching" size="24" value="${H(asked ?? "")}"></div>` +
    (nowhere.length ? `<p class="small"><b>${nowhere.map((k) => `${amount(timedOf(k), "nanoseconds")} of ${KL[k]}`).join(" and ")} timed, none of it in the functions shown.</b> In Node.js and Python's asyncio, with Java's HttpClient, and in Bun before 1.3.6 or on a kernel before 6.6, these calls run outside your functions: the <a href="https://github.com/kalyanChowdary2000/prioby-profiler/blob/main/docs/sdk/README.md" target="_blank" rel="noopener">Prioby SDK</a> names the function behind each. In any other app they are mostly a health check in the container (wget, curl) or a library's own thread.</p>` : "") +
    `<div id="fns">` + table([["Function"], ["Load over time"], ...cols.map((k) => [`<span class="kind" style="--k:${colorOf[k]}"><i></i>${KL[k]}</span>`, "n"]), ...(rest.length ? [[`<span title="${H(rest.map((k) => KIND_LABEL[k]).join(", "))}">Other</span>`, "n"]] : []), ["<span title=\"Time in its own code and its own calls, not in the functions it calls\">Its own</span>", "n"], ["Time measured", "n"]],
      groups.map((g) => `<tr data-kinds="${[...Object.keys(g.by), ...(g.own ? ["own"] : [])].join(" ")}" data-total="${g.total}" data-own="${g.own}"${kinds.map((k) => g.by[k] ? ` data-${k}="${g.by[k].ns}"` : "").join("")}><td class="fn">${fnButton(g.fn, Q.cpu)} <a class="open" href="${fnHref(container, version, g.fn)}" title="Open its own page">open ↗</a></td><td id="${g.id}" class="ld"><span class="muted small">…</span></td>
        ${cols.map((k) => cell(g.by[k])).join("")}${rest.length ? otherCell(g) : ""}<td class="n">${g.own ? `${amount(g.own, "nanoseconds")}<div class="small muted">${pct(g.own / g.total)}</div>` : '<span class="muted">—</span>'}</td><td class="n"><b>${amount(g.total, "nanoseconds")}</b><div class="stack mini" style="width:${Math.max(4, 120 * g.total / max).toFixed(0)}px">${kinds.filter((k) => g.by[k] && !(g.by.net && (k === "db" || k === "http"))).map((k) => `<span style="--k:${colorOf[k]};flex:${g.by[k].ns}" title="${KL[k]}: ${amount(g.by[k].ns, "nanoseconds")}"></span>`).join("")}</div></td></tr>`), "No functions in this time range.") +
    `<p class="small muted">— : none, or too little to be in that kind's top 40 (then not in its time measured either). Time measured adds up the kinds shown; the SDK's async database and HTTP calls are not added again when the network already timed them.</p>${unnamedNote(out)}</div>${internals ? "</details>" : ""}`
  later.push(() => $("#fmatch")?.addEventListener("change", (e) => go("app", { ...keep, match: e.target.value.trim() })))
  // fn= in the link opens that function's trace
  if (q.get("fn")) later.push(() => [...document.querySelectorAll("#fns button.fnbtn")].find((b) => b.dataset.fn === q.get("fn"))?.click())
  // a kind: only the functions with that kind of time, most of it first; All: by time measured. Kept across Live refreshes.
  later.push(() => $("#fkind")?.addEventListener("click", (e) => {
    const b = e.target.closest("[data-kind]"); if (!b) return
    const k = b.dataset.kind, body = $("#fns tbody")
    if (!body) return
    fnKind = { container, k }
    choose($("#fkind").querySelectorAll("button"), b)
    body.querySelectorAll("tr.details").forEach((d) => d.remove())
    const trs = [...body.querySelectorAll("tr[data-kinds]")]
    trs.sort((x, y) => Number(y.dataset[k || "total"] ?? 0) - Number(x.dataset[k || "total"] ?? 0)).forEach((tr) => { tr.hidden = k && !tr.dataset.kinds.split(" ").includes(k); body.append(tr) })
  }))
  later.push(() => { if (fnKind?.container === container && fnKind.k) $(`#fkind [data-kind="${fnKind.k}"]:not([disabled])`)?.click() })
  // the slowest single calls of the range, each with its function: filled in after the page shows
  if (Q.slow) {
    h += `<div id="slowcalls"></div>`
    later.push(async () => {
      const calls = await get("slow", { query: Q.slow, match }).then((x) => x.calls, () => [])
      const el = $("#slowcalls")
      if (el && calls.length) el.innerHTML = `<h2>Slowest calls</h2><p class="lead">The single slowest calls in this time range, with when they started and the function of yours that made them.</p>` + slowTable(calls, container, version)
    })
  }
  for (const [type, m] of A.memKind === "heap" ? [] : mem) { // Bun's heap total has one frame: the tile shows it
    const qy = Q["memory " + type]
    h += `<h2>Memory per function <span class="muted small">from the SDK</span></h2>` + rateChart(qy, type === "window_inuse_space" ? "Memory alive from the sampled 0.2 s windows, over time" : m.live ? "Memory in use over time" : "Memory allocated over time") +
      table([["Function"], ["Share of memory", "n"]], m.rows.map((r) => `<tr><td class="fn">${fnButton(r.fn, qy)}</td><td class="n">${bar(r.shareA, 1, pct(r.shareA), "var(--mem)")}</td></tr>`))
  }
  if (out.offCpu && !out.offCpu.threshold) h += `<h2>Off-CPU time per function <span class="muted small">Prioby collector, timed</span></h2><p class="lead">Every wait that took a thread of this app off its CPU, whatever for, under each function: the waits above, and locks, sleeps and idle threads. A thread that waits for work shows its whole idle time.</p>` +
    table([["Function"], ["Off-CPU", "n"], ["Waits", "n"], ["Per wait", "n"]], out.offCpu.rows.map((r) => `<tr><td class="fn">${fnButton(r.fn, out.offCpu.query)}</td><td class="n">${amount(r.ns, "nanoseconds")}</td><td class="n">${fmt(r.calls, 0)}</td><td class="n">${r.calls ? amount(r.ns / r.calls, "nanoseconds") : "–"}</td></tr>`))
  else if (out.offCpu) h += `<h2>Off-CPU time per function <span class="muted small">Parca agent, sampled</span></h2><p class="lead">Time threads of this app were off the CPU (waiting) under each function, from the Parca agent's off-CPU samples. The agent records ${pct(out.offCpu.threshold)} of off-CPU events, so each value is its samples × ${fmt(1 / out.offCpu.threshold, 0)}: an estimate, unlike the waits above, which are timed. Idle threads count too.</p>` +
    table([["Function"], ["Off-CPU (estimated)", "n"]], out.offCpu.rows.map((r) => `<tr><td class="fn">${fnButton(r.fn, out.offCpu.query)}</td><td class="n">${amount(r.ns, "nanoseconds")}</td></tr>`))
  // one per kind with functions on this page: CPU, the waits, the SDK's async calls
  const flames = appSignals.filter((sg) => sg.k === "cpu" ? A.cpuNs || out.cpu.length : rows.some((r) => r.k === sg.k) || timedOf(sg.k) > 0)
  if (flames.length) h += `<h2>Flame graphs</h2><p class="lead">The full call paths: each box is a function, its width is its share of the time. Click a box (or Tab to it and press Enter) to zoom in.</p>` + flames.map((sg) => flameToggle(sg.query, `Flame graph: ${sg.label}`)).join("")
  return h
}
// a function's measured time over its kinds: CPU and waits; the SDK's async db/http calls are the network's waits
// seen again when it has network waits, so they are not added twice; a gRPC stream's wait includes its idle time
const measured = (by) => Object.entries(by).reduce((t, [k, r]) => t + ((by.net && (k === "db" || k === "http")) || k === "stream" || k === "chan" ? 0 : r.ns ?? r), 0)
// the load line of each function row: its time measured in each slice; one /api/fnseries call per signal
async function loadLines(groups, rows) {
  const sigs = new Map()
  for (const r of rows) { if (!sigs.has(r.k)) sigs.set(r.k, { query: r.query, fns: [] }); sigs.get(r.k).fns.push(r.fn) }
  const got = await Promise.all([...sigs].map(([k, s]) => get("fnseries", { query: s.query, fn: s.fns }).then((o) => [k, o], () => [k, null])))
  const ok = got.filter(([, o]) => o), first = ok[0]?.[1]
  for (const g of groups) {
    const el = document.getElementById(g.id)
    if (!el) continue
    if (!first) { el.innerHTML = `<span class="muted small">—</span>`; continue }
    const vals = first.fns[Object.keys(first.fns)[0]].map((_, i) => measured(Object.fromEntries(ok.filter(([k, o]) => g.by[k] && o.fns[g.fn]).map(([k, o]) => [k, o.fns[g.fn][i]?.[0] ?? 0]))))
    const [pi, pv] = peakOf(vals), t = (i) => timeOf(first.from + i * first.width, first.width * vals.length, first.width < 6e4)
    const peak = pi >= 0 && pv ? `busiest ${t(pi)}–${t(pi + 1)}` : "no load"
    el.innerHTML = `<div class="ldcell">${spark(vals, "var(--accent)", { w: 130, h: 26, title: `Time measured (CPU and waits) in each slice of the range; ${peak}: ${amount(pv, "nanoseconds")}` })}<span class="muted small">${peak}</span></div>`
  }
}
const peakOf = (v) => v.reduce((b, x, i) => (x > b[1] ? [i, x] : b), [-1, 0])
const sliceTime = (i, from, to, n) => { const t = (x) => timeOf(x, to - from, to - from < 6e4 * n); return `${t(from + i * (to - from) / n)}–${t(from + (i + 1) * (to - from) / n)} ${zone()}` }

// ---------- One function ----------
// Everything about one function of one app, in words that say what each number counts: how many times it ran (exact
// with the collector's -calls, else estimated from its steps, else "not counted"), how long one run takes, what one
// run spends its time on (each database port and service apart, disk flushes, CPU), whether that is normal, who calls
// it, which lines wait, and when it ran.
// prioby_cpu replaces the agent's CPU per function (collect): the Bun SDK's JS CPU (only JavaScript time on the main
// thread), or the CPU of Ruby and Bun from the collector's -ruby-cpu; by its sender (cpuFrom: the series' labels)
const sdkCpu = (out) => out.sides.a.jsCpu && out.sides.a.cpuFrom !== "ruby-collector"
const cpuLabel = (out) => !out.sides.a.jsCpu ? "CPU" : sdkCpu(out) ? "JS CPU (Bun SDK)" : "CPU (Prioby collector)"
const KIND_LABEL = { cpu: "CPU", net: "Network", disk: "Disk flushes", db: "DB call", http: "HTTP call", grpc: "gRPC call", fs: "File sync", connect: "Connecting", dns: "DNS", fail: "Failed calls", stream: "gRPC streams", lock: "Lock waits", fileio: "File I/O", runq: "CPU queue", chan: "Channel waits" }
// per kind: what the time went to, what one is called, and the name of their number where "<kind> <unit>" does not read well
const VERBS = { net: ["waiting on databases and services", "calls"], disk: ["waiting on disk flushes", "flushes", "Disk flushes"], db: ["in async database calls (SDK)", "calls", "DB calls"], http: ["in async HTTP calls (SDK)", "calls", "HTTP calls"], grpc: ["in gRPC calls (SDK)", "calls", "gRPC calls"], fs: ["in file syncs (SDK)", "syncs", "File syncs"],
  connect: ["connecting to databases and services", "connects", "Connects"], dns: ["waiting on DNS lookups", "lookups"], fail: ["in calls that failed (no reply, reset, refused)", "failed calls", "Failed calls"], stream: ["waiting for gRPC stream messages (idle time included)", "messages"],
  lock: ["waiting on locks", "waits", "Lock waits"], fileio: ["reading and writing files", "reads and writes"], runq: ["ready to run, waiting for a CPU", "waits", "CPU queue"], chan: ["waiting on Go channels (idle workers included)", "waits", "Channel waits"] }
const REPLY = { none: "no reply (it gave up)", closed: "closed by the other side", reset: "connection reset", refused: "connection refused", timeout: "connect timed out", error: "network error" }
const PORTS = { 5432: "Postgres", 3306: "MySQL", 6379: "Redis", 27017: "MongoDB", 9042: "Cassandra", 11211: "Memcached", 9092: "Kafka", 5672: "RabbitMQ", 9200: "Elasticsearch", 443: "HTTPS", 80: "HTTP", 50051: "gRPC" }
const portName = (p) => p === "" ? "gRPC calls (Go, no port)" : PORTS[p] ? `${PORTS[p]} :${p}` : `service on :${p}`
// the signals of an app (from /api/app): CPU, then each wait the app can have
function signalsOf(out) {
  const Q = out.queries, keys = Object.keys(out.waits), counted = out.cpu.some((r) => r.a.calls)
  return [{ k: "cpu", label: cpuLabel(out), js: !!out.sides.a.jsCpu, color: "var(--cpu)", query: Q.cpu, callsQ: counted ? Q.calls : null, verb: "running on the CPU", unit: "calls" },
    ...SIGNALS.map(([k, , color], i) => ({ k, label: KIND_LABEL[k], color, query: Q[keys[i]], callsQ: Q[keys[i] + " calls"], verb: VERBS[k][0], unit: VERBS[k][1], counts: VERBS[k][2] ?? `${KIND_LABEL[k]} ${VERBS[k][1]}` })).filter((s) => s.query && (!knownTypes || knownTypes.has(s.query.split("{")[0])))]
}
let appNs = "" // the Kubernetes namespace of the app on screen ("": none)
const fnHref = (container, version, fn) => href("fn", { container, version, fn, ...(appNs ? { namespace: appNs } : {}) })
// What the function tables cannot show, per kind: time in stacks with no named frame (JIT code, a binary with no
// symbols) and the collector's [not unwound] (on a busy host, a 10 s window in which none of a series' calls got its stack;
// CPU: a sample in code that nobody can unwind from outside, or of a process that the collector had not read yet)
function unnamedNote(out) {
  const lines = Object.entries(out.unnamed ?? {}).map(([t, { a }]) => [t === "cpu" ? cpuLabel(out) : t, a]).filter(([, a]) => a.total && (a.unnamed + a.runtime + a.runc + a.notUnwound) / a.total >= 0.05)
    .map(([t, a]) => `${H(t)}: ${[a.unnamed && `${pct(a.unnamed / a.total)} of its ${amount(a.total, "nanoseconds")} in stacks with no named function`, a.runtime && `${pct(a.runtime / a.total)} in stacks named only by libc or the C runtime (getaddrinfo, epoll_wait, pthread_*)`, a.runc && `${pct(a.runc / a.total)} in runc, which starts the container and its health checks`, a.notUnwound && `${pct(a.notUnwound / a.total)} ${t === "CPU" ? "with no readable stack (code that Bun, Deno or PyPy compiled while running, or the first moments of a process: PostgreSQL starts one for each connection)" : "not unwound (busy-host sampling)"}`].filter(Boolean).join(", ")}`)
  return lines.length ? `<p class="small muted">Not in the rows above: ${lines.join("; ")}.</p>` : ""
}
const span = (ms) => ms >= 6e4 ? `${fmt(ms / 6e4, ms % 6e4 ? 1 : 0)} min` : `${ms / 1e3} s`
// a latency histogram: one bar per bucket, its height the share of calls
const histo = (l) => { const max = Math.max(...l.buckets.map((b) => b.calls)); return `<div class="histo">${l.buckets.map((b) => `<span style="--k:${l.sig.color};height:${Math.max(2, 26 * b.calls / max).toFixed(0)}px" title="${b.le ? `${amount(b.le / 2, "nanoseconds")} to ${amount(b.le, "nanoseconds")}` : "longer"}: ${int(b.calls)} calls"></span>`).join("")}</div>` }
// what a slow call was: its kind and where to
const callWhat = (c) => c.reply ? `${c.phase === "connect" ? "connect, " : ""}${REPLY[c.reply] ?? c.reply}` : ({ udp: "DNS lookup", grpc: "gRPC call", "grpc-stream": "gRPC stream message", http: "HTTP request" })[c.proto] ?? (c.phase === "connect" ? "connect" : c.dport ? "round trip" : "gRPC call")
// A search in the tracing tool (TRACE_URL) for the traces around one call: a second either side of it.
function traceLink(container, c) {
  if (!config?.traceUrl) return ""
  const from = Math.floor(c.start) - 1000, to = Math.ceil(c.start + c.ns / 1e6) + 1000
  const url = appIn(config.traceUrl, "{service}", container).replaceAll("{start_us}", from * 1000).replaceAll("{end_us}", to * 1000).replaceAll("{start}", from).replaceAll("{end}", to)
  return ` <a class="open" target="_blank" rel="noopener" href="${H(url)}">traces ↗</a>`
}
const slowTable = (calls, container, version) => table([[`When (${H(zone())})`], ["Function"], ["What"], ["To"], ["Took", "n"]], calls.map((c) => `<tr><td>${timeOf(c.start, rangeBounds()[1] - rangeBounds()[0], true)}</td>
  <td class="fn">${c.fn ? `<a class="mono" href="${fnHref(container, version, c.fn)}">${H(c.fn)}</a>` : "—"}</td><td>${H(callWhat(c))}</td><td>${c.proto === "udp" ? "DNS :53" : c.dport ? H(portName(c.dport)) : "gRPC"}</td><td class="n"><b>${amount(c.ns, "nanoseconds")}</b>${traceLink(container, c)}</td></tr>`))
const le = (v) => v == null ? "> 69 s" : `≤ ${amount(v, "nanoseconds")}` // a percentile, as the bound of its latency bucket
const median = (v) => { const s = [...v].sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)] : null }
async function fnPage(q) {
  const container = q.get("container"), version = q.get("version") ?? "", fn = q.get("fn")
  appNs = q.get("namespace") ?? ""
  const crumb = `<div class="crumb"><a href="#/apps">Apps</a> › <a href="${href("app", { container, version, ...(appNs ? { namespace: appNs } : {}) })}">${H(container)}</a> › function</div><h1 class="mono fnh">${H(fn)}</h1>`
  const n = seq
  let out
  try { [out] = await Promise.all([get("app", { container, version, namespace: appNs, match: "auto", top: 1 }), loadConfig()]) } catch (e) { return crumb + `<p class="err">${H(e.message)}</p>` }
  const sigs = signalsOf(out), Q = out.queries
  appSignals = sigs
  if (n === seq) ownTime = timeOfBuild(out.sides.a)
  // what it spent its time on, per signal (one merge each), and its exact runs when the collector counts them (-calls)
  let st, counted
  try { [st, counted] = await Promise.all([
    get("steps", { fn, query: sigs.map((s) => s.query), calls: sigs.map((s) => s.callsQ ?? "") }),
    Q.calls ? get("function", { query: Q.calls, fn, slices: 12 }).catch(() => null) : null,
  ]) } catch (e) { return crumb + `<p class="err">${H(e.message)}</p>` }
  const parts = st.parts.map((p, i) => ({ ...p, sig: sigs[i] })).filter((p) => p.total > 0)
  if (!parts.length) return crumb + `<p class="muted">${H(fn)} did not run in this time range. Try a longer time range at the top right.</p>`
  const net = parts.find((p) => p.sig.k === "net"), db = parts.find((p) => p.sig.k === "db"), fail = parts.find((p) => p.sig.k === "fail"), fio = parts.find((p) => p.sig.k === "fileio")
  // over time per signal (12 slices of whole 10 s windows), and the network split by destination port
  const [per, dests, ops, callTime, fails, lat, slow, fops] = await Promise.all([
    Promise.all(parts.map((p) => get("function", { query: p.sig.query, calls: p.sig.k === "cpu" ? "" : p.sig.callsQ ?? "", fn, slices: 12 }).then((f) => ({ ...p, f }), () => null))).then((l) => l.filter(Boolean)), // a signal that fails is left out
    net ? get("dests", { query: net.sig.query, calls: net.sig.callsQ ?? "", fn }).then((d) => d.dests).catch(() => []) : [],
    db ? get("dests", { query: db.sig.query, calls: db.sig.callsQ ?? "", fn, label: "operation" }).then((d) => d.dests.filter((x) => x.value)).catch(() => []) : [],
    // exact time per run: the SDK's PRIOBY_COUNT times each counted call (prioby_calls call_time)
    Q.callTime ? get("function", { query: Q.callTime, fn, slices: 4 }).catch(() => null) : null,
    fail ? get("dests", { query: fail.sig.query, calls: fail.sig.callsQ ?? "", fn, label: "reply" }).then((d) => d.dests.filter((x) => x.value)).catch(() => []) : [],
    // how long one call takes: the collector's latency buckets (le), per network kind
    Promise.all(parts.filter((p) => ["net", "connect", "dns", "fail"].includes(p.sig.k) && p.sig.callsQ).map((p) => get("latency", { query: p.sig.query, calls: p.sig.callsQ, fn }).then((l) => ({ ...l, sig: p.sig }), () => null))).then((l) => l.filter((x) => x?.calls)),
    Q.slow ? get("slow", { query: Q.slow, fn, match: out.match ?? "" }).then((x) => x.calls).catch(() => []) : [],
    fio ? get("dests", { query: fio.sig.query, calls: fio.sig.callsQ ?? "", fn, label: "op" }).then((d) => d.dests.filter((x) => x.value)).catch(() => []) : [],
  ])
  if (!per.length) return crumb + `<p class="err">Parca did not answer for ${H(fn)}. Try again, or a shorter time range.</p>`
  // the SDK's async db/http calls of a function that also has network round trips are the same waits seen twice
  const summed = per.filter((p) => !(net && (p.sig.k === "db" || p.sig.k === "http")) && p.sig.k !== "stream" && p.sig.k !== "chan")
  const total = summed.reduce((t, p) => t + p.total, 0)
  const exact = counted?.total > 0 ? counted.total : null, est = exact ? null : estimateRuns(parts), runs = exact ?? est
  const timedRun = exact && callTime?.total > 0 ? callTime.total / exact : null // each run timed start to end
  const perRun = timedRun ?? (runs ? total / runs : null)
  const waits = per.filter((p) => p.sig.k !== "cpu"), mainW = [...waits].sort((a, b) => b.total - a.total)[0], cpu = per.find((p) => p.sig.k === "cpu")
  const width = (mainW ?? per[0]).f.width, pts = (mainW ?? per[0]).f.points
  const tm = (t) => timeOf(t, rangeBounds()[1] - rangeBounds()[0], true)
  // when it ran: the slices with any of its time; runs per slice exact, else its main wait's calls
  const activeIdx = pts.map((_, i) => i).filter((i) => per.some((p) => p.f.points[i]?.[1] > 0))
  const first = activeIdx[0], last = activeIdx.at(-1), activeMin = activeIdx.length * width / 6e4
  // normal vs now: the median time per call of its biggest wait over the slices it ran in, against its latest slice
  const perCallSlices = mainW ? mainW.f.points.filter(([, v, c]) => c >= 5).map(([t, v, c]) => [t, v / c]) : []
  const normal = median(perCallSlices.map(([, x]) => x)), now = perCallSlices.at(-1)?.[1] ?? null, ratio = normal && now ? now / normal : null
  // share of the app
  // every kind of wait of the app's, counted like "measured"
  const kOf = Object.fromEntries(Object.keys(out.waits).map((t, i) => [t, SIGNALS[i]?.[0]])) // WAITS may end with kinds that have no signal (GC, incoming requests)
  const tot = waitTotals(out)
  const appNet = Object.entries(tot).some(([t, v]) => kOf[t] === "net" && v > 0)
  const appWait = Object.entries(tot).reduce((s, [t, v]) => s + (!kOf[t] || (appNet && (kOf[t] === "db" || kOf[t] === "http")) || kOf[t] === "stream" || kOf[t] === "chan" ? 0 : v), 0)
  const fnWait = summed.filter((p) => p.sig.k !== "cpu").reduce((t, p) => t + p.total, 0)
  const cpuShare = cpu && out.cpuTotalNs.a ? cpu.total / out.cpuTotalNs.a : 0, waitShare = appWait ? Math.min(1, fnWait / appWait) : 0
  const file = fileOf(fn, per), lines = waits.flatMap((p) => p.f.lines.map(([l, v]) => ({ l, v, sig: p.sig }))).filter((x) => x.l && x.v >= total * 0.005 && file && !(goroot(file) && !stdGo(fn)))
  // what one run is made of: each destination of its network waits, disk flushes, SDK calls, CPU
  const rows = [
    ...(dests.length ? dests.map((d) => ({ label: portName(d.port), color: "var(--net)", ns: d.ns, calls: d.calls, unit: d.port === "" ? "calls" : "round trips" })) : net ? [{ label: "Network", color: "var(--net)", ns: net.total, calls: net.calls, unit: "round trips" }] : []),
    ...(ops.length ? ops.map((o) => ({ label: `DB: ${o.value}`, color: db.sig.color, ns: o.ns, calls: o.calls, unit: "calls", dup: !!net })) : []),
    ...fops.map((f) => ({ label: f.value === "read" ? "File reads" : f.value === "write" ? "File writes" : `File ${f.value}`, color: fio.sig.color, ns: f.ns, calls: f.calls, unit: f.value === "read" ? "reads" : "writes" })),
    ...fails.map((f) => ({ label: `Failed: ${REPLY[f.value] ?? f.value}`, color: fail.sig.color, ns: f.ns, calls: f.calls, unit: "failed calls" })),
    ...per.filter((p) => p.sig.k !== "cpu" && p.sig.k !== "net" && !(ops.length && p.sig.k === "db") && !(fails.length && p.sig.k === "fail") && !(fops.length && p.sig.k === "fileio")).map((p) => ({ label: p.sig.label, color: p.sig.color, ns: p.total, calls: p.calls, unit: p.sig.unit, dup: net && (p.sig.k === "db" || p.sig.k === "http") })),
    ...(cpu ? [{ label: `${cpuLabel(out)}, sampled`, color: "var(--cpu)", ns: cpu.total, calls: null, unit: "" }] : []),
  ]
  const dominant = rows.filter((r) => !r.dup).sort((a, b) => b.ns - a.ns)[0]
  // the one-line answer
  const runText = exact ? `${int(exact)} runs` : est ? `≈ ${int(est)} runs` : "runs not counted"
  const parts1 = rows.filter((r) => !r.dup && r.ns / total >= 0.01).map((r) => `${pct(r.ns / total)} ${H(r.label)}${r.calls ? ` (${perCall(r.ns, r.calls, "nanoseconds")} per ${r.unit === "flushes" ? "flush" : r.unit === "round trips" ? "round trip" : "call"})` : ""}`)
  let h = crumb + `<div class="meta">${file ? `<span class="mono">${srcLink(container, file, null, file)}</span> · ` : ""}in <a href="${href("app", { container, version, ...(appNs ? { namespace: appNs } : {}) })}">${H(container)}</a>${version ? ` <span class="tag">${H(version)}</span>` : ""} · ${last == null ? "last ran —" : last === pts.length - 1 ? `ran in the last ${span(width)}` : `last ran about ${ago(pts[last][0] + width)}`}</div>`
  h += `<div class="answer"><span class="big" aria-hidden="true">🧭</span><div><b>${runText}${perRun ? `, ${exact ? "" : "≈ "}${amount(perRun, "nanoseconds")} per run` : ""}.</b> Its time: ${parts1.join(" · ")}.${ratio && ratio >= 1.5 ? ` <b class="delta bad">Now ${fmt(ratio, 1)}× slower than normal.</b>` : ""}</div></div>`
  const t = (color, label, big, sub) => tile({ color, label, big: `<b>${big}</b>`, sub })
  h += `<div class="tiles">${t("var(--accent)", "Runs", exact ? int(exact) : est ? `≈ ${int(est)}` : "not counted", exact ? `counted exactly · at least ${fmt(exact / Math.max(activeMin, 1 / 6), 1)} per minute while it ran` : est ? `estimated from its steps (each step's calls) · at least ${fmt(est / Math.max(activeMin, 1 / 6), 1)} per minute while it ran` : parts.some((p) => p.sig.k !== "cpu" && p.steps.some((x) => x.fn !== "(itself)" && x.calls > 0)) ? "its steps run different numbers of times, so its runs cannot be told from them; the collector's -calls counts them (native code)" : "the collector's -calls counts them (native code)")}
    ${t("var(--accent)", "Time per run", perRun ? `${exact ? "" : "≈ "}${amount(perRun, "nanoseconds")}` : "—", timedRun ? "each run timed from start to end (PRIOBY_COUNT)" : perRun ? "all its CPU and waits ÷ runs" : "needs runs; per-call times are below")}
    ${t("var(--wait)", "Share of the app", `${pct(Math.max(waitShare, cpuShare))}`, `${pct(waitShare)} of the app's waits · ${pct(cpuShare)} of its ${sigs[0].label}`)}
    ${t(ratio && ratio >= 1.5 ? "var(--bad)" : "var(--good)", "Now vs normal", now ? amount(now, "nanoseconds") : "—", normal ? `per ${mainW.sig.unit === "flushes" ? "flush" : "call"} in its latest slice · normal ${amount(normal, "nanoseconds")} (the median)${ratio ? ` · ${ratio >= 1.5 ? `${fmt(ratio, 1)}× slower` : ratio <= 0.67 ? `${fmt(1 / ratio, 1)}× faster` : "about normal"}` : ""}` : "needs a few calls per slice")}</div>`
  // what one run is made of
  h += `<h2>What its time is spent on</h2><p class="lead">${runs ? `Per run: each part's time ÷ ${exact ? "" : "≈ "}${int(runs)} runs. ` : ""}Per call: the time of one round trip, flush or call. "Measured" adds up its CPU and waits over all its runs: no sleeps, no waits on Go channels, and lock waits only with the collector's -lock.</p>
    <div class="stack">${rows.filter((r) => !r.dup).map((r) => `<span style="--k:${r.color};flex:${r.ns}" title="${H(r.label)}: ${amount(r.ns, "nanoseconds")}">${r.ns / total > 0.12 ? H(r.label) + " " + pct(r.ns / total) : ""}</span>`).join("")}</div>` +
    table([["Part"], ["Calls", "n"], ["Per call", "n"], ...(runs ? [["Per run", "n"]] : []), ["Measured", "n"], ["Share", "n"]],
      rows.map((r) => `<tr${r.dup ? ' class="muted"' : ""}><td><span class="kind" style="--k:${r.color}"><i></i>${H(r.label)}</span>${r.dup ? ` <span class="small">(the same waits as Network, seen by the SDK; not added)</span>` : ""}</td><td class="n">${r.calls ? `${int(r.calls)} <span class="muted small">${r.unit}</span>` : "—"}</td>
        <td class="n"><b>${r.calls ? perCall(r.ns, r.calls, "nanoseconds") : "—"}</b></td>${runs ? `<td class="n">${amount(r.ns / runs, "nanoseconds")}</td>` : ""}<td class="n">${amount(r.ns, "nanoseconds")}</td><td class="n">${r.dup ? "—" : bar(r.ns, total, pct(r.ns / total), r.color)}</td></tr>`))
  if (!cpu && waits.length) h += `<p class="small muted">${sdkCpu(out) ? "No JS CPU samples for this function: it hardly runs JavaScript (an async function that only waits), or it runs on a thread the SDK does not sample." : "No CPU samples for this function: it hardly runs on the CPU."}</p>`
  if (lat.length) h += `<h2>How long one call takes</h2><p class="lead">Every call is timed and counted in a bucket (a bucket holds the calls between half its limit and its limit), so p99 is "99 of 100 calls took at most this". Averages hide the slow ones; these do not.</p>` +
    table([["Kind"], ["Calls", "n"], ["p50", "n"], ["p95", "n"], ["p99", "n"], ["Calls by time"]], lat.map((l) => `<tr><td><span class="kind" style="--k:${l.sig.color}"><i></i>${H(l.sig.label)}</span></td><td class="n">${int(l.calls)}</td>
      <td class="n">${le(l.p50)}</td><td class="n">${le(l.p95)}</td><td class="n"><b>${le(l.p99)}</b></td><td>${histo(l)}</td></tr>`))
  if (slow.length) h += `<h2>Its slowest calls</h2>` + slowTable(slow, container, version) + `<p class="small muted">The slowest calls of each program in each 10-second window (1 by default, the collector's -slow), kept with their start time.</p>`
  // over time
  h += `<h2>Over time</h2><div class="charts three" id="fncharts"><div class="a"></div><div class="b"></div><div class="c"></div></div>`
  later.push(() => {
    const [from, to] = rangeBounds(), el = $("#fncharts"), withC = waits.filter((p) => p.f.calls != null)
    timeChart(el.querySelector(".a"), { title: `Time in each ${span(width)} slice, by kind`, series: per.map((p) => ({ name: p.sig.label, color: p.sig.color, points: p.f.points.map(([t, v]) => [t, v]) })), format: (v) => amount(v, "nanoseconds"), from, to, onRange: setCustom })
    if (withC.length) timeChart(el.querySelector(".b"), { title: "Time per call", series: withC.map((p) => ({ name: p.sig.label, color: p.sig.color, points: p.f.points.map(([t, v, c]) => [t, c ? v / c : null]) })), format: (v) => amount(v, "nanoseconds"), from, to, onRange: setCustom })
    const counts = [...(exact ? [{ name: "runs", color: "var(--accent)", points: counted.points.map(([t, v]) => [t, v]) }] : []), ...withC.map((p) => ({ name: p.sig.counts, color: p.sig.color, points: p.f.points.map(([t, , c]) => [t, c]) }))]
    if (counts.length) timeChart(el.querySelector(".c"), { title: exact ? "Runs and calls in each slice" : "Calls in each slice", series: counts, format: (v) => int(v), from, to, onRange: setCustom })
  })
  // its steps
  h += `<h2>Its steps</h2><p class="lead">The functions it calls, with what each spent its time on and how long one call takes. Click one to open its page.</p>` + stepsTable(per, total, (f) => fnHref(container, version, f))
  // called from
  const callerSrc = mainW ?? per[0], cAvg = callerSrc.f.calls ? callerSrc.f.total / callerSrc.f.calls : null
  h += `<h2>Called from</h2>` + table([["Caller"], ["Share", "n"], ["Calls", "n"], ["Per call", "n"]],
    callerSrc.f.callers.filter((c) => c.v >= callerSrc.f.total * 0.005).map((c) => {
      const pc = c.calls ? c.v / c.calls : null, slow = pc && cAvg && pc > 1.5 * cAvg
      return `<tr><td class="fn">${c.fn === "(root)" ? '<span class="muted">the thread\'s start</span>' : `<a class="mono" href="${fnHref(container, version, c.fn)}">${H(c.fn)}</a>`}</td><td class="n">${pct(c.v / callerSrc.f.total)}</td><td class="n">${int(c.calls)}</td><td class="n"><b${slow ? ' class="delta bad"' : ""}>${pc ? amount(pc, "nanoseconds") : "—"}</b>${slow ? ` <span class="small delta bad">slower when called from here</span>` : ""}</td></tr>`
    }), "Nothing calls it in this time range.") + `<p class="small muted">From its ${H(callerSrc.sig.k === "cpu" ? callerSrc.sig.label : callerSrc.sig.label.toLowerCase())} profile${callerSrc.sig.k !== "cpu" ? `: per call is the time of one ${H(callerSrc.sig.unit === "flushes" ? "flush" : "round trip")} it made when called from there` : ""}.</p>`
  // the lines that wait
  if (lines.length) h += `<h2>The lines that wait</h2>` + table([["Line"], ["Spent on"], ["Share", "n"]], lines.sort((a, b) => b.v - a.v).slice(0, 8).map((x) => `<tr><td class="mono">${srcLink(container, file, x.l, `${file.split("/").pop()}:${x.l}`)}</td><td><span class="kind" style="--k:${x.sig.color}"><i></i>${H(x.sig.label)}</span></td><td class="n">${bar(x.v, total, pct(x.v / total), x.sig.color)}</td></tr>`))
  // when it ran
  const exactPts = exact ? counted.points : null
  h += `<details class="flame"><summary>When it ran: ${first != null ? `between ${tm(pts[first][0])} and ${tm(pts[last][0] + width)} ${H(zone())}, in ${activeIdx.length} of ${pts.length} slices of ${span(width)}` : "not in this range"}</summary>
    <p class="small muted">Prioby adds calls up in 10-second windows and does not record each run, so one run's own start and end are not known; these are the slices it ran in.</p>` +
    table([["Start"], ["End"], [exact ? "Runs" : mainW ? mainW.sig.counts : "Calls", "n"], ["Per call", "n"], ["Measured", "n"]],
      [...activeIdx].reverse().map((i) => {
        const tt = pts[i][0], m = mainW?.f.points[i], n = exact ? exactPts[i]?.[1] : m?.[2], meas = summed.reduce((s, p) => s + (p.f.points[i]?.[1] ?? 0), 0)
        return `<tr><td>${tm(tt)}</td><td class="muted">${tm(tt + width)}</td><td class="n">${int(n)}</td><td class="n"><b>${m?.[2] ? amount(m[1] / m[2], "nanoseconds") : "—"}</b></td><td class="n">${amount(meas, "nanoseconds")}</td></tr>`
      })) + `</details>`
  // flame graph of the stacks through it
  h += `<details class="flame" id="fnflame"><summary>Flame graph: every path through it (${H((mainW ?? per[0]).sig.label)})</summary><div class="body"></div></details>`
  later.push(() => { const d = $("#fnflame"); d.addEventListener("toggle", async () => { if (!d.open || d.dataset.done) return; d.dataset.done = 1; const b = d.querySelector(".body"); b.innerHTML = `<div class="loading">Loading…</div>`; flameBox(b, { query: (mainW ?? per[0]).sig.query, fn }, { search: fn }) }) })
  h += `<p class="small muted notsee">Measured: CPU (sampled about 19 times a second); every network call (TCP round trips, Go gRPC and HTTP calls, connects, DNS lookups, failed calls) with its latency bucket; disk flushes (fsync); the SDK's async calls; and, when the collector runs with -lock, -fileio, -runq, -chan and -gc, lock waits (Go mutexes too), file reads and writes, waiting for a CPU, Go channel waits (shown, not added: idle workers wait on channels) and Go GC pauses. Not here: sleeps, io_uring, and calls without a function name, such as those of a process that lived only a few milliseconds.</p>`
  return h
}

// ---------- Explore: any profile type, any labels ----------
const MATCHER = /([A-Za-z_][A-Za-z0-9_]*)\s*(=~|!=|!~|=)\s*"((?:[^"\\]|\\.)*)"/g
const parseQuery = (s) => { const m = /^([A-Za-z0-9_:]+)\{(.*)\}$/.exec(s ?? ""); return m ? { type: m[1], filters: [...m[2].matchAll(MATCHER)].map((x) => [x[1], x[2], x[3].replace(/\\(.)/g, "$1")]) } : null }
const buildQuery = (type, filters) => `${type}{${filters.filter(([l, , v]) => l && v !== "").map(([l, op, v]) => `${l}${op}"${v.replace(/["\\]/g, "\\$&")}"`).join(",")}}`
async function explore(q) {
  const all = await types()
  const visible = all.filter((t) => !/^(prioby|fireweave)_ping$/.test(t.name) && !(t.name === "prioby_cpu" && t.sampleType === "cpu")) // prioby_cpu's cpu type: the same data as its samples
  const parsed = parseQuery(q.get("query")) ?? { type: (all.find((t) => t.id.startsWith("prioby_net:net_wait")) ?? all[0])?.id, filters: [] }
  const type = all.find((t) => t.id === parsed.type)
  const by = q.get("by") ?? "", search = q.get("search") ?? "", view = q.get("view") ?? "flame"
  const { labels } = await get("labels")
  const opts = (list, v) => list.map(([val, text]) => `<option value="${H(val)}"${val === v ? " selected" : ""}>${H(text)}</option>`).join("")
  let rowId = 0 // a datalist id per filter row, unique after rows are removed and added
  const filterRow = ([l, op, v] = ["", "=", ""]) => { const i = rowId++; return `<div class="frow"><select name="l" aria-label="Label"><option value="">label…</option>${opts(labels.map((x) => [x, x]), l)}</select>
    <select name="op" aria-label="Match">${opts([["=", "is"], ["!=", "is not"], ["=~", "matches"], ["!~", "does not match"]], op)}</select>
    <input name="v" value="${H(v)}" list="vals${i}" placeholder="value" size="22" aria-label="Value"><datalist id="vals${i}"></datalist><button type="button" class="secondary rm" aria-label="Remove filter">×</button></div>` }
  let h = `<h1>Explore</h1><p class="lead">Any profile in Parca: pick what to look at, filter it by labels, split the chart by a label. The flame graph shows where the time went; click a box to zoom in, and the function's callers, callees and history open below.</p>
    <form id="x" class="explore"><label>Profile<select name="type">${opts(visible.map((t) => [t.id, typeName(t)]), parsed.type)}</select></label>
    <div class="filters"><span class="small muted">Filters</span>${(parsed.filters.length ? parsed.filters : [undefined]).map(filterRow).join("")}<button type="button" class="secondary" id="add">Add filter</button></div>
    <label>Split the chart by<select name="by"><option value="">nothing</option>${opts(labels.map((x) => [x, x]), by)}</select></label>
    <button>Show</button></form>`
  if (!type) return h + `<p class="muted">No profile types in Parca yet.</p>`
  const query = buildQuery(type.id, parsed.filters), calls = callsOf(type, all)
  h += `<p class="small muted mono">${H(query)}</p>`
  const cid = `c${later.length}`
  later.push(async () => {
    const el = document.getElementById(cid)
    try {
      const out = await get("chart", { query, by }), [from, to] = rangeBounds()
      timeChart(el, { title: typeName(type) + (out.delta ? ", per second" : ""), series: chartLines(out, { name: (l) => by ? `${by}=${l[by] ?? "(none)"}` : "all" }), format: rateFormat(out.unit, out.delta), from, to, onRange: setCustom })
    } catch (e) { el.innerHTML = `<p class="err">${H(e.message)}</p>` }
  })
  h += `<div class="chart1" id="${cid}"></div>`
  if (calls && !by) h += waitCharts(query, buildQuery(calls.id, parsed.filters), typeName(type).replace(/ \(.*/, ""))
  else if (calls) h += `<p class="small muted">Calls per second and time per call show when the chart is not split by a label.</p>`
  h += `<div class="tabs"><a href="${href("explore", { query, by, search, view: "flame" })}"${view === "flame" ? ' aria-current="page"' : ""}>Flame graph</a><a href="${href("explore", { query, by, search, view: "table" })}"${view === "table" ? ' aria-current="page"' : ""}>Table</a></div><div id="fg"><div class="loading">Loading…</div></div><div id="fpanel" class="panel"></div>`
  later.push(async () => {
    const el = $("#fg")
    let data
    try { data = await get("flame", { query }) } catch (e) { el.innerHTML = `<p class="err">${H(e.message)}</p>`; return }
    if (!data.tree.v) { el.innerHTML = `<p class="muted">No data for this selection in this time range.</p>`; return }
    if (!data.delta) el.insertAdjacentHTML("beforebegin", `<p class="small muted">Each upload is a snapshot of what is in use, and the amounts below add up all of them in the time range: compare the shares. The chart above shows the size.</p>`)
    const pick = (n) => { if (n.parent && !n.other) functionPanel($("#fpanel"), { query, calls: calls ? buildQuery(calls.id, parsed.filters) : null, fn: n.n }) }
    // the search goes into the URL, without a redraw, so a copied link keeps it
    if (view === "flame") flameGraph(el, data, { search, onPick: pick, onSearch: (s) => history.replaceState(null, "", `#/explore?${new URLSearchParams({ query, by, search: s, view, ...rangeParams() })}`) })
    else {
      // per function: total (each sample once: only the outermost frame of a recursion) and self
      const tot = new Map(), self = new Map()
      ;(function walk(n, path) {
        if (!path.has(n.n)) tot.set(n.n, (tot.get(n.n) ?? 0) + n.v)
        self.set(n.n, (self.get(n.n) ?? 0) + n.s)
        const p = new Set(path).add(n.n)
        for (const c of n.c) walk(c, p)
      })(data.tree, new Set())
      tot.delete("all"); self.delete("all")
      const rows = [...tot].filter(([n]) => !search || n.toLowerCase().includes(search.toLowerCase())).sort((a, b) => b[1] - a[1]).slice(0, 200)
      el.innerHTML = `<p class="small muted">Top ${rows.length} functions by total${search ? ` matching “${H(search)}”` : ""}. Total: the time in calls through the function; itself: not in what it called. Boxes under 0.1% of the total are merged into one "more" row per caller.</p>` +
        table([["Function"], ["Total", "n"], ["Share", "n"], ["Itself", "n"]], rows.map(([n, v]) => `<tr><td class="fn">${fnButton(n, query, calls ? buildQuery(calls.id, parsed.filters) : null)}</td><td class="n">${amount(v, data.unit)}</td><td class="n">${pct(v / data.tree.v)}</td><td class="n">${amount(self.get(n), data.unit)}</td></tr>`))
    }
  })
  later.push(() => {
    const f = $("#x")
    const rows = () => [...f.querySelectorAll(".frow")]
    const fillValues = async (row) => {
      const l = row.querySelector("[name=l]").value, dl = row.querySelector("datalist")
      if (!l) return
      try { dl.innerHTML = (await get("values", { type: f.type.value, label: l })).values.slice(0, 200).map(([v]) => `<option value="${H(v)}">`).join("") } catch {}
    }
    rows().forEach(fillValues)
    f.addEventListener("change", (e) => { if (e.target.name === "l") fillValues(e.target.closest(".frow")) })
    f.addEventListener("click", (e) => {
      if (e.target.id === "add") { e.target.insertAdjacentHTML("beforebegin", filterRow()) }
      if (e.target.classList.contains("rm")) e.target.closest(".frow").remove()
    })
    f.addEventListener("submit", (e) => {
      e.preventDefault()
      const filters = rows().map((r) => [r.querySelector("[name=l]").value, r.querySelector("[name=op]").value, r.querySelector("[name=v]").value])
      go("explore", { query: buildQuery(f.type.value, filters), by: f.by.value, view })
    })
  })
  return h
}

// ---------- Compare ----------
const GATE = 25 // percent, as compare.mjs --fail-over in docs/compare.md
// One question: did the new build of an app make anything slower? The verdict is the server's (compare.mjs, the same
// code as the command line and the GitHub Action), with a row per function and kind below it.
// What changed? One of: two builds (a, b: versions); mode=at&at=<ms>: a restart that the collector saw, or a time the reader
// picks, and the page takes the time around it; mode=time: two time windows (aFrom/aTo, bFrom/bTo). None in the address: the
// app's two latest builds, else its latest restart, else the page asks.
async function comparePage(q) {
  const now = Date.now(), [all, { starts, recorded }] = await Promise.all([get("apps"), get("starts", { from: Math.round(Math.min(rangeBounds()[0], now - 864e5)), to: now }).catch(() => ({ starts: [], recorded: true }))])
  const { apps } = all, mine = apps.filter((a) => !OWN_STACK(a.container)), names = [...new Set([...mine].sort((x, y) => x.unit - y.unit || x.container.localeCompare(y.container)).map((a) => a.container))]
  // with no app in the address: one with two builds, else the container that restarted last, else the busiest
  const first = names.find((c) => buildsOf(apps, c).length > 1) ?? starts.findLast((s) => mine.some((a) => a.container === s.container && !a.unit))?.container ?? [...mine].sort((x, y) => x.unit - y.unit || y.netCalls - x.netCalls || y.cpuNs - x.cpuNs)[0]?.container
  const c = fullName(apps, q.get("container") ?? first ?? "", q.get("namespace")), rows = apps.filter((a) => a.container === c)
  // in several namespaces: one at a time, first one with two builds and the newest data; namespace= (empty) takes them all
  const spaces = [...new Set([...rows].sort((x, y) => y.last - x.last).map((a) => a.namespace))]
  appNs = q.get("namespace") ?? (spaces.length > 1 ? spaces.find((n) => buildsOf(apps, c, n).length > 1) ?? spaces[0] : "")
  const ns = appNs || spaces.length > 1 ? { namespace: appNs } : {}, versions = buildsOf(apps, c, appNs), changes = changesOf(starts.filter((s) => s.container === c && (!appNs || s.namespace === appNs)))
  const mode = q.get("mode") ?? (q.get("a") || q.get("b") || versions.length > 1 ? "builds" : "at"), at = Number(q.get("at")) || (q.get("mode") ? 0 : changes.at(-1)?.from ?? 0)
  const change = mode === "at" && at ? changes.find((x) => x.from === at) : null, asked = q.get("match"), day = (t) => timeOf(t, now - t > 432e5 ? 864e5 : 0)
  // with nothing before the page's range, two time ranges start as the two halves of what there is
  const begins = dataStart(all), halves = begins != null ? [begins + (all.to - begins + GAP) / 2, all.to] : null
  const win = mode === "time" ? compareWindows(q, halves ?? rangeBounds()) : mode === "at" && at ? aroundChange(change ?? { from: at, to: at }, changes, now) : null
  const A = win ? `${day(win.aFrom)} – ${day(win.aTo)}` : q.get("a") ?? versions.at(-2) ?? "", B = win ? `${day(win.bFrom)} – ${day(win.bTo)}` : q.get("b") ?? versions.at(-1) ?? ""
  const keep = { container: c, ...ns, ...(mode === "time" ? { mode, ...win } : mode === "at" ? { mode, at } : { a: A, b: B }) }
  const opt = (list, v, name = (x) => x) => list.map((x) => `<option value="${H(x)}"${x === v ? " selected" : ""}>${H(name(x))}</option>`).join("")
  const named = (x) => `${x.n > 1 ? `${x.n} restarts` : "Restart"} at ${day(x.from)}${x.version && versions.length > 1 ? ` (${x.version})` : ""}, ${ago(x.from, now)}`
  const kinds = [...(versions.length > 1 || mode === "builds" ? [["builds", versions.length > 1 ? `New build: ${versions.at(-2)} → ${versions.at(-1)}` : "Two builds"]] : []), ...changes.slice(-10).reverse().map((x) => [`at=${x.from}`, named(x)]), ...(change && !changes.slice(-10).includes(change) ? [[`at=${at}`, named(change)]] : []), ["at", "Something else, at a time I pick"], ["time", "Compare two time ranges"]]
  const shifted = (back) => href("compare", { ...keep, aFrom: win.bFrom - back, aTo: win.bTo - back }), len = mode === "time" ? win.bTo - win.bFrom : 0, half = Math.round(win?.bFrom + len / 2)
  const asks = mode === "at" && !change
  let h = `<h1>Compare before and after</h1><p class="lead">You deployed, restarted or changed something: did the app get slower, and which function? Pick the app and the change.</p>
    <form class="bar" id="f"><label>App<select name="container" id="c">${opt([...new Set([...names, ...(c ? [c] : [])])], c)}</select></label>${spaces.length > 1 ? `<label>Namespace<select name="namespace" id="ns">${opt([...spaces.filter(Boolean).sort(), ""], appNs, (x) => x || "all")}</select></label>` : ""}
      <label>What changed?<select id="what">${opt(kinds.map(([v]) => v), change ? `at=${at}` : mode, (v) => kinds.find(([k]) => k === v)[1])}</select></label>` +
    (mode === "builds" ? `<label>Before<select name="a">${opt(versions, A)}</select></label><label>After<select name="b">${opt(versions, B)}</select></label><button>Compare</button>`
    : asks ? `<input type="hidden" name="mode" value="at"><label>When?<input type="datetime-local" name="at" value="${at ? toLocalInput(at) : ""}" max="${toLocalInput(now)}" required></label><button>Compare</button>`
    : mode === "time" ? `<input type="hidden" name="mode" value="time">
      <label>Before: from<input type="datetime-local" name="aFrom" value="${toLocalInput(win.aFrom)}" required></label><label>to<input type="datetime-local" name="aTo" value="${toLocalInput(win.aTo)}" required></label>
      <label>After: from<input type="datetime-local" name="bFrom" value="${toLocalInput(win.bFrom)}" required></label><label>to<input type="datetime-local" name="bTo" value="${toLocalInput(win.bTo)}" required></label><button>Compare</button>` : "") + `</form>` +
    (mode === "time" ? `<p class="small muted">Before: <a href="${shifted(len + GAP)}">the period just before</a> · <a href="${shifted(864e5)}">the same time yesterday</a> · <a href="${href("compare", { ...keep, aFrom: win.bFrom, aTo: half - GAP, bFrom: half })}">the first half of After against its second half</a>. Times in ${H(zone())}.</p>`
    : asks ? `<div class="chips"><span class="muted small">Or it was</span>${[5, 15, 30, 60, 180].map((m) => `<a class="chip" href="${href("compare", { container: c, ...ns, mode: "at", at: Math.floor(now / 1e4) * 1e4 - m * 6e4 })}">${m < 60 ? `${m} min` : `${m / 60} h`} ago</a>`).join("")}</div>` : "")
  if (!c) return h + `<div class="box"><b>No app has data in this time range.</b> Pick a longer one at the top right, or see <a href="#/hosts">Health</a>.</div>`
  if (mode === "at" && !at) return h + `<div class="box"><b>When did ${H(c)} change?</b> ${changes.length ? "Pick one of its restarts, or type in a time." : !recorded ? "Type in the time, or click one of those above." : `Prioby has seen no restart of it in the last ${Math.round((now - Math.min(rangeBounds()[0], now - 864e5)) / 36e5)} hours. Type in when you changed something, or click one of the times above.`}
    <p class="muted" style="margin:4px 0 0">${recorded ? "The next time it is deployed or restarts, this page finds it by itself." : "The collector that is running does not record restarts. Update it to v1.5.0 or newer, and this page finds them by itself."}</p></div>`
  if (mode === "builds" && versions.length < 2 && !(A && B)) return h + `<div class="box"><b>${H(c)} has ${versions.length ? `only one build (${H(versions[0])})` : "no build label"} in this time range.</b> Pick a longer time range at the top right, or a restart or a time under “What changed?”.</div>`
  if (mode === "builds" && (!A || !B || A === B)) return h + `<p class="muted">Pick two different builds.</p>`
  const top = Number(q.get("top")) || 15
  let out
  try { out = await get("compare", { container: c, ...(win ? { aFrom: win.aFrom, aTo: win.aTo, bFrom: win.bFrom, bTo: win.bTo } : { a: A, b: B }), namespace: appNs, match: asked ?? "auto", failOver: GATE, top }) } catch (e) {
    const side = /^([AB]): no data/.exec(e.message)?.[1]
    return h + (side && win ? `<div class="box"><b>Prioby has no data of ${H(c)} from ${side === "A" ? "before" : "after"} the change (${side === "A" ? A : B}).</b> ${side === "A" ? "It was not running then, or Prioby was not. Pick a later time, or come back after the next change." : "It is not running, or it changed only a moment ago: wait a minute and reload."}</div>` : `<p class="err">${H(inWords(e.message))}</p>`)
  }
  // a kind with no signal of its own (GC, incoming requests) goes by its title
  const list = compareRows(out, (title, i) => SIGNALS[i] && [KIND_LABEL[SIGNALS[i][0]], SIGNALS[i][2]], [cpuLabel(out), "var(--cpu)"])
  const since = change ? `after ${change.n > 1 ? "the restarts" : "the restart"} at ${day(at)}` : mode === "at" ? `after ${day(at)}` : "in the second time range"
  const { gate } = out, better = gate.faster ?? [], n = gate.slower.length, count = (k, noun) => `${int(k)} ${noun}${k === 1 ? "" : "s"}`
  const ran = (s) => [s.from, s.to].map((t) => day(Date.parse(t))).join(" – "), span = (side, name) => win ? ran(side) : H(name)
  // a function opens in B's build, or in B's window
  const link = (fn) => win ? `#/fn?${H(new URLSearchParams({ container: c, version: "", fn, ...ns, from: win.bFrom, to: win.bTo }))}` : fnHref(c, B, fn)
  const where = (x) => [x.at && `In <span class="mono">${H(x.at)}</span>`, x.by && `${x.at ? "called" : "Called"} by <span class="mono">${H(x.by)}</span>`].filter(Boolean).join(", ")
  const causes = n ? `<ul class="small">${gate.slower.slice(0, 10).map((x) => `<li>${x.at ? `<a class="mono" href="${link(x.fn)}">${H(x.fn)}</a>` : `<b>${H(x.fn)}</b>`}: ${H(inWords(x.text))}.<br><span class="muted">${where(x) && `${where(x)}. `}Next: ${H(x.next)}</span></li>`).join("")}</ul>${n > 10 ? `<p class="small">These are the worst 10. The table marks more with ▲.</p>` : ""}` : ""
  const gains = better.length ? `<p class="small"><b>Got better:</b></p><ul class="small">${better.slice(0, 5).map((x) => `<li><a class="mono" href="${link(x.fn)}">${H(x.fn)}</a>: ${lessOf(x)}</li>`).join("")}</ul>` : ""
  const [state, icon, says] = {
    slower: ["bad", "✕", `<b>${win ? `${H(c)} got slower ${since}` : `${H(B)} is slower than ${H(A)}`}.</b> Worse by more than ${GATE}%, for the same work:${causes}${gains}`],
    pass: ["good", "✓", `<b>${win ? `${H(c)} ${better.length ? "got faster" : "did not get slower"} ${since}` : `${H(B)} is ${better.length ? "faster" : "not slower"} than ${H(A)}`}.</b> Nothing got more than ${GATE}% slower for the same work (${count(gate.functions, "function")}${gate.routes ? ` and ${count(gate.routes, "route")}` : ""} judged${gate.rose ? `; ${int(gate.rose)} rose, which other traffic may explain` : ""}).${gains}`],
    unknown: ["wait", "?", `<b>Prioby cannot tell yet if ${win ? `${H(c)} got slower ${since}` : `${H(B)} is slower than ${H(A)}`}.</b><p class="small">${H(inWords(gate.why.join(" ")))}</p>${causes && `<p class="small">What differs, without a verdict:</p>${causes}`}${gains}`],
  }[gate.result]
  h += `<div class="verdict ${state}"><span class="vicon" aria-hidden="true">${icon}</span><div>${says}</div></div>` +
    `<p class="small muted">Before: ${ran(out.sides.a)}. After: ${ran(out.sides.b)}${change ? ", without the first 30 seconds, in which an app that starts is busier" : ""}.</p>${gate.notes.length ? `<details class="small muted" style="margin:0 0 12px"><summary>About this comparison</summary><ul>${gate.notes.map((t) => `<li>${H(inWords(t))}</li>`).join("")}</ul></details>` : ""}`
  const chg = (r) => r.faster ? `<span class="delta good">▼ ${H(r.faster)}</span>` : r.slower ? `<span class="delta bad">▲ ${H(r.slower)}</span>` : r.change == null ? `<span class="muted small">${H(r.note) || "—"}</span>`
    : `<span class="muted">${Math.abs(r.change) > GATE ? "not steady enough to judge" : "≈ same"} (${r.change > 0 ? "+" : ""}${fmt(Math.round(r.change) || 0, 0)}%)</span>`
  const chip = (label, on, match) => `<a class="chip${on ? " on" : ""}" href="${href("compare", { ...keep, ...match })}">${label}</a>`
  h += `<div class="toolbar"><span class="muted small">Functions:</span>${chip("your code", asked == null, {})}${chip("all", asked === "", { match: "" })}${asked ? chip(H(asked), true, { match: asked }) : ""}</div>` +
    table([["Function"], ["Spent on"], [`Before (${span(out.sides.a, A)})`, "n"], [`After (${span(out.sides.b, B)})`, "n"], ["Change", "n"]],
      list.map((r) => `<tr><td class="fn">${r.route ? `<span class="mono">${H(r.fn)}</span>` : `<a class="mono" href="${link(r.fn)}">${H(r.fn)}</a>`}</td><td><span class="kind" style="--k:${r.sig[1]}"><i></i>${H(r.sig[0])}</span></td><td class="n">${r.before} <span class="muted small">${r.what}${r.rateA && ` · ${r.rateA}`}</span></td><td class="n">${r.after}${r.rateB && ` <span class="muted small">· ${r.rateB}</span>`}</td><td class="n">${chg(r)}</td></tr>`), "No functions to compare.") +
    `<p class="muted small">${asked ? `Judged: the functions that match <code>${H(asked)}</code>.` : `Every function is judged; the table shows the top ${top} of each kind.`} How: each side is cut into ten parts of equal work. A function is slower when nearly every part after is more than ${GATE}% above nearly every part before, so one slow minute or a few very slow calls do not count. The change of CPU is for the same work: a share of the app's CPU also moves when another function changes.${mode === "time" ? " Both windows hold every build that ran in them." : ""}</p>`
  // the same check from a shell or CI: windows as epoch ms; versions with --since, which counts back from when it runs
  const back = custom ? `${Math.ceil((Date.now() - custom[0]) / 6e4)}m` : $("#since").value
  const cmd = compareCommand({ container: c, namespace: appNs, a: win ? { from: win.aFrom, to: win.aTo } : { version: A }, b: win ? { from: win.bFrom, to: win.bTo } : { version: B }, since: back, match: asked, top, gate: GATE })
  h += `<details class="flame"><summary>Reproduce in CI</summary><pre class="cmd">${H(cmd)}</pre>
    <p class="small muted">The same verdict as on this page (docs/compare.md). ${win ? "The windows are fixed times (epoch ms): the command reads the same minutes while Parca still holds them." : "<code>--since</code> counts back from when the command runs."}</p></details>`
  return h
}

// ---------- SDK ----------
async function sdk() {
  const { senders } = await get("sdk")
  const per = (k) => k?.calls ? amount(k.ns / k.calls, "nanoseconds") : "—"
  return `<h1>SDK data</h1><p class="lead">Apps that run a Prioby SDK send what the kernel cannot see: async database, HTTP and gRPC waits (the function that started the call, even after it returned), memory per function, and under Bun its JS CPU. Open an app for its functions.</p>` +
    table([["Service"], ["App (container)"], ["Process"], ["SDK"], ["Version"], ["DB calls", "n"], ["Per DB call", "n"], ["HTTP calls", "n"], ["Per HTTP call", "n"], ["gRPC calls", "n"], ["Per gRPC call", "n"], ["JS CPU", "n"], ["Memory"], ["Last upload"]],
      senders.map((s) => `<tr><td>${H(s.service) || '<span class="muted">not set</span>'}</td><td>${s.container ? `<a href="${href("app", { container: s.container, ...(s.namespace ? { namespace: s.namespace } : {}) })}">${H(s.container)}</a>` : `<span class="muted">${H(s.container_id.slice(0, 12)) || "?"}</span>`}</td><td>${H(s.comm)}</td><td>${H(s.sdk_version)}</td><td>${H(s.version)}</td>` +
        `<td class="n">${int(s.db.calls)}</td><td class="n">${per(s.db)}</td><td class="n">${int(s.http.calls)}</td><td class="n">${per(s.http)}</td><td class="n">${int(s.grpc?.calls ?? 0)}</td><td class="n">${per(s.grpc)}</td><td class="n">${s.jsCpuNs ? amount(s.jsCpuNs, "nanoseconds") : "—"}</td><td>${H(s.memory.join(", ")) || "—"}</td><td>${ago(s.last)}</td></tr>`),
      "No SDK data in this time range. An app sends it with PRIOBY_SDK_ENABLED=1 and one line at start-up (docs/sdk/README.md).") +
    `<h2>What "memory" means in each language</h2>` + table([["Language"], ["Profile"], ["What the number is"]], MEMORY.map((m) => `<tr><td>${m[0]}</td><td class="fn">${m[1]}</td><td>${m[2]}</td></tr>`)) +
    `<p class="muted small">"Still alive" answers what holds memory; "allocated" answers what makes the garbage collector work. Go and Rust memory comes from their own pprof endpoints, which Parca can collect: look at it in <a href="#/explore">Explore</a>.</p>`
}

// ---------- Health ----------
// Is Prioby working? One line per part, green or red, with what to do when red.
// one part's state: ok (true), a problem (false) or waiting (null), with what to do when it is not ok (HTML)
const checkLine = (ok, title, detail, fix = "") => `<div class="check ${ok === true ? "good" : ok === false ? "bad" : "wait"}"><span class="vicon">${ok === true ? "✓" : ok === false ? "✕" : "…"}</span><div><b>${title}</b><div class="muted small">${detail}</div>${fix && ok !== true ? `<div class="small">${fix}</div>` : ""}</div></div>`
const UNTIMED = { http2: "HTTP/2: many calls share the connection. Go's calls and an SDK's are timed inside the app", "opened-before": "encrypted, and open since before the collector started: timed once the app connects again", messages: "a message queue or WebSocket: no request that waits for an answer", overlap: "several calls wait on the connection at once: from outside it cannot be seen which reply belongs to which call", "one-way": "one side only sends" }
async function hosts() {
  const out = await get("hosts"), line = checkLine
  const fresh = (t) => t && Date.now() - t < 5 * 60e3
  let h = `<h1>Health</h1><p class="lead">Is Prioby working? Each part below should be green. Prioby has three parts: one <b>collector</b> per host, which samples CPU and times network and disk waits, <b>Parca</b>, which stores the data, and this page.</p><div class="checks">`
  h += line(!out.parcaError, "Parca (the store)", out.parcaError ? `cannot be reached: ${H(out.parcaError)}` : "reachable", "Check the PARCA address this page uses. The collectors keep their data for 5 minutes and send it when Parca is back.")
  const differ = nodeMismatch(out) // one host under two names: the per-host lines below would blame the wrong part
  if (differ) h += line(false, "Node names differ", "the Parca agent and the collector name this host differently, so its CPU and its waits do not meet", H(differ.fix))
  for (const n of out.nodes.length ? out.nodes : [{ node: "", agent: 0, collector: 0 }]) {
    const host = n.node ? ` on ${H(n.node)}` : ""
    h += line(fresh(n.agent), `CPU${host}`, n.agent ? `last CPU data ${ago(n.agent)}` : "no CPU data yet", differ ? "See “Node names differ” above." : "The collector takes the samples, or a Parca agent of the host's own. Is it running? <code>docker compose ps</code>, <code>docker compose logs prioby</code>")
    h += line(fresh(n.collector) || null, `Network and disk waits${host}`, n.collector ? `last wait data ${ago(n.collector)}` : "no wait data yet", differ ? "See “Node names differ” above." : "It only sends data when an app makes network calls or disk flushes. Send some traffic to your app.")
  }
  for (const c of out.collectors) {
    if (c.error) { h += line(false, `Collector at ${H(c.address)}`, H(c.error), "Run <code>prioby -check</code> on the host, or see <code>docker compose logs prioby</code>."); continue }
    const fails = c.checks.filter((x) => x.status === "fail"), warns = c.checks.filter((x) => x.status === "warn")
    const cpu = { prioby: "samples the CPU", "parca-agent": "leaves the CPU to this host's Parca agent", off: "CPU sampling is off" }[c.cpu]
    h += line(!fails.length && !c.windowsDropped && !c.pendingWindows, `Collector on ${H(c.node)} (prioby ${H(c.version)})`,
      `${cpu ? `${cpu} · ` : ""}last write ${c.lastWrite ? ago(c.lastWrite * 1000) : "none yet"} · ${int(c.seriesWritten)} series written${c.pendingWindows ? ` · ${int(c.pendingWindows)} waiting to send` : ""}${c.windowsDropped ? ` · ${int(c.windowsDropped)} dropped` : ""}`,
      [...fails, ...warns].map((x) => `${H(x.name)}: ${H(x.detail)}`).join("<br>") || "Parca was away: data is held for 5 minutes, then dropped.")
    if (warns.length && !fails.length && !c.windowsDropped && !c.pendingWindows) h += line(null, `Missing on ${H(c.node)}`, "the collector works, without these", warns.map((x) => `${H(x.name)}: ${H(x.detail)}`).join("<br>"))
  }
  h += `</div>`
  const untimed = out.collectors.flatMap((c) => (c.untimed ?? []).map((u) => ({ ...u, node: c.node }))).filter((u) => !OWN_STACK(u.container))
  if (untimed.length) h += `<h2>Connections that are not timed</h2><p class="lead">Seen, but their calls are missing in the numbers of these apps.</p>` +
    table([["Program"], ["Container"], ["Host"], ["Port", "n"], ["Connections", "n"], ["Why"]], untimed.slice(0, 50).map((u) => `<tr><td class="fn">${H(u.comm)}</td><td class="mono small">${H(u.container ? `${u.workload && u.workload !== u.container ? `${u.workload}/` : ""}${u.container}` : /\./.test(u.containerId ?? "") ? u.containerId : (u.containerId ?? "").slice(0, 12) || "none")}</td><td>${H(u.node)}</td><td class="n">${H(String(u.port))}</td><td class="n">${int(u.connections)}</td><td>${H(UNTIMED[u.why] ?? u.why)}</td></tr>`))
  if (!out.configured.length) h += `<p class="muted small">The collectors' own reports are not shown: give this page <code>PRIOBY_STATUS=&lt;host&gt;:9464</code> (the Compose file and Kubernetes manifest do).</p>`
  return h
}

// ---------- router ----------
const PAGES = { apps, app, fn: fnPage, explore, compare: comparePage, sdk, hosts }
let seq = 0, lastView = "", drawing = 0, drawn = 0
// silent: a Live refresh, which keeps the page on screen until the new one is ready. drawing: pages (and the parts
// they load after) still waiting for the server; drawn: when the last one finished
async function render(silent = false) {
  drawing++
  try { await draw(silent) } finally { drawing--; drawn = Date.now() }
}
async function draw(silent) {
  const { page, q } = route(), n = ++seq, nav = page === "app" || page === "fn" ? "apps" : page
  applyRange(q)
  if (!silent) ownTime = null
  appNs = "" // the app, function and compare pages set it again from their address
  document.querySelectorAll("nav a[data-page]").forEach((a) => a.dataset.page === nav ? a.setAttribute("aria-current", "page") : a.removeAttribute("aria-current"))
  // the old page stays, dimmed under the progress bar, until the new one is ready (parts that load later draw as they arrive)
  if (!silent) { $("#main").classList.add("stale"); $("#main").setAttribute("aria-busy", "true"); $("#status").textContent = "Loading" }
  const view = `${page}?${[...q].filter(([k]) => !["since", "from", "to"].includes(k)).join("&")}`
  $("#bar").className = "on"
  const mine = []
  later.length = 0
  appSignals = null
  let h
  try { h = await (PAGES[page] ?? apps)(q) } catch (e) { h = `<p class="err">${H(e.message)}</p>` }
  mine.push(...later.splice(0))
  if (n !== seq) return // a newer page started meanwhile
  $("#bar").className = ""
  const y = scrollY
  $("#main").innerHTML = h
  $("#main").classList.remove("stale"); $("#main").removeAttribute("aria-busy")
  if (silent || view === lastView) scrollTo(0, y); else scrollTo(0, 0) // a new page starts at its top; a new range keeps the place
  lastView = view
  if (!silent) $("#status").textContent = `${$("#main h1")?.textContent ?? "Page"} loaded`
  const parts = mine.map((f) => f())
  const f = $("#f")
  if (f) {
    f.addEventListener("submit", (e) => {
      e.preventDefault()
      const p = Object.fromEntries(new FormData(f))
      if (page === "app") p.container = q.get("container")
      for (const k of ["at", "aFrom", "aTo", "bFrom", "bTo"]) if (p[k]) p[k] = new Date(p[k]).getTime() // datetime-local, in the reader's time zone
      go(page === "app" ? "app" : "compare", p)
    })
    const mode = q.get("mode") === "time" ? { mode: "time" } : {} // another app has restarts of its own
    $("#what")?.addEventListener("change", (e) => { const [kind, at] = e.target.value.split("="); go("compare", { container: $("#c").value, ...($("#ns") ? { namespace: $("#ns").value } : {}), ...(kind === "builds" ? {} : { mode: kind, ...(at ? { at } : {}) }) }) })
    $("#c")?.addEventListener("change", (e) => go("compare", { container: e.target.value, ...mode }))
    $("#ns")?.addEventListener("change", (e) => go("compare", { container: $("#c").value, namespace: e.target.value, ...mode }))
  }
  await Promise.allSettled(parts)
}
const saved = localStorage.getItem("prioby.since")
if ([...$("#since").options].some((o) => o.value === saved)) $("#since").value = saved
$("#since").addEventListener("change", () => { localStorage.setItem("prioby.since", $("#since").value); setRange({ since: $("#since").value }) })
// From and To typed in: the same as a range dragged on a chart, without a mouse
$("#trange").addEventListener("submit", (e) => {
  e.preventDefault()
  const from = new Date($("#tfrom").value).getTime(), to = new Date($("#tto").value).getTime()
  if (from < to) { $("#pick").open = false; setCustom(from, to); return }
  $("#tto").setCustomValidity("To must be after From"); $("#tto").reportValidity()
})
$("#tto").addEventListener("input", () => $("#tto").setCustomValidity(""))
// a link to this view with the range pinned (the address bar's moves with time: "last hour" is a different hour later)
$("#copylink").addEventListener("click", async (e) => {
  const [from, to] = pageBounds(), b = e.currentTarget
  b.textContent = await copied(location.href.split("#")[0] + hashWith({ from: Math.round(from), to: Math.round(to) }))
  setTimeout(() => { b.textContent = "Copy link" }, 2000)
})
$("#custom button").addEventListener("click", () => setCustom(null))
$("#theme").addEventListener("click", () => { const t = document.documentElement.dataset.theme === "dark" ? "light" : "dark"; document.documentElement.dataset.theme = t; localStorage.setItem("prioby.theme", t) })
// Live: refresh 10 s after the last refresh finished (never two at once: a slow Parca refreshes less often; Compare
// after a minute: it asks Parca over 100 queries, for a verdict on minutes of data), unless
// the reader has a function panel or a flame graph open, or the tab is hidden
const liveBtn = $("#live")
const setLive = (on) => { liveBtn.setAttribute("aria-pressed", on); liveBtn.querySelector(".dot").classList.toggle("on", on); localStorage.setItem("prioby.live", on ? "1" : "0"); if (on && custom) setCustom(null) }
liveBtn.addEventListener("click", () => setLive(liveBtn.getAttribute("aria-pressed") !== "true"))
setLive(localStorage.getItem("prioby.live") === "1")
setInterval(() => {
  if (liveBtn.getAttribute("aria-pressed") !== "true" || drawing || Date.now() - drawn < (route().page === "compare" ? 60e3 : 10e3) || custom || document.hidden || document.querySelector("tr.details, details.flame[open], details.ctable[open], #fg .fg, .life, #fnflame[open], input:focus, #pick[open]")) return
  render(true)
}, 1e3)
addEventListener("hashchange", () => render())
// the health strip: Parca, the agents and the collectors in one line, every 30 s over the last 5 minutes whatever
// the page's range (a 7-day /api/hosts call every 30 s would be too heavy)
async function healthStrip() {
  const el = $("#health"), t = el.querySelector(".t")
  try {
    const r = await fetch("api/hosts?since=5m"), h = await r.json().catch(() => ({ error: `HTTP ${r.status}` }))
    if (!r.ok || h.error) throw new Error(h.error ?? `HTTP ${r.status}`)
    const { state, text } = healthLine(h)
    el.className = `health ${state}`; t.textContent = text; el.title = `${text}. Open Health for the details.`
  } catch (e) { el.className = "health bad"; t.textContent = `Health unknown: ${e.message}` }
  el.hidden = false
}
healthStrip()
setInterval(() => { if (!document.hidden) healthStrip() }, 30e3)
// Enter or Space on a column title sorts like a click (the Apps table, and every other table)
document.addEventListener("keydown", (e) => { if ((e.key === "Enter" || e.key === " ") && e.target.matches?.(".card thead th[tabindex]")) { e.preventDefault(); e.target.click() } })
onFunctionClicks()
onPageClicks()
onTableSort()
onAppsTable()
render()
