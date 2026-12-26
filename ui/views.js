// Drawing for the Prioby page: value formats, the flame graph, the time chart, the function panel.
// No library: plain DOM and SVG.

export const H = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c])
export const fmt = (x, d = 1) => x == null || !isFinite(x) ? "—" : Number(x).toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d })
export const int = (x) => x == null ? "—" : Math.round(x).toLocaleString("en-US")
export const pct = (x) => x == null || !isFinite(x) ? "—" : fmt(100 * x, 1) + "%"

// ---------- time ----------
const DAY = 864e5
// a time of day, with the day too when span (the range's length, ms) is more than one day
export const timeOf = (t, span = 0, seconds = false) => new Date(t).toLocaleString([], { ...(span >= DAY ? { month: "short", day: "numeric" } : {}), hour: "2-digit", minute: "2-digit", ...(seconds ? { second: "2-digit" } : {}) })
// the reader's time zone, short ("CET", "GMT+5:30"): page times are in it
export const zone = (t = Date.now()) => new Intl.DateTimeFormat([], { timeZoneName: "short" }).formatToParts(t).find((p) => p.type === "timeZoneName")?.value ?? ""
// a time as the value of a datetime-local input (local time, to the minute); new Date(value) reads it back
export const toLocalInput = (t) => new Date(t - new Date(t).getTimezoneOffset() * 6e4).toISOString().slice(0, 16)
// the time range a page URL names: {from, to} (epoch ms) or {since} (one of presets); null for none or a bad one
export function rangeOf(q, presets) {
  const from = Number(q.get("from")), to = Number(q.get("to"))
  if (from > 0 && to > from) return { from, to }
  return presets.includes(q.get("since")) ? { since: q.get("since") } : null
}
// Where the data starts in an /api/apps answer: the start of the first slice with any app's data, when slices before
// it are empty (Parca no longer holds them, or nothing ran); null when the data reaches the range's start, or no data.
// The server's dataFrom (Parca's oldest point) wins when it sends one.
export function dataStart({ apps, from, to, buckets, dataFrom }) {
  if (dataFrom != null) return dataFrom - from > 0.05 * (to - from) ? dataFrom : null // a first point a moment in is no gap
  for (let i = 0; i < buckets; i++) if (apps.some((a) => Object.values(a.spark).some((s) => s[i] > 0))) return i ? from + i * (to - from) / buckets : null
  return null
}

// how long ago a time was, in words ("8 s ago", "36 min ago"); none: "never"
export const ago = (t, now = Date.now()) => { if (!t) return "never"; const s = Math.round((now - t) / 1000); return s < 90 ? `${s} s ago` : s < 5400 ? `${Math.round(s / 60)} min ago` : s < 129600 ? `${Math.round(s / 3600)} h ago` : `${Math.round(s / 86400)} d ago` }

// ---------- apps ----------
// how long an app ran in the range, in ms: the slices in which one of its lines has a value, at least one of them
export const ranFor = (lines, slice) => slice * Math.max(1, lines[0].filter((_, i) => lines.some((l) => l[i])).length)
const addNull = (x, y) => x == null && y == null ? null : (x ?? 0) + (y ?? 0) // null: not measured on any of them
// Several /api/apps rows (builds of one app) as one, onto seed: totals and activity added, the latest data, every host
export const mergeApps = (rows, seed) => rows.reduce((x, a) => ({ ...x, cpuNs: x.cpuNs + a.cpuNs, netNs: addNull(x.netNs, a.netNs), netCalls: addNull(x.netCalls, a.netCalls),
  fsyncNs: addNull(x.fsyncNs, a.fsyncNs), fsyncCalls: addNull(x.fsyncCalls, a.fsyncCalls), last: Math.max(x.last, a.last), memBytes: addNull(x.memBytes, a.memBytes),
  nodes: [...new Set([...x.nodes, ...a.nodes])], memKind: x.memKind ?? a.memKind, allocBytes: addNull(x.allocBytes, a.allocBytes), runtime: x.runtime ?? a.runtime,
  collector: x.collector || a.collector, sdk: x.sdk || a.sdk, spark: Object.fromEntries(Object.keys(x.spark).map((k) => [k, x.spark[k].map((v, i) => v + a.spark[k][i])])) }), seed)
// The Apps rows with each app's builds folded into one row (by container and namespace): versions, newest first;
// version "" when there are several (the app page then shows all builds)
export function groupApps(apps, buckets) {
  const by = new Map()
  for (const a of apps) { const k = `${a.container}\u0000${a.namespace}`; by.set(k, [...(by.get(k) ?? []), a]) }
  return [...by.values()].map((rows) => {
    rows.sort((x, y) => y.last - x.last)
    const versions = rows.map((r) => r.version).filter(Boolean)
    if (rows.length === 1) return { ...rows[0], versions }
    const zero = Object.fromEntries(Object.keys(rows[0].spark).map((k) => [k, new Array(buckets).fill(0)]))
    return { ...mergeApps(rows, { ...rows[0], cpuNs: 0, netNs: null, netCalls: null, fsyncNs: null, fsyncCalls: null, last: 0, memBytes: null, memKind: null, allocBytes: null, runtime: null, nodes: [], collector: false, sdk: false, spark: zero }), version: "", versions }
  })
}

// ---------- health ----------
const FRESH = 5 * 60e3 // data newer than this: the part is sending
// Node names that do not meet, from /api/hosts: beside a Parca agent of the host's own the collector writes node=X and
// the agent node=Y, so a host looks like two, each missing a part. null when every collector's node has CPU data, or
// samples the CPU itself.
export function nodeMismatch(h) {
  const agent = new Set([...h.nodes.filter((x) => x.agent).map((x) => x.node), ...h.collectors.filter((c) => c.cpu === "prioby").map((c) => c.node)])
  const collector = new Set([...h.nodes.filter((x) => x.collector).map((x) => x.node), ...h.collectors.filter((c) => !c.error && c.node).map((c) => c.node)])
  const a = [...agent].filter((x) => !collector.has(x)), c = [...collector].filter((x) => !agent.has(x))
  return a.length && c.length ? { agent: a, collector: c, fix: `The collector writes node="${c.join('", "')}" and the Parca agent node="${a.join('", "')}". On one host, give both the same name: NODE_NAME for the collector (else it is the host's name), --node for the agent.` } : null
}
// The health strip from /api/hosts: one line on Parca, the hosts and the collectors; state good, warn or bad
export function healthLine(h, now = Date.now()) {
  if (h.parcaError) return { state: "bad", text: "Parca unreachable" }
  const n = h.nodes.length, fresh = (t) => t > 0 && now - t < FRESH
  if (!n) return { state: "bad", text: "no collector data in Parca in the last hour" }
  const cpu = h.nodes.filter((x) => fresh(x.agent)).length, cols = h.nodes.filter((x) => fresh(x.collector)).length, down = h.collectors.filter((c) => c.error).length
  const last = Math.max(0, ...h.nodes.flatMap((x) => [x.agent, x.collector])), differ = nodeMismatch(h)
  return { state: !cpu ? "bad" : down || differ || cpu < n ? "warn" : "good",
    text: [`${n} host${n === 1 ? "" : "s"}`, `CPU from ${cpu}`, `waits from ${cols}`, ...(differ ? ["node names differ"] : []), ...(down ? [`${down} collector${down === 1 ? "" : "s"} not answering`] : []), `last data ${ago(last, now)}`].join(" · ") }
}
// Getting started: the steps from install to the first app, each ok (true), a problem (false) or waiting (null), with
// a fix. hosts: /api/hosts; types: /api/types' list; apps: /api/apps' rows; shown: the rows left after hiding
// Prioby's and Parca's own containers.
export function gettingStarted({ hosts, types, apps, shown }) {
  const up = hosts.collectors.filter((c) => !c.error), warns = up.flatMap((c) => (c.checks ?? []).filter((x) => x.status === "warn").map((x) => `${c.node}: ${x.name}${x.detail ? `: ${x.detail}` : ""}`))
  const wrote = up.some((c) => c.seriesWritten > 0) || types.some((t) => /^prioby_(net|fsync|ping)$/.test(t.name)), agent = hosts.nodes.some((n) => n.agent > 0)
  return [
    { ok: !hosts.parcaError, title: "The page reaches Parca", detail: hosts.parcaError ? `no answer: ${hosts.parcaError}` : "Parca answers", fix: "Check the PARCA address this page uses (docs/install.md)." },
    { ok: hosts.configured.length ? up.length > 0 : null, title: "A Prioby collector answers", detail: !hosts.configured.length ? "this page has no collector addresses" : up.length ? `${up.length} of ${hosts.collectors.length} answer` : hosts.collectors.map((c) => `${c.address}: ${c.error}`).join("; "),
      fix: hosts.configured.length ? "Run prioby -check on the host, or see docker compose logs prioby." : "Give this page PRIOBY_STATUS=<host>:9464, the collectors' -metrics addresses (the Compose file and Kubernetes manifest do)." },
    ...(warns.length ? [{ ok: null, title: "Start-up warnings", detail: warns.join("; "), fix: "Each says what the collector cannot do on that host (docs/troubleshooting.md)." }] : []),
    { ok: wrote || null, title: "The collector writes to Parca", detail: wrote ? "Prioby's data is in Parca" : "no write yet", fix: up.some((c) => c.pendingWindows) ? "Windows wait to be sent: check the collector's Parca address and PRIOBY_TOKEN." : "It writes when an app makes network calls or disk flushes: send some traffic." },
    { ok: agent || (hosts.parcaError ? null : false), title: "CPU samples arrive", detail: agent ? "CPU profiles arrive" : hosts.parcaError ? "unknown until Parca answers" : "no CPU profiles in the last hour", fix: "The collector takes them, unless CPU_HZ=0 or a Parca agent runs on the host: docker compose ps, docker compose logs prioby." },
    { ok: apps.length ? true : agent ? false : null, title: "Apps are labelled", detail: apps.length ? `${apps.length} app${apps.length === 1 ? "" : "s"}` : "CPU arrives with no container label", fix: "A Parca agent of your own needs the relabel rules that add container, container_id and version (docs/existing-parca.md)." },
    { ok: shown ? true : apps.length || hosts.parcaError ? null : false, title: "Your apps show up", detail: shown ? `${shown} app${shown === 1 ? "" : "s"}` : apps.length ? "only Prioby's and Parca's own containers in this time range" : "none yet", fix: "Start your app, or pick a longer time range." },
  ]
}

// ---------- compare ----------
// Compare's two time windows (epoch ms): from the URL (aFrom, aTo, bFrom, bTo), else B the page's range and A the
// same length just before it ("previous period"), ending one 10 s write earlier so no window counts the other's calls
export const GAP = 10e3
export function compareWindows(q, [from, to]) {
  const n = (k) => Number(q.get(k)) || null, b = [n("bFrom") ?? from, n("bTo") ?? to], len = b[1] - b[0]
  const a = [n("aFrom") ?? b[0] - GAP - len, n("aTo") ?? b[0] - GAP]
  return Object.fromEntries([["aFrom", a[0]], ["aTo", a[1]], ["bFrom", b[0]], ["bTo", b[1]]].map(([k, v]) => [k, Math.round(v)]))
}
// An app's changes, oldest first, from its starts (/api/starts): those less than two minutes apart are one, as when a deploy
// replaces its containers one by one or an editor saves again and again
export function changesOf(starts) {
  const out = []
  for (const { at, version } of starts) {
    const last = out.at(-1)
    if (last && at - last.to < 12e4) Object.assign(last, { to: at, version, n: last.n + 1 }); else out.push({ from: at, to: at, version, n: 1 })
  }
  return out
}
// The two time windows around a change: up to an hour on each side, and no further than the changes next to it. After it, the
// first 30 seconds are left out: an app that starts is busier than it will be.
export const SETTLE = 30e3
export function aroundChange({ from, to }, changes, now) {
  const prev = changes.filter((c) => c.to < from).at(-1), next = changes.find((c) => c.from > to), last = next ? next.from - GAP : now
  return { aFrom: Math.max(from - 36e5, prev ? prev.to + SETTLE : 0), aTo: from - GAP, bFrom: Math.min(to + SETTLE, last - GAP), bTo: Math.min(to + 36e5, last) }
}
// compare.mjs calls the two sides A and B, as its options do, and writes times in UTC; the page says Before and After, in the reader's time
export const inWords = (text) => text.replace(/\bA\b/g, "Before").replace(/\bB\b/g, "After").replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, (t) => timeOf(Date.parse(t), DAY))
// The compare.mjs command for a Compare view: each side { version } or { from, to } (epoch ms, as the CLI takes them);
// since: how far back version sides look; namespace: the app's Kubernetes namespace, or none. The CLI's --container is
// a regular expression for the whole name
export function compareCommand({ container, namespace, a, b, since, match, top, gate }) {
  container = container.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const sq = (x) => `'${String(x).replaceAll("'", "'\\''")}'`, side = (s) => sq(s.from != null ? `${s.from}/${s.to}` : `version=${s.version}`)
  return `node tools/compare/compare.mjs --parca "$PARCA" --container ${sq(container)}${namespace ? ` --namespace ${sq(namespace)}` : ""} --a ${side(a)} --b ${side(b)}${a.from == null || b.from == null ? ` --since ${since}` : ""}${match ? ` --match ${sq(match)}` : ""} --top ${top} --fail-over ${gate}`
}

// An app's builds, oldest first: by their last data and, of two that still run (a canary), by which one started first
// An app by the name in a link. Up to v1.3.0 a Kubernetes app had its container's name alone: app is orders/app now, when no other in the
// link's namespace has it
export function fullName(apps, name, namespace) {
  const all = [...new Set(apps.filter((a) => !namespace || a.namespace === namespace).map((a) => a.container))], longer = all.filter((c) => c.endsWith(`/${name}`))
  return !all.includes(name) && longer.length === 1 ? longer[0] : name
}

export function buildsOf(apps, container, namespace) {
  const by = new Map()
  for (const a of apps) if (a.container === container && a.version && (!namespace || a.namespace === namespace)) {
    const x = by.get(a.version) ?? { last: 0, first: Infinity }
    by.set(a.version, { last: Math.max(x.last, a.last), first: Math.min(x.first, a.spark.cpuNs.findIndex((v) => v > 0)) })
  }
  const now = Math.max(...[...by.values()].map((x) => x.last)), end = (x) => now - x.last < 6e4 ? now : x.last
  return [...by].sort(([, x], [, y]) => end(x) - end(y) || x.first - y.first).map(([v]) => v)
}
// Compare's rows, one per function and kind, with what the gate (compare.mjs) said of it: slower, by what; else the
// change in percent for the same work, or a note why there is none. What got slower comes first.
// sigOf(title, i): [label, color] for a wait kind of out.waits, or nothing to use its title; cpuSig: [label, color]
const LESS = { time: "faster", calls: "fewer calls", cpu: "less CPU", lock: "less waiting" }
export const lessOf = ({ how, ratio }) => how === "failed" ? "fails less often" : `${ratio == null || ratio === Infinity ? "many times" : `${fmt(ratio, ratio < 9.95 ? 1 : 0)}×`} ${LESS[how]}`
const NOTES = { "only in A": "not seen after", "only in B": "not seen before" }
const MORE = { time: "the time", calls: "the calls", cpu: "the CPU", lock: "the waiting", new: "the waiting" }
export function compareRows(out, sigOf, cpuSig) {
  const t = (ns) => ns == null ? "—" : amount(ns, "nanoseconds"), rows = []
  // how often a side made the calls, while it ran
  const rate = (w, calls) => { const s = out.sides?.[w], n = s && calls / (Date.parse(s.to) - Date.parse(s.from)) * 1e3; return !n || !isFinite(n) ? "" : n >= 1 ? `${fmt(n, n < 9.95 ? 1 : 0)}/s` : n * 60 >= 1 ? `${fmt(n * 60, 0)}/min` : `${int(calls)} in all` }
  const add = (r, sig, what, show) => {
    if (r.how === "calls" || r.how === "failed") [what, show] = ["calls", (x) => int(x.calls)]
    rows.push({ fn: r.fn, route: r.route, sig, what, before: show(r.a), after: show(r.b), rateA: rate("a", r.a.calls), rateB: rate("b", r.b.calls), note: NOTES[r.why] ?? inWords(r.why ?? ""), faster: r.faster ? lessOf(r.faster) : "", change: r.gate || r.why || r.ratio == null ? null : 100 * (r.ratio - 1),
      slower: !r.gate ? "" : r.how === "failed" ? "fails more often" : r.ratio == null ? "new" : `${fmt(r.ratio, r.ratio < 9.95 ? 1 : 0)}× ${MORE[r.how]}` })
  }
  Object.entries(out.waits).forEach(([title, list], i) => { for (const r of list) add(r, sigOf(title, i) || [title, "var(--wait)"], r.route ? "per request" : "per call", (x) => t(x.nsPerCall)) })
  for (const r of out.cpu) if (r.a.calls && r.b.calls) add(r, cpuSig, "CPU per call", (x) => t(x.nsPerCall)); else add(r, cpuSig, "share of CPU", (x) => pct(x.share))
  const rank = (r) => r.slower ? Infinity : r.faster ? 1e9 : r.change ?? -Infinity
  return rows.sort((x, y) => (rank(y) > rank(x)) - (rank(y) < rank(x)))
}

// A value in the profile's unit, readable: nanoseconds as ms or s, bytes as KiB/MiB/GiB, counts as numbers.
export function amount(v, unit) {
  if (v == null || !isFinite(v)) return "—"
  if (v === 0) return "0"
  if (unit === "nanoseconds") return v >= 9.995e8 ? `${fmt(v / 1e9, v < 9.995e9 ? 2 : 1)} s` : v >= 1e5 ? `${fmt(v / 1e6, v < 9.995e6 ? 2 : 1)} ms` : `${fmt(v / 1e3)} µs`
  if (unit === "bytes") return v >= 2 ** 30 ? `${fmt(v / 2 ** 30)} GiB` : v >= 2 ** 20 ? `${fmt(v / 2 ** 20)} MiB` : `${fmt(v / 1024)} KiB`
  return int(v)
}
// One call's share of a value: ms per call for time, bytes per call for bytes.
export const perCall = (v, calls, unit) => calls ? amount(v / calls, unit) : "—"

// The Parca agent's line numbers for Go are the start line of the function before, not where the time went: CPU
// samples (sampleType "samples") of .go files get no lines.
export const cpuGo = (data, file) => data.sampleType === "samples" && /\.go$/.test(file ?? "")

// ---------- flame graph ----------
// tree: {n, v, s, f, l, c} from the server.
// Root at the top; click a box to zoom into it, click a row above to zoom out; type in the search box to light up
// matching functions. opts.onPick(node) is called on a click (for the function panel).
const ROW = 20
const hue = (name) => { // the same color for a package or module, wherever it appears
  const pkg = name.replace(/\(.*$/, "").split(/::|\.|\/|#/).slice(0, -1).join(".") || name
  let h = 0
  for (const ch of pkg) h = (h * 31 + ch.charCodeAt(0)) >>> 0
  return 20 + (h % 50) // warm hues, like most flame graphs
}
export function flameGraph(el, data, opts = {}) {
  const { unit } = data
  const root = data.tree
  ;(function link(n, parent, depth) { n.parent = parent; n.depth = depth; for (const c of n.c) link(c, n, depth + 1) })(root, null, 0)
  let focus = root, query = opts.search ?? ""
  el.innerHTML = `<div class="fg-bar"><input type="search" placeholder="Search functions (text or /regex/)" value="${H(query)}" aria-label="Search functions">
    <span class="fg-match muted small"></span><button type="button" class="fg-reset secondary" hidden>Reset zoom</button>
    <span class="muted small">Width: share of the total. Click a box to zoom in.</span></div>
    <div class="fg" role="group" aria-label="Flame graph. Tab to a box, Enter to zoom into it, Escape to zoom out"></div><div class="fg-tip" hidden></div>`
  const box = el.querySelector(".fg"), tip = el.querySelector(".fg-tip"), input = el.querySelector("input"), reset = el.querySelector(".fg-reset")
  const matcher = () => {
    if (!query) return null
    const m = /^\/(.+)\/$/.exec(query)
    try { return m ? new RegExp(m[1]) : { test: (s) => s.toLowerCase().includes(query.toLowerCase()) } } catch { return null }
  }
  function draw() {
    const W = box.clientWidth || 1000, match = matcher(), nodes = []
    const ancestors = []
    for (let a = focus.parent; a; a = a.parent) ancestors.unshift(a)
    ancestors.forEach((a, i) => nodes.push({ n: a, x: 0, w: W, y: i, dim: true }))
    const top = ancestors.length
    ;(function place(n, x, w, y) {
      nodes.push({ n, x, w, y })
      let cx = x
      for (const c of n.c) { const cw = (c.v / n.v) * w; if (cw >= 0.5) place(c, cx, cw, y + 1); cx += cw }
    })(focus, 0, W, top)
    let matched = 0
    const seen = new Set()
    const frag = document.createDocumentFragment()
    for (const { n, x, w, y, dim } of nodes) {
      const d = document.createElement("div")
      d.className = "fg-n" + (dim ? " fg-dim" : "") + (n.other ? " fg-other" : "")
      d.style.cssText = `left:${x}px;top:${y * ROW}px;width:${Math.max(w - 1, 1)}px`
      const bg = n === root ? "hsl(40 10% 80%)" : `hsl(${hue(n.n)} 75% ${70 + (n.depth % 3) * 4}%)`
      if (match) {
        if (match.test(n.n)) { d.classList.add("fg-hit"); let a = n.parent, inside = false; while (a) { if (seen.has(a)) inside = true; a = a.parent } if (!inside && !dim) matched += n.v; seen.add(n) }
        else d.classList.add("fg-faint")
      }
      d.style.background = bg
      if (w > 28) { d.textContent = n.n; d.tabIndex = 0; d.setAttribute("role", "button"); d.setAttribute("aria-label", `${n.n}: ${amount(n.v, unit)}, ${pct(n.v / root.v)} of the total`) }
      d.node = n
      frag.append(d)
    }
    box.replaceChildren(frag)
    box.style.height = `${(Math.max(...nodes.map((x) => x.y)) + 1) * ROW}px`
    el.querySelector(".fg-match").textContent = match ? `matches: ${pct(matched / focus.v)} of ${focus === root ? "the total" : "this view"}` : ""
    reset.hidden = focus === root
  }
  const pick = (n) => { if (!n || n.other) return; focus = n.c.length || n.parent ? n : focus; draw(); opts.onPick?.(n) }
  box.addEventListener("click", (e) => pick(e.target.node))
  box.addEventListener("keydown", (e) => {
    const n = e.target.node
    if ((e.key === "Enter" || e.key === " ") && n) { e.preventDefault(); pick(n); [...box.children].find((d) => d.node === n)?.focus() }
    else if (e.key === "Escape" && focus !== root) { focus = root; draw(); box.firstChild?.focus() }
  })
  box.addEventListener("mousemove", (e) => {
    const n = e.target.node
    if (!n) { tip.hidden = true; return }
    const share = n.v / root.v, ofParent = n.parent ? n.v / n.parent.v : 1
    tip.innerHTML = `<b class="mono">${H(n.n)}</b><br>` +
      `${amount(n.v, unit)}, ${pct(share)} of the total, ${pct(ofParent)} of its caller` +
      (n.s ? `<br>itself (not in what it called): ${amount(n.s, unit)}` : "") +
      (n.f ? `<br><span class="mono">${H(n.f)}</span>${n.l && !cpuGo(data, n.f) ? ` line${n.l.length > 1 ? "s" : ""} ${n.l.map(([l, v]) => `${l} (${pct(v / n.v)})`).join(", ")}` : ""}` : "")
    const r = el.getBoundingClientRect()
    tip.hidden = false
    tip.style.left = `${Math.min(e.clientX - r.left + 12, r.width - 380)}px`
    tip.style.top = `${e.clientY - r.top + 16}px`
  })
  box.addEventListener("mouseleave", () => { tip.hidden = true })
  input.addEventListener("input", () => { query = input.value; draw(); opts.onSearch?.(query) })
  reset.addEventListener("click", () => { focus = root; draw() })
  draw()
  const ro = new ResizeObserver(() => box.isConnected ? draw() : ro.disconnect()) // Bottom-up replaces the graph
  ro.observe(box)
  return { search(q) { query = input.value = q; draw() } }
}

// ---------- time chart ----------
// series: [{name, points: [[t, v]]}]; format(v) for the axis and the hover; onRange(from, to) when the reader
// drags across the chart. At most 8 lines are drawn; the legend says how many more there are.
// the validated categorical order (dataviz reference palette): blue, orange, aqua, yellow, magenta, green, violet, red
const COLORS = ["#257de0", "#f47230", "#00b894", "#f2a600", "#ee7fac", "#008a17", "#6a4ce2", "#ec4647"]
export function timeChart(el, { series, format = (v) => fmt(v), from, to, onRange, title = "" }) {
  const shown = series.slice(0, 8).map((s, i) => ({ ...s, color: s.color ?? COLORS[i] }))
  const W = Math.max(el.clientWidth, 320), Hh = 170, R = 12, T = 10, B = 24
  const pts = shown.flatMap((s) => s.points).filter((p) => p[1] != null && isFinite(p[1]))
  if (!pts.length) { el.innerHTML = `<p class="muted small">${H(title)}: no data in this time range.</p>`; return }
  const t0 = from ?? Math.min(...pts.map((p) => p[0])), t1 = to ?? Math.max(...pts.map((p) => p[0]))
  const vmax = Math.max(...pts.map((p) => p[1])) || 1
  const L = Math.max(48, 12 + 7 * Math.max(...[0, 0.5, 1].map((f) => format(f * vmax).length))) // room for the longest axis label
  const x = (t) => L + ((t - t0) / Math.max(t1 - t0, 1)) * (W - L - R), y = (v) => T + (1 - v / vmax) * (Hh - T - B)
  const ticks = [0, 0.5, 1].map((f) => f * vmax), parts = Math.max(1, Math.min(4, Math.floor((W - L - R) / (12 + 10 * timeOf(t0, t1 - t0).length)))) // as many times as fit: a letter takes 6 px, the last time stands left of its point
  const times = Array.from({ length: parts + 1 }, (_, i) => t0 + (i / parts) * (t1 - t0))
  const path = (s) => {
    let d = "", pen = false
    for (const [t, v] of s.points) { if (v == null || !isFinite(v)) { pen = false; continue } d += `${pen ? "L" : "M"}${x(t).toFixed(1)},${y(v).toFixed(1)}`; pen = true }
    return d
  }
  // a point with no neighbour draws no line: mark it with a dot
  const dots = (s, i) => s.points.map(([t, v], k) => v == null || !isFinite(v) || s.points[k - 1]?.[1] != null || s.points[k + 1]?.[1] != null ? ""
    : `<circle cx="${x(t).toFixed(1)}" cy="${y(v).toFixed(1)}" r="2.5" style="fill:${s.color}"/>`).join("")
  el.innerHTML = `<div class="chart-title small muted">${H(title)}${onRange ? " · drag across the chart to pick a time range" : ""}</div>
    <svg width="${W}" height="${Hh}" class="chart" role="img" aria-label="${H(title)}">
    ${ticks.map((v) => `<line x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}" class="grid"/><text x="${L - 6}" y="${y(v) + 4}" text-anchor="end" class="axis">${H(format(v))}</text>`).join("")}
    ${times.map((t, i) => `<text x="${x(t)}" y="${Hh - 6}" text-anchor="${i < parts ? "middle" : "end"}" class="axis">${timeOf(t, t1 - t0)}</text>`).join("")}
    ${shown.map((s, i) => `<path d="${path(s)}" fill="none" style="stroke:${s.color}" stroke-width="1.6"/>${dots(s, i)}`).join("")}
    <line class="cursor" y1="${T}" y2="${Hh - B}" visibility="hidden"/><rect class="sel" y="${T}" height="${Hh - T - B}" visibility="hidden"/>
    <rect class="hit" x="${L}" y="${T}" width="${W - L - R}" height="${Hh - T - B}" fill="transparent"/></svg>
    ${shown.length > 1 || series.length > 8 ? `<div class="legend small">${shown.map((s) => `<span><i style="background:${s.color}"></i>${H(s.name)}</span>`).join("")}${series.length > 8 ? `<span class="muted">${series.length - 8} more not drawn</span>` : ""}</div>` : ""}
    <div class="chart-tip small" hidden></div><details class="ctable"><summary class="small muted">Show as table</summary><div class="card"></div></details>`
  const table = el.querySelector(".ctable") // filled when opened: a chart can have 150 points
  table.addEventListener("toggle", () => { if (table.open) table.querySelector(".card").innerHTML = chartTable(shown, format, t1 - t0) })
  const svg = el.querySelector("svg"), cursor = svg.querySelector(".cursor"), sel = svg.querySelector(".sel"), hit = svg.querySelector(".hit"), tip = el.querySelector(".chart-tip")
  const tOf = (e) => t0 + ((e.clientX - svg.getBoundingClientRect().left - L) / (W - L - R)) * (t1 - t0)
  let start = null
  hit.addEventListener("mousemove", (e) => {
    const t = tOf(e)
    cursor.setAttribute("x1", x(t)); cursor.setAttribute("x2", x(t)); cursor.setAttribute("visibility", "visible")
    const near = shown.map((s, i) => { const p = s.points.reduce((b, q) => Math.abs(q[0] - t) < Math.abs(b[0] - t) ? q : b, s.points[0] ?? [0, null]); return [i, s.name, p] })
    tip.hidden = false
    tip.innerHTML = `${timeOf(near[0]?.[2][0] ?? t, t1 - t0)} ${H(zone())}<br>` + near.map(([i, n, p]) => `<i style="background:${shown[i].color}"></i>${shown.length > 1 ? H(n) + ": " : ""}${H(format(p[1]))}`).join("<br>")
    tip.style.left = `${Math.min(x(t) + 10, W - 220)}px`
    if (start != null) { sel.setAttribute("x", Math.min(x(start), x(t))); sel.setAttribute("width", Math.abs(x(t) - x(start))); sel.setAttribute("visibility", "visible") }
  })
  hit.addEventListener("mouseleave", () => { cursor.setAttribute("visibility", "hidden"); tip.hidden = true; start = null; sel.setAttribute("visibility", "hidden") })
  if (onRange) {
    hit.addEventListener("mousedown", (e) => { start = tOf(e); e.preventDefault() })
    hit.addEventListener("mouseup", (e) => {
      if (start == null) return
      const end = tOf(e), a = Math.min(start, end), b = Math.max(start, end)
      start = null; sel.setAttribute("visibility", "hidden")
      if (b - a > (t1 - t0) / 100) onRange(Math.round(Math.max(a, t0)), Math.round(Math.min(b, t1)))
    })
  }
}

// A chart's values as a table (the chart's "Show as table"): a row per time, a column per line; span: the range's length
export function chartTable(series, format, span = 0) {
  const times = [...new Set(series.flatMap((s) => s.points.map((p) => p[0])))].sort((x, y) => x - y), at = series.map((s) => new Map(s.points))
  const cell = (v) => v == null || !isFinite(v) ? "—" : H(format(v))
  return `<table><thead><tr><th scope="col">Time (${H(zone())})</th>${series.map((s) => `<th scope="col" class="n">${H(s.name)}</th>`).join("")}</tr></thead><tbody>${times.map((t) => `<tr><td>${timeOf(t, span, true)}</td>${at.map((m) => `<td class="n">${cell(m.get(t))}</td>`).join("")}</tr>`).join("")}</tbody></table>`
}

// Series of a chart endpoint answer as lines: per second for delta types (time: ms per second), else as is;
// with calls, the time (or bytes) per call.
export function chartLines(out, { perCallLine = false, name = (l) => Object.values(l).join(" ") || "all" } = {}) {
  const step = out.step, unit = out.unit
  if (perCallLine) return out.series.map((s) => ({ name: name(s.labels), points: s.points.map(([t, v, c]) => [t, c ? v / c : null]) }))
  return out.series.map((s) => ({ name: name(s.labels), points: s.points.map(([t, v]) => [t, out.delta ? v / step : v]) }))
}
export const rateFormat = (unit, delta) => (v) => unit === "nanoseconds" ? (delta ? `${fmt(v / 1e6)} ms/s` : amount(v, unit)) : unit === "bytes" ? amount(v, unit) + (delta ? "/s" : "") : delta ? `${fmt(v)}/s` : fmt(v)

// A sparkline: values in equal slices of the range, as an area under a line, in a CSS color (var(--cpu)).
// title is the hover text. All zero: a flat line at the bottom.
export function spark(values, color, { w = 120, h = 28, title = "" } = {}) {
  const max = Math.max(...values, 0) || 1, n = values.length, x = (i) => (n > 1 ? (i / (n - 1)) * w : w / 2), y = (v) => h - 1.5 - (v / max) * (h - 3)
  const line = values.map((v, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join("")
  return `<svg class="spark" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" preserveAspectRatio="none" role="img" aria-label="${H(title)}"><title>${H(title)}</title>` +
    `<path d="${line}L${w},${h}L0,${h}Z" fill="${color}" opacity=".14"/><path d="${line}" fill="none" stroke="${color}" stroke-width="1.6" vector-effect="non-scaling-stroke" stroke-linejoin="round"/></svg>`
}

// A table cell's value for sorting, read from its text as shown ("8.56 s", "0.27 ms", "32,241", "+4.5%", "1.2 GiB",
// "7 s ago"): a number in base units, or the text in lower case when it does not start with a number.
const SCALE = { ns: 1, "µs": 1e3, ms: 1e6, s: 1e9, min: 6e10, h: 3.6e12, d: 8.64e13, B: 1, KiB: 1024, MiB: 2 ** 20, GiB: 2 ** 30 }
export function sortValue(text) {
  const m = /^\s*([-+−]?[\d,]*\.?\d+)\s*(ns|µs|ms|s|min|h|d|B|KiB|MiB|GiB)?(?![A-Za-zµ])/.exec(text)
  return m ? Number(m[1].replace(/,/g, "").replace("−", "-")) * (SCALE[m[2]] ?? 1) : text.trim().toLowerCase()
}
// numbers before text in either direction (text is mostly "—": nothing there)
export const bySortValue = (dir) => (a, b) => typeof a === typeof b ? dir * (typeof a === "number" ? a - b : a.localeCompare(b)) : typeof a === "number" ? -1 : 1

// the time waited per kind that a function's share is of: in the app's own code, each wait once, in its deepest own function
// (idle threads and other waits outside your code are left out); when no function of the app's own is known, all that was measured
export const waitTotals = (out) => Object.fromEntries(Object.keys(out.waits).map((t) => [t, out.match ? Object.values(out.self?.[t] ?? {}).reduce((x, y) => x + y, 0) : out.unnamed?.[t]?.a.total ?? 0]))

// runs estimated from the steps: the call count most of its direct steps share (each within 5%); a function that
// calls Postgres once and a service once per run has 2 round trips per run, and both steps count its runs
export function estimateRuns(parts) {
  // a connect and a DNS lookup come once per connection, not once per run: they count only for a function that does nothing else
  const kinds = parts.filter((p) => p.sig.k !== "cpu"), often = kinds.filter((p) => p.sig.k !== "connect" && p.sig.k !== "dns")
  const counts = (often.length ? often : kinds).flatMap((p) => p.steps.filter((s) => s.fn !== "(itself)" && s.calls > 0).map((s) => s.calls))
  let best = null, votes = 0
  for (const c of counts) { const n = counts.filter((x) => Math.abs(x - c) <= 0.05 * c).length; if (n > votes || (n === votes && c > best)) { best = c; votes = n } }
  // one step, or steps that agree; steps that each run a different number of times (a loop running whatever it is
  // given) say nothing about its runs
  return counts.length === 1 || votes >= 2 ? best : null
}
