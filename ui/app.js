// The Prioby page: Apps, one app, Explore, Compare, SDK data, Hosts. Reads only this page's own server (/api/...).
import { H, fmt, int, pct, amount, perCall, flameGraph, diffTree, timeChart, chartLines, rateFormat } from "./views.js"

const $ = (s) => document.querySelector(s)
const ago = (t) => { if (!t) return "never"; const s = Math.round((Date.now() - t) / 1000); return s < 90 ? `${s} s ago` : s < 5400 ? `${Math.round(s / 60)} min ago` : s < 129600 ? `${Math.round(s / 3600)} h ago` : `${Math.round(s / 86400)} d ago` }
const clock = (t) => new Date(t).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit" })

// ---------- the time range: the menu, or a range dragged on a chart ----------
let custom = null // [from, to] epoch ms
const rangeParams = () => custom ? { from: custom[0], to: custom[1] } : { since: $("#since").value }
const rangeBounds = () => custom ?? (() => { const m = /^(\d+)([mhd])$/.exec($("#since").value); const now = Date.now(); return [now - Number(m[1]) * { m: 6e4, h: 36e5, d: 864e5 }[m[2]], now] })()
function setCustom(from, to) {
  custom = from ? [from, to] : null
  $("#custom").hidden = !custom
  if (custom) $("#custom span").textContent = `${clock(from)} – ${clock(to)}`
  render()
}

async function get(path, params = {}) {
  const r = await fetch(`api/${path}?${new URLSearchParams({ ...rangeParams(), ...params })}`)
  const body = await r.json().catch(() => ({ error: `HTTP ${r.status}` }))
  if (!r.ok || body.error) throw new Error(body.error ?? `HTTP ${r.status}`)
  return body
}
const route = () => { const [path, qs] = location.hash.slice(2).split("?"); return { page: path || "apps", q: new URLSearchParams(qs) } }
const go = (page, params) => { location.hash = `#/${page}?${new URLSearchParams(params)}` }
const href = (page, params) => `#/${page}?${H(new URLSearchParams(params))}`
const table = (head, rows, empty = "No data in this time range.") => rows.length
  ? `<div class="card"><table><thead><tr>${head.map(([t, c]) => `<th${c ? ` class="${c}"` : ""}>${t}</th>`).join("")}</tr></thead><tbody>${rows.join("")}</tbody></table></div>`
  : `<p class="muted">${empty}</p>`
const OWN_CODE_HINT = `Rows are the functions with the most time, runtime and kernel frames included. Type a pattern in <b>Only functions matching</b> to keep your own code: <code>^main\\.</code> (Go), a package or class name (<code>shop</code>).`
const MEMORY = [
  ["Node.js", "inuse_space", "bytes still alive, sampled about once per 32 KiB allocated"],
  ["Python", "inuse_space", "bytes still alive of the objects allocated during 0.2 s of every 10 s"],
  ["Ruby", "inuse_space", "bytes still alive of the objects allocated during 0.2 s of every 10 s; one frame per sample"],
  ["Java", "alloc_space", "bytes allocated (the allocation rate), not what is still alive"],
  [".NET", "alloc_space", "bytes allocated (the allocation rate), not what is still alive"],
  ["Bun", "—", "no memory data: Bun has no sampling heap profiler"],
]
// what each profile type is, in words
const TYPE_NAMES = {
  "prioby_net:net_wait": "Waits on the database and other services (Prioby)", "prioby_net:calls": "Network calls (Prioby)",
  "prioby_fsync:fsync_wait": "Disk flush waits (Prioby)", "prioby_fsync:calls": "Disk flushes (Prioby)",
  "prioby_calls:calls": "Function calls (Prioby -calls)", "prioby_async:async_wait": "Async waits (Prioby SDK)", "prioby_async:calls": "Async calls (Prioby SDK)",
  "prioby_memory:inuse_space": "Live memory (Prioby SDK)", "prioby_memory:alloc_space": "Memory allocated (Prioby SDK)", "prioby_ping:wait": "Health check (ignore)", "prioby_ping:calls": "Health check (ignore)",
  "parca_agent:samples": "CPU (Parca agent)", "parca_agent:wallclock": "Off-CPU and on-CPU time (Parca agent)",
  "fireweave_net:net_wait": "Network waits, old name (before 0.1.0)", "fireweave_net:calls": "Network calls, old name", "fireweave_fsync:fsync_wait": "Disk flush waits, old name", "fireweave_fsync:calls": "Disk flushes, old name",
}
const typeName = (t) => TYPE_NAMES[`${t.name}:${t.sampleType}`] ?? `${t.name} ${t.sampleType} (${t.sampleUnit})`
let TYPES = null
const types = async () => TYPES ??= (await get("types")).types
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
      try { flameGraph(body, await get("flame", { query })) } catch (e) { body.innerHTML = `<p class="err">${H(e.message)}</p>` }
    })
  })
  return `<details class="flame" id="${id}"><summary>${label}</summary><div class="body"></div></details>`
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
      ${f.file ? `<div class="small mono muted">${H(f.file)}${f.lines.length ? ": " + f.lines.map(([l, v]) => `line ${l} (${pct(v / f.total)})`).join(", ") : ""}</div>` : ""}
      <a class="small" href="${href("explore", { query, search: fn })}">Open in Explore</a></div>
    <div class="charts"><div class="a"></div><div class="b"></div></div>
    <div class="grid2"><div>${list("Called from", f.callers)}</div><div>${list("Calls into", f.callees)}</div></div>`
  const [from, to] = rangeBounds()
  timeChart(el.querySelector(".a"), { title: withCalls ? "Calls in each slice of the range" : "Total in each slice of the range", series: [{ name: fn, points: f.points.map(([t, v, c]) => [t, withCalls ? c : v]) }], format: withCalls ? (v) => int(v) : (v) => amount(v, f.unit), from, to, onRange: setCustom })
  if (withCalls) timeChart(el.querySelector(".b"), { title: "Time per call in each slice", series: [{ name: fn, points: f.points.map(([t, v, c]) => [t, c ? v / c : null]) }], format: (v) => amount(v, f.unit), from, to, onRange: setCustom })
}
// Clicking a function name in a table opens its panel in a row below it.
function onFunctionClicks() {
  $("#main").addEventListener("click", (e) => {
    const b = e.target.closest("button.fnbtn")
    if (!b) return
    const tr = b.closest("tr"), next = tr.nextElementSibling
    if (next?.classList.contains("details")) { next.remove(); return }
    const d = document.createElement("tr")
    d.className = "details"
    d.innerHTML = `<td colspan="${tr.children.length}"><div class="panel"></div></td>`
    tr.after(d)
    functionPanel(d.querySelector(".panel"), { query: b.dataset.query, calls: b.dataset.calls || null, fn: b.dataset.fn })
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
// Prioby's and Parca's own containers (Compose: <project>-parca-1, -parca-agent-1, -prioby-1, -ui-1; Kubernetes: parca-agent, prioby).
// shortcut: by name only; a user's app named like them is hidden too (the checkbox shows it).
const OWN_STACK = (c) => /parca|prioby/.test(c) && /(^|[-_])(parca|parca-agent|prioby|ui)(-\d+)?$/.test(c)
const avg = (ns, n) => n ? amount(ns / n, "nanoseconds") : "—"
const bar = (v, max, text) => `<div class="barcell"><span>${text}</span><div class="track"><i style="width:${max ? Math.max(v ? 2 : 0, 100 * v / max).toFixed(1) : 0}%"></i></div></div>`
// The install commands, as in README.md and docs/how-to-use.md; keep them in step.
const REL = "https://github.com/kalyanChowdary2000/prioby-profiler/releases/download/v1.0.0"
const SETUP = {
  docker: { title: "Get started in 3 commands", sub: "One Linux host with Docker. Parca comes with it.", lines: ["mkdir prioby && cd prioby", `for f in compose.yml parca-agent.yaml parca.yaml; do curl -fsSLO ${REL}/$f; done`, "docker compose --profile parca up -d"], foot: "Then open <b>http://localhost:7171</b>. Uninstall: <code>docker compose down</code>." },
  parca: { title: "Your own Parca: 3 commands", sub: "Already run a Parca server? Point Prioby at it.", lines: ["mkdir prioby && cd prioby", `for f in compose.yml parca-agent.yaml parca.yaml; do curl -fsSLO ${REL}/$f; done`, "PARCA=10.0.0.5:7070 docker compose up -d"], foot: "Use your Parca's address. Details: docs/existing-parca.md." },
  k8s: { title: "Kubernetes in 4 steps", sub: "From a clone of the repository. One collector per node.", lines: ["# Parca server and agent, as Parca documents them", "kubectl apply -f https://github.com/parca-dev/parca/releases/download/v0.30.1/kubernetes-manifest.yaml", "kubectl apply -f https://github.com/parca-dev/parca-agent/releases/download/v0.52.1/kubernetes-manifest.yaml", "kubectl apply -f deploy/kubernetes/parca-agent-config.yaml", "kubectl -n parca rollout restart daemonset/parca-agent", "kubectl apply -f deploy/kubernetes/prioby.yaml", "kubectl apply -f deploy/kubernetes/ui.yaml", "kubectl -n parca port-forward svc/prioby-ui 7171 &"], foot: "Then open <b>http://localhost:7171</b>. All steps: docs/how-to-use.md, section 4." },
}
const setupCode = (k) => SETUP[k].lines.map((l) => l.startsWith("#") ? `<span class="c">${H(l)}</span>` : `<span class="p">$ </span>${H(l)}`).join("\n")
const setupCard = (k = "docker") => `<div class="setup" id="setup"><h2>${SETUP[k].title}</h2><p class="sub">${SETUP[k].sub}</p>
  <div class="seg" role="tablist">${[["docker", "Docker"], ["parca", "Your own Parca"], ["k8s", "Kubernetes"]].map(([v, t]) => `<button type="button" role="tab" data-setup="${v}" class="${v === k ? "on" : ""}" aria-selected="${v === k}">${t}</button>`).join("")}</div>
  <pre><button type="button" class="copy" data-copy="${k}">Copy</button>${setupCode(k)}</pre><p class="foot">${SETUP[k].foot}</p></div>`
function onSetupClicks() {
  $("#setup")?.addEventListener("click", async (e) => {
    const tab = e.target.closest("[data-setup]"), copy = e.target.closest("[data-copy]")
    if (tab) { $("#setup").outerHTML = setupCard(tab.dataset.setup); onSetupClicks() }
    if (copy) { await navigator.clipboard?.writeText(SETUP[copy.dataset.copy].lines.join("\n")).catch(() => {}); copy.textContent = "Copied" }
  })
}
async function apps() {
  const { apps } = await get("apps")
  const showOwn = localStorage.getItem("prioby.showOwn") === "1", own = apps.filter((a) => OWN_STACK(a.container)).length
  const list = apps.filter((a) => showOwn || !OWN_STACK(a.container)).map((a) => ({ ...a, wait: a.netNs + a.fsyncNs })).sort((x, y) => y.wait - x.wait || y.cpuNs - x.cpuNs)
  const max = Math.max(0, ...list.map((a) => a.wait))
  later.push(() => {
    $("#appq")?.addEventListener("input", (e) => {
      const t = e.target.value.toLowerCase()
      document.querySelectorAll("tr.go").forEach((tr) => { tr.hidden = !tr.dataset.name.includes(t) })
    })
    $("#own")?.addEventListener("change", (e) => { localStorage.setItem("prioby.showOwn", e.target.checked ? "1" : "0"); render() })
  })
  const tot = list.reduce((x, a) => ({ wait: x.wait + a.wait, calls: x.calls + a.netCalls + a.fsyncCalls, hosts: new Set([...x.hosts, ...a.nodes]) }), { wait: 0, calls: 0, hosts: new Set() })
  const worst = list[0]?.wait ? list[0] : null
  later.push(onSetupClicks)
  const kpi = (color, label, big, sub, link) => `<${link ? `a href="${link}"` : "div"} class="kpi" style="--k:${color}"><span class="label">${label}</span>${big}<span class="label">${sub}</span></${link ? "a" : "div"}>`
  return `<section class="hero"><div class="pitch"><h1>Find the function behind every slow wait.</h1>
    <p>CPU profilers miss the time your app spends waiting on databases, other services and disk. Prioby times each of those waits in the Linux kernel and names the function that made it. Your code does not change.</p>
    <ol><li><b>1</b><span>Run three commands on a Linux host with Docker (kernel 5.10 or newer).</span></li><li><b>2</b><span>Prioby sees every container on the host: Go, Rust, Java, .NET, Python, Ruby, Node.js.</span></li><li><b>3</b><span>Open this page: each app, its slowest functions, time per call, flame graphs, before and after a deploy.</span></li></ol></div>
    ${setupCard()}</section>
    <div class="kpis">${kpi("#4f46e5", "Apps watched", `<b>${int(list.length)}</b>`, `on ${int(tot.hosts.size)} host${tot.hosts.size === 1 ? "" : "s"}`)}
    ${kpi("#7c3aed", "Time spent waiting", `<b>${tot.wait ? amount(tot.wait, "nanoseconds") : "none"}</b>`, "databases, services, disk")}
    ${kpi("#0891b2", "Calls and flushes timed", `<b>${int(tot.calls)}</b>`, "every one, not a sample")}
    ${worst ? kpi("#db2777", "Waiting longest", `<b class="fn">${H(worst.container)}</b>`, `${amount(worst.wait, "nanoseconds")} · open it →`, href("app", { container: worst.container, version: worst.version })) : kpi("#db2777", "Waiting longest", "<b>—</b>", "no waits in this range")}</div>
    <h2>Apps</h2><p class="lead">The apps that waited longest come first. Click an app to see which of its functions waited, on what, and for how long.</p>
    <div class="toolbar"><input id="appq" type="search" placeholder="Filter apps by name" aria-label="Filter apps by name" size="28">
    ${own ? `<label class="check"><input type="checkbox" id="own"${showOwn ? " checked" : ""}> Show Prioby's and Parca's own containers (${own})</label>` : ""}</div>` +
    table([["App"], ["Version"], ["Time waiting", "n"], ["Database and service calls", "n"], ["Avg per call", "n"], ["Disk flushes", "n"], ["Avg per flush", "n"], ["CPU", "n"], ["Hosts"], ["Last data"]],
      list.map((a) => `<tr class="go" data-href="${href("app", { container: a.container, version: a.version })}" data-name="${H(a.container.toLowerCase())}"><td><a href="${href("app", { container: a.container, version: a.version })}">${H(a.container)}</a></td><td>${H(a.version) || '<span class="muted">none</span>'}</td>` +
        `<td class="n">${bar(a.wait, max, a.wait ? amount(a.wait, "nanoseconds") : "—")}</td><td class="n">${int(a.netCalls)}</td><td class="n">${avg(a.netNs, a.netCalls)}</td><td class="n">${int(a.fsyncCalls)}</td><td class="n">${avg(a.fsyncNs, a.fsyncCalls)}</td><td class="n">${amount(a.cpuNs, "nanoseconds")}</td><td>${H(a.nodes.join(", "))}</td><td>${ago(a.last)}</td></tr>`),
      "No containers in this time range. Is the Parca agent running, with the relabel rules that add the container label (deploy/parca-agent.yaml)?")
}

// ---------- One app ----------
function waitSection(title, rows, query, calls, id = "") {
  if (!rows.length) return `<h2${id ? ` id="${id}"` : ""}>${H(title)}</h2><p class="muted">None in this time range.</p>`
  return `<h2${id ? ` id="${id}"` : ""}>${H(title)}</h2>` + waitCharts(query, calls, title.replace(/ \(.*/, "")) +
    table([["Function <span class='muted small'>(click for callers, callees, over time)</span>"], ["Calls", "n"], ["Wait", "n"], ["Per call", "n"]],
      rows.map((r) => `<tr><td class="fn">${fnButton(r.fn, query, calls)}</td><td class="n">${int(r.a.calls)}</td><td class="n">${amount(r.a.ns, "nanoseconds")}</td><td class="n"><b>${perCall(r.a.ns, r.a.calls, "nanoseconds")}</b></td></tr>`)) +
    flameToggle(query)
}
async function app(q) {
  const container = q.get("container"), version = q.get("version") ?? "", asked = q.get("match") // none: let the server pick
  let out, all, match = asked ?? ""
  const top = (versions) => `<div class="crumb"><a href="#/apps">Apps</a> › ${H(container)}</div><h1>${H(container)}${version ? ` <span class="muted">version ${H(version)}</span>` : ""}</h1>
    <form class="bar" id="f"><label>Version<select name="version"><option value="">all versions</option>${versions.map((v) => `<option${v === version ? " selected" : ""}>${H(v)}</option>`).join("")}</select></label>
    <label>Only functions matching (a name, or a regular expression)<input name="match" value="${H(match)}" placeholder="e.g. listProducts, ^main\\. or shop" size="34"></label><button>Show</button>${match ? ` <a class="small" href="${href("app", { container, version, match: "" })}">Show all functions</a>` : ""}</form>`
  try { [out, { apps: all }] = await Promise.all([get("app", { container, version, match: asked ?? "auto" }), get("apps")]); match = asked ?? out.match ?? "" } catch (e) { return top(version ? [version] : []) + `<p class="err">${H(e.message)}</p>` }
  const mine = all.filter((a) => a.container === container), versions = [...new Set([...mine.map((a) => a.version).filter(Boolean), ...(version ? [version] : [])])]
  const t = mine.filter((a) => !version || a.version === version).reduce((x, a) => ({ netNs: x.netNs + a.netNs, netCalls: x.netCalls + a.netCalls, fsyncNs: x.fsyncNs + a.fsyncNs, fsyncCalls: x.fsyncCalls + a.fsyncCalls, cpuNs: x.cpuNs + a.cpuNs }), { netNs: 0, netCalls: 0, fsyncNs: 0, fsyncCalls: 0, cpuNs: 0 })
  const s = out.sides.a, Q = out.queries
  const counted = out.cpu.some((r) => r.a.calls)
  const [net, fsync, adb, ahttp, agrpc] = Object.keys(out.waits)
  const sdk = out.waits[adb].length || out.waits[ahttp].length || out.waits[agrpc].length || Object.keys(out.memory).length
  const stat = (id, label, big, sub) => `<button type="button" class="stat" data-jump="${id}"><span class="label">${label}</span><b>${big}</b><span class="label">${sub}</span></button>`
  const big = [[net, "waiting on databases and services"], [fsync, "waiting on disk flushes"], [adb, "in async database calls"], [ahttp, "in async HTTP calls"], [agrpc, "in gRPC calls"]]
    .flatMap(([k, what]) => out.waits[k].slice(0, 1).map((r) => ({ ...r, what }))).sort((x, y) => y.a.ns - x.a.ns)[0]
  let h = top(versions) + (big ? `<div class="answer"><span class="big" aria-hidden="true">🎯</span><div>The function that waited longest: <code>${H(big.fn)}</code>, ${amount(big.a.ns, "nanoseconds")} ${big.what}${big.a.calls ? ` over ${int(big.a.calls)} calls, <b>${perCall(big.a.ns, big.a.calls, "nanoseconds")} per call</b>` : ""}.</div></div>` : "") + `<div class="summary">` +
    stat("s-net", "Waiting on databases and services", t.netCalls ? amount(t.netNs, "nanoseconds") : "none", t.netCalls ? `${int(t.netCalls)} calls · ${avg(t.netNs, t.netCalls)} each` : "no calls timed") +
    stat("s-disk", "Waiting on disk flushes", t.fsyncCalls ? amount(t.fsyncNs, "nanoseconds") : "none", t.fsyncCalls ? `${int(t.fsyncCalls)} flushes · ${avg(t.fsyncNs, t.fsyncCalls)} each` : "no fsync") +
    stat("s-cpu", "CPU", amount(t.cpuNs, "nanoseconds"), "on-CPU time, sampled") +
    stat("s-sdk", "From the SDK", sdk ? "yes" : "none", sdk ? "async calls, gRPC, memory" : "optional: docs/sdk") + `</div>` +
    `<p class="lead">Each row below is a function and the time spent in calls that passed through it. Click a function to see when it waited, who called it and what it called. Containers ${H(s.containerIds.map((c) => c.slice(0, 12)).join(", "))}.</p>`
  const picked = out.roots.find((r) => r.pattern === out.match)
  if (picked && asked == null) h += `<p class="box small">Showing your code only: functions in <code>${H(picked.root)}</code>. <a href="${href("app", { container, version, match: "" })}">Show all functions</a></p>`
  else if (!match) h += `<p class="muted small">${OWN_CODE_HINT}</p>`
  if (out.roots.length) h += `<div class="chips"><span class="muted small">Only code in:</span>${out.roots.map((r) => `<a class="chip${r.pattern === match ? " on" : ""}" href="${href("app", { container, version, match: r.pattern })}">${H(r.root)}</a>`).join("")}<a class="chip${match ? "" : " on"}" href="${href("app", { container, version, match: "" })}">all functions</a></div>`
  h += waitSection("Waits on databases and other services (network)", out.waits[net], Q[net], Q[net + " calls"], "s-net")
  h += waitSection("Disk flushes (fsync)", out.waits[fsync], Q[fsync], Q[fsync + " calls"], "s-disk")
  h += `<h2 id="s-cpu">CPU per function</h2>` + rateChart(Q.cpu, "CPU over time") +
    table([["Function"], ["CPU", "n"], ["Share of app CPU", "n"], ...(counted ? [["Calls", "n"], ["CPU per call", "n"]] : [])],
      out.cpu.map((r) => `<tr><td class="fn">${fnButton(r.fn, Q.cpu, counted ? Q.calls : null)}</td><td class="n">${amount(r.a.ns, "nanoseconds")}</td><td class="n">${pct(r.a.share)}</td>` + (counted ? `<td class="n">${int(r.a.calls)}</td><td class="n">${perCall(r.a.ns, r.a.calls, "nanoseconds")}</td>` : "") + `</tr>`)) +
    flameToggle(Q.cpu)
  if (!counted) h += `<p class="muted small">CPU per call needs the collector's <code>-calls</code> (native code; docs/install.md).</p>`
  h += `<h2 id="s-sdk">From the SDK</h2>`
  if (!sdk) h += `<p class="muted">No SDK data from this app. Node.js, Python, Ruby, Java, .NET and Bun apps can send async waits and memory with one line (docs/sdk/README.md).</p>`
  else {
    if (out.waits[adb].length) h += waitSection("Async database calls (SDK)", out.waits[adb], Q[adb], Q[adb + " calls"])
    if (out.waits[ahttp].length) h += waitSection("Async HTTP calls (SDK)", out.waits[ahttp], Q[ahttp], Q[ahttp + " calls"])
    if (out.waits[agrpc].length) h += waitSection("gRPC calls (SDK)", out.waits[agrpc], Q[agrpc], Q[agrpc + " calls"])
    for (const [type, m] of Object.entries(out.memory)) {
      const qy = Q["memory " + type]
      h += `<h2>${m.live ? "Live memory (bytes still alive)" : "Memory allocated"} <span class="muted small">${H(type)}</span></h2>` + rateChart(qy, m.live ? "Live memory over time" : "Allocation rate over time") +
        table(m.live ? [["Function"], ["Share of live memory", "n"]] : [["Function"], ["Allocated", "n"], ["Share", "n"]],
          m.rows.map((r) => `<tr><td class="fn">${fnButton(r.fn, qy)}</td>${m.live ? "" : `<td class="n">${amount(r.a, "bytes")}</td>`}<td class="n">${pct(r.shareA)}</td></tr>`)) +
        flameToggle(qy)
      if (m.live) h += `<p class="muted small">Live memory is a series of snapshots, so only the shares have a meaning over a time range. What "memory" means differs by language: see <a href="#/sdk">SDK data</a>.</p>`
    }
  }
  return h
}

// ---------- Explore: any profile type, any labels ----------
const MATCHER = /([A-Za-z_][A-Za-z0-9_]*)\s*(=~|!=|!~|=)\s*"((?:[^"\\]|\\.)*)"/g
const parseQuery = (s) => { const m = /^([A-Za-z0-9_:]+)\{(.*)\}$/.exec(s ?? ""); return m ? { type: m[1], filters: [...m[2].matchAll(MATCHER)].map((x) => [x[1], x[2], x[3].replace(/\\(.)/g, "$1")]) } : null }
const buildQuery = (type, filters) => `${type}{${filters.filter(([l, , v]) => l && v !== "").map(([l, op, v]) => `${l}${op}"${v.replace(/["\\]/g, "\\$&")}"`).join(",")}}`
async function explore(q) {
  const all = await types()
  const visible = all.filter((t) => !/^(prioby|fireweave)_ping$/.test(t.name))
  const parsed = parseQuery(q.get("query")) ?? { type: (all.find((t) => t.id.startsWith("prioby_net:net_wait")) ?? all[0])?.id, filters: [] }
  const type = all.find((t) => t.id === parsed.type)
  const by = q.get("by") ?? "", search = q.get("search") ?? "", view = q.get("view") ?? "flame"
  const { labels } = await get("labels")
  const opts = (list, v) => list.map(([val, text]) => `<option value="${H(val)}"${val === v ? " selected" : ""}>${H(text)}</option>`).join("")
  const filterRow = ([l, op, v] = ["", "=", ""], i) => `<div class="frow" data-i="${i}"><select name="l" aria-label="Label"><option value="">label…</option>${opts(labels.map((x) => [x, x]), l)}</select>
    <select name="op" aria-label="Match">${opts([["=", "is"], ["!=", "is not"], ["=~", "matches"], ["!~", "does not match"]], op)}</select>
    <input name="v" value="${H(v)}" list="vals${i}" placeholder="value" size="22" aria-label="Value"><datalist id="vals${i}"></datalist><button type="button" class="secondary rm" aria-label="Remove filter">×</button></div>`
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
  h += `<div class="tabs"><a href="${href("explore", { query, by, search, view: "flame" })}"${view === "flame" ? ' aria-current="page"' : ""}>Flame graph</a><a href="${href("explore", { query, by, search, view: "table" })}"${view === "table" ? ' aria-current="page"' : ""}>Table</a></div><div id="fg"><div class="loading">Loading…</div></div><div id="fpanel" class="panel"></div>`
  later.push(async () => {
    const el = $("#fg")
    let data
    try { data = await get("flame", { query }) } catch (e) { el.innerHTML = `<p class="err">${H(e.message)}</p>`; return }
    if (!data.tree.v) { el.innerHTML = `<p class="muted">No data for this selection in this time range.</p>`; return }
    const pick = (n) => { if (n.parent && !n.other) functionPanel($("#fpanel"), { query, calls: calls ? buildQuery(calls.id, parsed.filters) : null, fn: n.n }) }
    if (view === "flame") flameGraph(el, data, { search, onPick: pick })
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
      el.innerHTML = `<p class="small muted">Top ${rows.length} functions by total${search ? ` matching “${H(search)}”` : ""}. Total: the time in calls through the function; itself: not in what it called.</p>` +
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
      if (e.target.id === "add") { e.target.insertAdjacentHTML("beforebegin", filterRow(undefined, rows().length)) }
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
function changeCell(a, b, f, failOver) {
  if (a == null || b == null || !a) return `<td class="n">${f(a)} → ${f(b)}</td><td class="n">—</td>`
  const ch = 100 * (b - a) / a, lim = failOver ?? 20
  return `<td class="n">${f(a)} → ${f(b)}</td><td class="n ${ch > lim ? "worse" : ch < -lim ? "better" : ""}">${Math.round(ch) > 0 ? "+" : ""}${fmt(Math.round(ch) || 0, 0)}%</td>`
}
async function comparePage(q) {
  const { apps } = await get("apps")
  const containers = [...new Set(apps.map((a) => a.container))]
  const c = q.get("container") ?? containers[0] ?? ""
  const versions = apps.filter((a) => a.container === c && a.version).map((a) => a.version)
  const A = q.get("a") ?? versions[0] ?? "", B = q.get("b") ?? versions[1] ?? versions[0] ?? ""
  const failOver = q.get("failOver") ?? "20", match = q.get("match") ?? ""
  const opt = (list, v) => list.map((x) => `<option${x === v ? " selected" : ""}>${H(x)}</option>`).join("")
  let h = `<h1>Compare two builds</h1><p class="lead">One app, two versions (its <code>version</code> label), per function: the same numbers and the same gate as <code>compare.mjs</code> in CI. Cells turn red when a function got more than the threshold slower. The flame graph at the bottom shows where the shares moved.</p>
    <form class="bar" id="f"><label>App<select name="container" id="c">${opt(containers, c)}</select></label>
    <label>Version A (before)<select name="a">${opt(versions, A)}</select></label><label>Version B (after)<select name="b">${opt(versions, B)}</select></label>
    <label>Only functions matching<input name="match" value="${H(match)}" placeholder="e.g. ^main\\." size="18"></label>
    <label>Fail if slower by more than (%)<input name="failOver" value="${H(failOver)}" size="4"></label><button>Compare</button></form>`
  if (!containers.length) return h + `<p class="muted">No apps in this time range.</p>`
  if (versions.length < 2) h += `<p class="muted">${H(c)} has ${versions.length ? `one version (${H(versions[0])})` : "no version label"} in this time range. Set the label app.kubernetes.io/version, or org.opencontainers.image.version on the container (docs/compare.md), and widen the time range to cover both builds.</p>`
  if (!A || !B || !q.get("container")) return h
  let out
  try { out = await get("compare", { container: c, a: A, b: B, match, failOver }) } catch (e) { return h + `<p class="err">${H(e.message)}</p>` }
  const fo = out.failOver
  h += out.regressions.length
    ? `<div class="box fail"><span class="pill fail">Gate: fail</span> ${out.regressions.length} function${out.regressions.length > 1 ? "s" : ""} got more than ${fo}% worse<ul>${out.regressions.map((r) => `<li class="fn">${H(r)}</li>`).join("")}</ul><span class="small muted">Rows with fewer than 10 calls on a side are not judged.</span></div>`
    : fo != null ? `<div class="box ok"><span class="pill ok">Gate: pass</span> nothing rose by more than ${fo}% (rows with 10 or more calls on both sides).</div>` : ""
  if (!match) h += `<p class="muted small">${OWN_CODE_HINT}</p>`
  const [net, fsync, adb, ahttp, agrpc] = Object.keys(out.waits)
  for (const t of Object.keys(out.waits)) {
    if (!out.waits[t].length && t.endsWith("(SDK)")) continue
    h += `<h2>${H(t)}</h2>` + table([["Function"], ["Calls A → B", "n"], ["Per call A → B", "n"], ["Change", "n"]],
      out.waits[t].map((r) => `<tr><td class="fn">${H(r.fn)}</td><td class="n">${int(r.a.calls)} → ${int(r.b.calls)}</td>${r.a.calls >= 10 && r.b.calls >= 10 ? changeCell(r.a.nsPerCall, r.b.nsPerCall, (v) => amount(v, "nanoseconds"), fo) : `<td class="n">${amount(r.a.nsPerCall, "nanoseconds")} → ${amount(r.b.nsPerCall, "nanoseconds")}</td><td class="n muted">few calls</td>`}</tr>`))
  }
  const counted = out.cpu.some((r) => r.a.calls && r.b.calls)
  h += `<h2>CPU per function <span class="muted small">app CPU ${amount(out.cpuTotalNs.a, "nanoseconds")} → ${amount(out.cpuTotalNs.b, "nanoseconds")}</span></h2>` +
    table([["Function"], ["Share of app CPU A → B", "n"], ["Change, points", "n"], ...(counted ? [["CPU per call A → B", "n"], ["Change", "n"]] : [])],
      out.cpu.map((r) => `<tr><td class="fn">${H(r.fn)}</td><td class="n">${pct(r.a.share)} → ${pct(r.b.share)}</td><td class="n">${r.deltaPoints >= 0 ? "+" : ""}${fmt(r.deltaPoints)}</td>` +
        (counted ? (r.a.calls >= 10 && r.b.calls >= 10 ? changeCell(r.a.nsPerCall, r.b.nsPerCall, (v) => amount(v, "nanoseconds"), fo) : `<td class="n">—</td><td class="n muted">${r.a.calls || r.b.calls ? "few calls" : "not counted"}</td>`) : "") + `</tr>`))
  for (const [type, m] of Object.entries(out.memory))
    h += `<h2>${m.live ? "Live memory, share per function" : `Memory allocated (${H(type)})`}</h2>` + table([["Function"], ...(m.live ? [] : [["Allocated A → B", "n"]]), ["Share A → B", "n"]],
      m.rows.map((r) => `<tr><td class="fn">${H(r.fn)}</td>${m.live ? "" : `<td class="n">${amount(r.a, "bytes")} → ${amount(r.b, "bytes")}</td>`}<td class="n">${pct(r.shareA)} → ${pct(r.shareB)}</td></tr>`))
  // the difference as a flame graph
  const QA = out.queries.a, QB = out.queries.b
  const kinds = [["cpu", "CPU"], [net, "Network waits"], [fsync, "Disk flushes"], [adb, "Async database (SDK)"], [ahttp, "Async HTTP (SDK)"], [agrpc, "gRPC (SDK)"], ...Object.keys(out.memory).map((t) => ["memory " + t, `Memory ${t}`])].filter(([k]) => QA[k] && QB[k])
  h += `<h2>Where the shares moved</h2><form class="bar" id="dk"><label>Flame graph of<select name="k">${kinds.map(([k, n]) => `<option value="${H(k)}">${H(n)}</option>`).join("")}</select></label></form><div id="diff"><div class="loading">Loading…</div></div>`
  later.push(() => {
    const show = async () => {
      const k = $("#dk").k.value, el = $("#diff")
      el.innerHTML = `<div class="loading">Loading…</div>`
      try {
        const [a, b] = await Promise.all([get("flame", { query: QA[k] }), get("flame", { query: QB[k] })])
        if (!b.tree.v) { el.innerHTML = `<p class="muted">No data for build B.</p>`; return }
        flameGraph(el, { unit: b.unit, tree: diffTree(a.tree, b.tree) }, { diff: true })
      } catch (e) { el.innerHTML = `<p class="err">${H(e.message)}</p>` }
    }
    $("#dk").addEventListener("change", show)
    show()
  })
  return h
}

// ---------- SDK ----------
async function sdk() {
  const { senders } = await get("sdk")
  const per = (k) => k?.calls ? amount(k.ns / k.calls, "nanoseconds") : "—"
  return `<h1>SDK data</h1><p class="lead">Apps that run a Prioby SDK send what the kernel cannot see: async database and HTTP waits (the function that started the call, even after it returned) and memory per function. Open an app for its functions.</p>` +
    table([["Service"], ["App (container)"], ["Process"], ["SDK"], ["Version"], ["DB calls", "n"], ["Per DB call", "n"], ["HTTP calls", "n"], ["Per HTTP call", "n"], ["Memory"], ["Last upload"]],
      senders.map((s) => `<tr><td>${H(s.service) || '<span class="muted">not set</span>'}</td><td>${s.container ? `<a href="${href("app", { container: s.container })}">${H(s.container)}</a>` : `<span class="muted">${H(s.container_id.slice(0, 12)) || "?"}</span>`}</td><td>${H(s.comm)}</td><td>${H(s.sdk_version)}</td><td>${H(s.version)}</td>` +
        `<td class="n">${int(s.db.calls)}</td><td class="n">${per(s.db)}</td><td class="n">${int(s.http.calls)}</td><td class="n">${per(s.http)}</td><td>${H(s.memory.join(", ")) || "—"}</td><td>${ago(s.last)}</td></tr>`),
      "No SDK data in this time range. An app sends it with PRIOBY_SDK_ENABLED=1 and one line at start-up (docs/sdk/README.md).") +
    `<h2>What "memory" means in each language</h2>` + table([["Language"], ["Profile"], ["What the number is"]], MEMORY.map((m) => `<tr><td>${m[0]}</td><td class="fn">${m[1]}</td><td>${m[2]}</td></tr>`)) +
    `<p class="muted small">"Still alive" answers what holds memory; "allocated" answers what makes the garbage collector work. Go and Rust memory comes from their own pprof endpoints, which Parca can collect: look at it in <a href="#/explore">Explore</a>.</p>`
}

// ---------- Hosts ----------
async function hosts() {
  const out = await get("hosts")
  let h = `<h1>Hosts</h1><p class="lead">Each collector's own report (its start-up checks, as <code>prioby -check</code> prints them, and how its writes to Parca go), and when Parca last received data from each host.</p><h2>Collectors</h2>`
  if (!out.configured.length) h += `<p class="muted">No collector addresses set. Start the collector with <code>-metrics :9464</code> and give this page <code>PRIOBY_STATUS=&lt;host&gt;:9464</code> (several: comma-separated; Kubernetes: the headless Service, deploy/kubernetes/ui.yaml).</p>`
  h += `<div class="grid">` + out.collectors.map((c) => {
    if (c.error) return `<div class="box fail"><b>${H(c.address)}</b><p class="err">${H(c.error)}</p></div>`
    const fails = c.checks.filter((x) => x.status === "fail").length, warns = c.checks.filter((x) => x.status === "warn").length
    const stale = !c.lastWrite || Date.now() / 1000 - c.lastWrite > 120
    return `<div class="box ${c.writeErrors && c.pendingWindows || fails ? "fail" : "ok"}"><b>${H(c.node)}</b> <span class="muted small">${H(c.address)} · prioby ${H(c.version)}</span>
      <table class="small"><tbody>
      <tr><td>Last write to Parca</td><td class="n">${c.lastWrite ? ago(c.lastWrite * 1000) : "none yet"}${stale ? ' <span class="pill warn" title="the collector writes only windows that have data">quiet</span>' : ""}</td></tr>
      <tr><td>Series written</td><td class="n">${int(c.seriesWritten)}</td></tr>
      <tr><td>Write errors (retried)</td><td class="n">${int(c.writeErrors)}</td></tr>
      <tr><td>Windows waiting</td><td class="n">${c.pendingWindows ? `<span class="pill warn">${int(c.pendingWindows)}</span>` : "0"}</td></tr>
      <tr><td>Windows dropped</td><td class="n">${c.windowsDropped ? `<span class="pill fail">${int(c.windowsDropped)}</span>` : "0"}</td></tr>
      <tr><td>Stacks from the kernel</td><td class="n">${int(c.traces)}</td></tr>
      </tbody></table>
      <details${fails || warns ? " open" : ""}><summary>Checks: ${c.checks.length - fails - warns} ok${warns ? `, ${warns} warning${warns > 1 ? "s" : ""}` : ""}${fails ? `, ${fails} failed` : ""}</summary><table class="small"><tbody>
      ${c.checks.map((x) => `<tr><td><span class="pill ${x.status}">${x.status}</span></td><td>${H(x.name)}${x.detail ? `<div class="muted">${H(x.detail)}</div>` : ""}</td></tr>`).join("")}</tbody></table></details></div>`
  }).join("") + `</div>`
  h += `<h2>Data in Parca, per host</h2>` + (out.parcaError ? `<p class="err">Parca cannot be reached (${H(out.parcaError)}). The collectors keep what they record for up to 5 minutes and send it when Parca is back: see <b>Windows waiting</b> above.</p>` : "") + table([["Host (node label)"], ["Last CPU profile (agent)"], ["Last wait profile (Prioby)"]],
    out.nodes.map((n) => `<tr><td>${H(n.node) || '<span class="muted">no node label</span>'}</td><td>${ago(n.agent)}</td><td>${ago(n.collector)}</td></tr>`))
  return h
}

// ---------- router ----------
const PAGES = { apps, app, explore, compare: comparePage, sdk, hosts }
let seq = 0
async function render() {
  const { page, q } = route(), n = ++seq, nav = page === "app" ? "apps" : page
  document.querySelectorAll("nav a").forEach((a) => a.dataset.page === nav ? a.setAttribute("aria-current", "page") : a.removeAttribute("aria-current"))
  $("#main").innerHTML = `<div class="loading">Loading…</div>`
  later.length = 0
  let h
  try { h = await (PAGES[page] ?? apps)(q) } catch (e) { h = `<p class="err">${H(e.message)}</p>` }
  if (n !== seq) return // a newer page started meanwhile
  $("#main").innerHTML = h
  for (const f of later.splice(0)) f()
  const f = $("#f")
  if (f) {
    f.addEventListener("submit", (e) => { e.preventDefault(); const p = Object.fromEntries(new FormData(f)); if (page === "app") p.container = q.get("container"); go(page === "app" ? "app" : "compare", p) })
    $("#c")?.addEventListener("change", (e) => go("compare", { container: e.target.value }))
  }
}
const saved = localStorage.getItem("prioby.since")
if ([...$("#since").options].some((o) => o.value === saved)) $("#since").value = saved
$("#since").addEventListener("change", () => { localStorage.setItem("prioby.since", $("#since").value); setCustom(null) })
$("#custom button").addEventListener("click", () => setCustom(null))
addEventListener("hashchange", render)
onFunctionClicks()
onPageClicks()
render()
