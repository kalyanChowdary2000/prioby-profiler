// Rebuilds ../tools-by-language.html from every results/judge-*.json (newest result per target wins).
// All reader-facing text follows ASD-STE100 (Simplified Technical English): short sentences, active voice,
// approved words, one topic per sentence. The numbers stay behind a "numbers" toggle. usage: node build-table.mjs
import { readdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const here = dirname(fileURLToPath(import.meta.url))
const RES = join(here, "results")

const latest = {}
for (const f of readdirSync(RES).filter((f) => /^judge-.*\.json$/.test(f)).sort()) {
  for (const r of JSON.parse(readFileSync(join(RES, f), "utf8")).results) latest[r.name] = { ...r, file: f }
}
// Raw eBPF runs are kept apart (raw-*.json): the probes add load, so those runs must not replace the 3-tool results.
const latestRaw = {}
for (const f of readdirSync(RES).filter((f) => /^raw-.*\.json$/.test(f)).sort()) {
  for (const r of JSON.parse(readFileSync(join(RES, f), "utf8")).results) latestRaw[r.name] = { ...r, file: f }
}

// OBI runs (obi-*.json): trace spans only, so only the database and network problems.
const latestObi = {}
for (const f of readdirSync(RES).filter((f) => /^obi-.*\.json$/.test(f)).sort()) {
  for (const r of JSON.parse(readFileSync(join(RES, f), "utf8")).results) latestObi[r.name] = r
}

// Companion collector runs (fw-*.json, from fw-judge.mjs): newest run per app, like OBI.
const latestFwBy = {}
for (const f of readdirSync(RES).filter((f) => /^fw-.*\.json$/.test(f)).sort()) {
  // SDK targets (*-sdk) have their own table (sdkRows); the collector rows stay SDK-off.
  for (const r of JSON.parse(readFileSync(join(RES, f), "utf8")).results) if (!/-sdk$/.test(r.name)) latestFwBy[r.name] = r
}
const latestFw = Object.values(latestFwBy)

const PROBLEMS = [
  ["cpu", "🧠", "High processor use", "scoreOrders", "does a large calculation for each call."],
  ["memory", "📦", "High memory use", "renderCatalogRows", "makes large lists. It keeps the last 60 lists."],
  ["disk", "💾", "Slow disk write", "saveReceiptSync", "writes each receipt to the disk. It waits until the disk completes the write."],
  ["db", "⏳", "Slow database", "listProducts", "sends a slow query to the database. It waits approximately 30 ms."],
  ["net", "🌐", "Slow network call", "getShippingQuote", "calls a different service. It waits approximately 60 ms."],
]
const RAWT = "Raw eBPF", TOOLS = ["Pyroscope", "Parca", "Coroot", RAWT], PY = ["Pyroscope"], OUT = ["Parca", "Coroot"], RW = [RAWT]
const ALL = ["Pyroscope", "Parca", "Coroot"], ALLR = [...ALL, RAWT], OUTR = [...OUT, RAWT]
const slug = (t) => (t === RAWT ? "raw" : t.toLowerCase()) // CSS variable and result key of each tool
// modes: the same app run with a different setting, and which tools that run counts for (best run wins per tool).
// The 4th element is the label that Parca and Coroot boxes use. styles: the same problem written two ways.
const WITH = "with Pyroscope in the app", WITHOUT = "without Pyroscope"
const ROWS = [
  { lang: "Java", sub: "Java 21", modes: [["java", "in normal mode", ALL, WITH], ["java-wall", "in wait-time mode", PY], ["java-plain", WITHOUT, OUTR], ["java-fp", "without Pyroscope, with the function-name settings", RW]], styles: {},
    how: "The Pyroscope Java agent starts with the app. We used it in normal mode and in wait-time mode. We also used a copy of the app without Pyroscope. When Pyroscope is in the app, Coroot does not start its own Java profiler." },
  { lang: ".NET", sub: "C# · .NET 10", modes: [["dotnet", WITH, ALL], ["dotnet-plain", WITHOUT, OUTR], ["dotnet-perfmap", "without Pyroscope, with the function-name setting", OUTR]], styles: { db: [["db", "async code"], ["db-sync", "blocking code"]], net: [["net", "async code"], ["net-sync", "blocking code"]] },
    how: "The Pyroscope .NET profiler starts with the app. The database and network functions have two versions: async code and blocking code. We also used a copy without Pyroscope. A third copy has the .NET setting that gives function names to outside tools (DOTNET_PerfMapEnabled=1)." },
  { lang: "Go", sub: "", modes: [["go", "", ALL, WITH], ["go-plain", WITHOUT, OUTR]], styles: {},
    how: "The Pyroscope Go library runs in the app. Parca also reads the memory report of Go. We also used a copy without Pyroscope. In Go, the memory data of Pyroscope interferes with the memory data of Coroot." },
  { lang: "Python", sub: "Python 3.12", modes: [["python", "in normal mode", ALL, WITH], ["python-wall", "in wait-time mode", PY], ["python-plain", WITHOUT, OUTR], ["python-perf", "without Pyroscope, with the function-name setting", RW]], styles: { db: [["db", "normal code"], ["db-async", "asyncio code"]], net: [["net", "normal code"], ["net-async", "asyncio code"]] },
    how: "The Pyroscope Python library runs in the app, in normal mode and in wait-time mode. The database and network functions have two versions: normal code and asyncio code. We also used a copy without Pyroscope." },
  { lang: "Node.js", sub: "TypeScript", modes: [["node", "with the startup flag", ALLR], ["node-noflags", "without the startup flag", ALLR]], styles: {},
    how: "The Pyroscope Node library runs in the app. We used the app with and without a Node startup flag. This flag helps outside tools read function names." },
  { lang: "Rust", sub: "", modes: [["rust", "", ALLR]], styles: { db: [["db", "blocking code"], ["db-async", "async code"]], net: [["net", "blocking code"], ["net-async", "async code"]] },
    how: "The Pyroscope Rust library runs in the app, with memory data on. Parca also reads the memory report of the app. The database and network functions have two versions: blocking code and async code. A normal thread starts the async version and waits for it. We did not test a fully async server." },
  { lang: "Ruby", sub: "Ruby 3.3", modes: [["ruby", WITH, ALL], ["ruby-plain", WITHOUT, OUTR]], styles: {},
    how: "The Pyroscope Ruby library runs in the app. It records only processor time. We also used a copy without Pyroscope." },
  { lang: "Bun", sub: "TypeScript on Bun", modes: [["bun", "", ALLR]], styles: {},
    how: "The Pyroscope Node library stops Bun approximately 10 seconds after the start. Because of this, the app runs without Pyroscope. Pyroscope has no data." },
]
// What the table said before testing (y / p / n per problem, in PROBLEMS order).
const CLAIMS = {
  Java: { Pyroscope: "yyyyy", Parca: "ynyyy", Coroot: "yyppp" },
  ".NET": { Pyroscope: "yyypp", Parca: "ynppp", Coroot: "pnnpp" },
  Go: { Pyroscope: "yypnn", Parca: "yypnn", Coroot: "yyypp" },
  Python: { Pyroscope: "yyppp", Parca: "ynppp", Coroot: "nnnpp" },
  "Node.js": { Pyroscope: "ypynn", Parca: "ynpnn", Coroot: "nnnpp" },
  Rust: { Pyroscope: "ypnnn", Parca: "ypypp", Coroot: "ynypp" },
  Ruby: { Pyroscope: "ynnnn", Parca: "ynppp", Coroot: "nnnpp" },
  Bun: { Pyroscope: "nnnnn", Parca: "nnnnn", Coroot: "nnnpp" },
}
// Explanations written after a check of the raw data for a box. Key: "lang|tool|problem".
// A note can also set the result: "shows the caller" = Partially found (it is one step from the correct place).
const CALLER = (caller, who) => ({ verdict: "p", why: `Shows <code>${caller}</code>, which calls the function. ${who} put the two functions together, so the function name is not visible.` })
const BG = "Node waits for this in the background (async). During the wait, no code runs in the function. The tool has nothing to record."
const GO = "Go stops the waiting goroutine itself. The operating system sees only a thread that does nothing."
const BUN = "The Bun JavaScript engine gives no function names to outside tools. They see only the program name <code>bun</code> or memory addresses."
const RAWMEM = "Page faults show only new memory that the app gets from the system. The language reuses its memory, so the script sees only a part of the memory use."
const RUSTRAW = "The Rust compiler put the function inside its caller. Only the debug data has the function name. bpftrace does not read this data, so it shows a memory address. (Parca reads it.)"
const RUBYRAW = "bpftrace sees only the Ruby engine. It cannot read Ruby function names."
const NOTES = {
  "Node.js|Coroot|cpu": CALLER("timed", "Node"),
  "Rust|Coroot|cpu": CALLER("handle", "The Rust compiler"),
  "Rust|Coroot|disk": CALLER("handle", "The Rust compiler"),
  // Corrected 2026-12-16 (plan.md §1.2 footnote 2): the found share comes from off-CPU data of the blocked caller thread, not from Pyroscope.
  "Java|Parca|net": "Found <code>getShippingQuote</code> in the wait (off-CPU) data of the waiting thread: 83–86% with Pyroscope in the app, and 87% without it in the later runs of the collector test. One early run without Pyroscope found 0%.",
  "Python|Coroot|cpu": "Coroot finds the Python app, but records no processor data for it. This occurs with and without Pyroscope.",
  "Node.js|Pyroscope|db": BG, "Node.js|Pyroscope|net": BG, "Node.js|Parca|db": BG, "Node.js|Parca|net": BG,
  "Go|Parca|db": GO, "Go|Parca|net": GO,
  "Go|Pyroscope|db": "Go stops the waiting goroutine itself. The Go \"block\" data of Pyroscope shows the network wait, but not the database wait.",
  "Go|Pyroscope|disk": "The Pyroscope library for Go has no wait data for disk writes.",
  "Python|Coroot|disk": "Shows the disk wait only in the Python engine. It does not show Python function names.",
  "Ruby|Coroot|cpu": "Shows only the Ruby engine (<code>vm_exec_core</code>). It does not show Ruby function names.",
  "Ruby|Coroot|disk": "Shows the disk wait only in the Ruby engine. It does not show Ruby function names.",
  "Bun|Parca|cpu": BUN, "Bun|Parca|disk": BUN, "Bun|Parca|db": BUN, "Bun|Parca|net": BUN, "Bun|Coroot|cpu": BUN, "Bun|Coroot|disk": BUN,
  "Go|Parca|memory": "Found <code>renderCatalogRows</code> in the memory report of Go. The app must publish this report (one line of code). Parca must collect it.",
  "Rust|Parca|memory": "Found <code>render_catalog_rows</code> in a memory report of the app. In Rust, this report needs a special memory allocator and more code.",
  "Bun|Pyroscope|*": "Pyroscope cannot run on Bun. It stops the app after approximately 10 seconds.",
  "Node.js|Raw eBPF|cpu": CALLER("timed", "Node"),
  "Node.js|Raw eBPF|memory": "Most page faults come from the Node memory manager (garbage collector), not from the function.",
  "Node.js|Raw eBPF|db": "Shows each database query of the app with its time. Node sends the query later, from library code (async). Thus the function is not in the stack.",
  "Node.js|Raw eBPF|net": "Shows each call of the app with its time. Node sends the call later, from library code (async). Thus the function is not in the stack.",
  "Go|Raw eBPF|net": "Shows each call to the shipping service with its time. Go sends the HTTP request from a different goroutine. Thus the function is not in the stack.",
  "Java|Raw eBPF|memory": RAWMEM, "Python|Raw eBPF|memory": RAWMEM,
  "Rust|Raw eBPF|cpu": RUSTRAW, "Rust|Raw eBPF|memory": RUSTRAW, "Rust|Raw eBPF|disk": RUSTRAW,
  "Ruby|Raw eBPF|cpu": RUBYRAW, "Ruby|Raw eBPF|memory": RUBYRAW, "Ruby|Raw eBPF|disk": RUBYRAW,
  "Bun|Raw eBPF|cpu": BUN, "Bun|Raw eBPF|memory": BUN, "Bun|Raw eBPF|disk": BUN,
  "Ruby|Parca|*": "Parca cannot read Ruby code in the official Ruby Docker image. Its log shows <code>ruby_version</code> symbol not found. It sees only the Ruby engine.",
}
const RANK = { y: 2, p: 1, n: 0 }
const WORD = { y: "Found", p: "Partially found", n: "Not found" }
const ICON = { y: "✓", p: "~", n: "✕" }
const FRIENDLY = [[/parca_agent:samples:count:cpu[^)]*/, "processor samples"], [/parca_agent:wallclock[^)]*/, "wait samples"], [/wall:cpu:[\w:]+/, "processor time"],
  [/wall:wall:[\w:]+/, "wait time"], [/process_cpu:cpu:[\w:]+/, "processor time"], [/ebpf:cpu:[\w:]+/, "processor time"], [/ebpf:io_time:[\w:]+/, "disk time"],
  [/ebpf:io_(read|write):[\w:]+/, "disk bytes"], [/memory:inuse_space:[\w:]+(\{[^}]*\})?/, "memory in use"], [/memory:inuse_objects:[\w:]+(\{[^}]*\})?/, "objects in use"],
  [/memory:alloc_[\w:]+(\{[^}]*\})?/, "memory allocated"], [/(mutex|block|lock):[\w:]+/, "lock waits"], [/java:cpu:[\w:]+/, "processor time"],
  [/java:(heap_)?alloc[\w:]*/, "memory allocated"], [/go_runtime:heap_[\w:]+/, "Go memory"],
  [/of the true/g, "of the real"], [/of the app's CPU/, "of the processor time of the app"], [/per service only: /, "only for the app: "],
  [/calls traced, avg/, "calls recorded, average"], [/no cpu profile/, "no processor data"], [/no wait profile/, "no wait data"],
  [/no memory profile/, "no memory data"], [/; top: /, "; largest: "],
  [/\(raw: processor samples\)/, "(processor samples)"], [/memory:page faults \(raw\)/, "the page faults"], [/\(raw: fsync timing\)/, "(fsync time)"],
  [/\(raw: send-to-reply timing\)/, "(time from send to reply)"], [/\(raw: off-CPU wait\)/, "(wait time)"],
  [/calls to port 5432 timed/, "messages to the database timed"], [/calls to port 8080 timed/, "messages to the shipping service timed"], [/ms in all \(no function\)/, "ms in total (no function)"]]
const friendly = (s) => FRIENDLY.reduce((t, [re, to]) => t.replace(re, to), s)
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c])

function cell(row, tool, pi) {
  const [kind, , , fnDefault] = PROBLEMS[pi]
  const claim = CLAIMS[row.lang][tool]?.[pi], src = tool === RAWT ? latestRaw : latest, key = slug(tool)
  const styles = row.styles[kind] ?? [[kind, ""]]
  const modes = row.modes.filter((m) => m[2].includes(tool)).map(([t, label, , other]) => [t, tool === "Pyroscope" ? label : other ?? label])
  const lines = [], perStyle = []
  let fn = fnDefault
  for (const [k, styleLabel] of styles) {
    let best = null
    for (const [target, modeLabel] of modes) {
      const c = src[target]?.cells?.[k]
      if (!c?.[key]) continue
      fn = c.fn
      const t = c[key]
      lines.push({ style: styleLabel, mode: modeLabel, label: [styleLabel, modes.length > 1 ? modeLabel : ""].filter(Boolean).join(", "), ...t })
      if (!best || RANK[t.verdict] > RANK[best.verdict]) best = { verdict: t.verdict, mode: modeLabel, evidence: t.evidence, fn: c.fn }
    }
    if (best) perStyle.push({ style: styleLabel, ...best })
  }
  if (!perStyle.length) return { tested: false, claim }
  let verdict = perStyle.every((s) => s.verdict === perStyle[0].verdict) ? perStyle[0].verdict : "p"
  const note = NOTES[`${row.lang}|${tool}|${kind}`] ?? NOTES[`${row.lang}|${tool}|*`]
  let why = typeof note === "string" ? note : note?.why
  // A "caller" note only applies when the measurement itself did not already find the function.
  if (note?.verdict && (verdict !== "y" || note.force)) verdict = note.verdict
  else if (note?.verdict) why = undefined
  if (!why) {
    const winners = perStyle.filter((s) => s.verdict === "y")
    const modeNeeded = modes.length > 1 && verdict === "y" && lines.some((l) => l.verdict !== "y") ? lines.find((l) => l.verdict === "y")?.mode : ""
    if (verdict === "y" && perStyle.length > 1) why = `Found the function in the two versions: ${perStyle.map((s) => `<code>${esc(s.fn)}</code> (${esc(s.style)})`).join(" and ")}.`
    else if (verdict === "y") why = `Found <code>${esc(fn)}</code>${modeNeeded ? ` (only ${esc(modeNeeded)})` : ""}.`
    else if (perStyle.length > 1 && winners.length) why = `Found <code>${esc(winners[0].fn)}</code> in ${esc(winners.map((s) => s.style).join(", "))}. Did not find it in ${esc(perStyle.filter((s) => s.verdict !== "y").map((s) => s.style).join(", "))}.`
    else if (perStyle.some((s) => /per service only/.test(s.evidence))) why = `Shows the slow ${kind === "db" ? "database queries" : "network calls"} of the app. Does not show the function that sends them.`
    else if (verdict === "p") why = `Shows <code>${esc(fn)}</code>, but with a very small part of the total. A person can easily miss it.`
    else if (lines.every((l) => /^no /.test(l.evidence))) why = "This tool records no data that can show this problem here."
    else why = `Did not identify <code>${esc(fn)}</code>.`
  }
  return { tested: true, verdict, claim, lines, why }
}

const rawNote = (row) => { const m = row.modes.filter((x) => x[2].includes(RAWT) && latestRaw[x[0]]); return m.length ? `<b>Raw eBPF:</b> a separate run of 45 seconds with our script, on ${m.map(([t, l, , o]) => ((o ?? l) ? `the copy ${o ?? l}` : "the app")).join(" and on ")}.` : "" }
const allTargets = ROWS.flatMap((r) => r.modes.map(([t]) => t))
const pending = [...new Set(allTargets)].filter((t) => !latest[t] && !latestRaw[t])
let changed = 0, testedCells = 0
const found = Object.fromEntries(TOOLS.map((t) => [t, { y: 0, p: 0, n: 0, tested: 0 }]))
const body = ROWS.map((row) => {
  const calls = row.modes.map(([t]) => latest[t]).filter(Boolean).reduce((a, r) => a + Object.values(r.counts).reduce((x, y) => x + y, 0), 0)
  const secs = row.modes.map(([t]) => latest[t]).filter(Boolean).reduce((a, r) => a + Math.round((r.window[1] - r.window[0] - 13000) / 1000), 0)
  const trs = TOOLS.map((tool, ti) => {
    const cells = PROBLEMS.map((_, pi) => cell(row, tool, pi))
    const tds = cells.map((c) => {
      if (!c.tested) return `<td class="cell untested"><span class="v">Not tested</span>${c.claim ? `<span class="was">Before the test: ${WORD[c.claim]}</span>` : ""}</td>`
      testedCells++; found[tool][c.verdict]++; found[tool].tested++
      if (c.claim && c.verdict !== c.claim) changed++
      const badge = c.claim && c.verdict !== c.claim ? `<span class="chg">Before the test: ${WORD[c.claim]}</span>` : ""
      const detail = c.lines.map((l) => `<li>${l.label ? `<b>${esc(l.label)}:</b> ` : ""}${ICON[l.verdict]} ${esc(friendly(l.evidence))}</li>`).join("")
      return `<td class="cell ${c.verdict}"><span class="v"><span class="i">${ICON[c.verdict]}</span>${WORD[c.verdict]}</span><span class="why">${c.why}</span>${badge}<details><summary>numbers</summary><ul>${detail}</ul></details></td>`
    }).join("")
    return `<tr class="${ti === 0 ? "first" : ""}">${ti === 0 ? `<th class="lang" rowspan="${TOOLS.length}" scope="rowgroup">${row.lang}${row.sub ? `<small>${row.sub}</small>` : ""}</th>` : ""}<td class="tool" style="--tool: var(--${slug(tool)})"><span class="tooldot"></span>${tool}</td>${tds}</tr>`
  }).join("")
  const tested = row.modes.some(([t]) => latest[t])
  return trs + `<tr class="how"><td colspan="7"><b>How we tested ${row.lang}:</b> ${row.how} Parca and Coroot need no change to the app. They monitor it from outside. ${rawNote(row)} ${tested ? `<span class="calls">${calls.toLocaleString("en")} requests in ${secs} seconds.</span>` : "<b>Not tested.</b>"}</td></tr>`
}).join("")

// Examples for the judge table, from the newest results: "63%" and the result word.
function ex(target, kind, tool) {
  const c = latest[target]?.cells?.[kind]
  const t = c?.[tool]
  if (!t) return "no data"
  const pct = (t.evidence.match(/^(\d+)%/) ?? [])[1]
  const real = c.truth?.totalMs && !["cpu", "memory"].includes(kind) ? ` of ${Math.round(c.truth.totalMs).toLocaleString("en")} ms real wait` : ""
  const of = kind === "cpu" ? " of the processor time" : kind === "memory" ? " of the memory" : ""
  return `${pct ?? "?"}%${of}${real} → <b>${WORD[t.verdict]}</b>`
}

// A stack sample box: outer function first. Facts below are from this lab's settings, logs and data.
const sample = (lines, value) => `<div class="sample">${lines.map((l, i) => `<div style="padding-left:${i * 12}px">${i ? "↳ " : ""}${esc(l)}</div>`).join("")}<div class="val">${value}</div></div>`
// Architecture figure: inline SVG, blocks on a grid, labeled connectors. Columns: Pyroscope 70-330, Parca 420-680, Coroot 770-1030.
function box(x, y, w, h, cls, lines) {
  const cx = x + w / 2, top = y + h / 2 - ((lines.length - 1) * 17) / 2 + 5
  return `<g class="${cls}"><rect x="${x}" y="${y}" width="${w}" height="${h}" rx="10"/>${lines.map((t, i) => `<text x="${cx}" y="${top + i * 17}" text-anchor="middle" class="${i ? "s2" : "s1"}">${esc(t)}</text>`).join("")}</g>`
}
const lab = (x, y, t, anchor = "start") => `<text x="${x}" y="${y}" text-anchor="${anchor}" class="lab">${esc(t)}</text>`
const line = (d, tool = "", dash = false) => `<path d="${d}" class="con ${tool}${dash ? " dash" : ""}" marker-end="url(#ah${tool ? "-" + tool : ""})"/>`
const marker = (id, cls) => `<marker id="${id}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" class="${cls}"/></marker>`
const ARCH = `<svg viewBox="0 0 1100 690" role="img" aria-label="Architecture: test traffic goes to the app container. The Pyroscope library inside the app sends profiles to the Pyroscope server. The Parca and Coroot agents and our raw eBPF script read the Linux kernel. Parca and Coroot send data to their stores. The raw script writes one file. The judge script reads the three stores, the raw file and the app clock.">
<defs>${marker("ah", "mk")}${marker("ah-py", "mk py")}${marker("ah-pa", "mk pa")}${marker("ah-co", "mk co")}${marker("ah-rw", "mk rw")}</defs>
<g class="container"><rect x="40" y="110" width="1020" height="130" rx="14"/><text x="58" y="132" class="s3">App container · one copy for each language and configuration</text></g>
${box(420, 20, 220, 52, "b", ["Test traffic", "8 workers · 45 s for each app"])}
${box(700, 20, 160, 52, "b", ["Postgres", "30 ms query"])}
${box(880, 20, 180, 52, "b", ["Shipping service", "60 ms reply"])}
${box(70, 145, 260, 76, "b py", ["Pyroscope library", "in the app process", "stacks 100/s · memory"])}
${box(420, 145, 610, 76, "b", ["App code: the 5 problem functions", "scoreOrders · renderCatalogRows · saveReceiptSync", "listProducts · getShippingQuote · /stats clock"])}
<g class="kernel"><rect x="140" y="280" width="920" height="46" rx="10"/><text x="600" y="308" text-anchor="middle" class="s1">Linux kernel · eBPF hooks: processor timer, scheduler, disk, network</text></g>
${box(150, 360, 220, 70, "b rw", ["Raw eBPF script", "bpftrace · we wrote it", "stacks 99/s · waits · calls"])}
${box(420, 360, 260, 70, "b pa", ["Parca agent", "one on each machine", "stacks 99/s · each wait"])}
${box(770, 360, 260, 70, "b co", ["Coroot node agent", "one on each machine", "stacks 100/s · disk · traffic"])}
${box(70, 480, 260, 70, "b py", ["Pyroscope server", "flame graph store"])}
${box(420, 480, 260, 70, "b pa", ["Parca server", "in memory (4 GB)"])}
${box(770, 480, 260, 70, "b co", ["Coroot + ClickHouse", "profiles and traces"])}
${box(300, 610, 500, 60, "b judge", ["Judge script", "asks each store about the test period · compares with the app clock"])}
${box(860, 618, 200, 44, "b", ["Results → this page"])}
${line("M530 72 V143")}${lab(538, 108, "HTTP requests")}
${line("M780 145 V74")}${lab(788, 108, "SQL")}
${line("M970 145 V74")}${lab(978, 108, "HTTP")}
${line("M420 183 H332", "py")}${lab(376, 175, "reads stacks", "middle")}
${line("M720 221 V278", "", true)}${lab(728, 254, "system calls, thread waits")}
${line("M260 326 V358", "rw")}${lab(268, 346, "eBPF events")}
${line("M355 430 V608", "rw")}${lab(347, 468, "file at the end (no store)", "end")}
${line("M550 326 V358", "pa")}${lab(558, 346, "eBPF events")}
${line("M900 326 V358", "co")}${lab(908, 346, "eBPF events")}
${line("M100 221 V478", "py")}${lab(108, 262, "profile each 10 s")}
${line("M550 430 V478", "pa")}${lab(558, 458, "each 10 s")}
${line("M900 430 V478", "co")}${lab(908, 458, "each 60 s")}
${line("M100 550 V580 H320 V608", "py")}${lab(108, 572, "flame graph API")}
${line("M550 550 V608", "pa")}${lab(558, 590, "query + function filter")}
${line("M900 550 V580 H680 V608", "co")}${lab(908, 572, "SQL")}
${line("M40 200 H20 V640 H298", "", true)}${lab(60, 632, "real time for each function (/stats)")}
${line("M800 640 H858")}
</svg>`

// Block diagrams, one for each tool. A band is where code runs (app, kernel, agent, server, our test); blocks are its parts.
// Numbered blocks agree with the numbered steps under the diagram. A link goes from block to block, or follows a fixed path.
function blockDiagram(d) {
  const W = 1100, BH = 62, B = {}
  let y = 16, out = ""
  for (const band of d.bands) {
    const rows = band.rows ?? 1, h = 32 + rows * BH + (rows - 1) * 30 + 12
    out += `<g class="band ${band.cls ?? ""}"><rect x="20" y="${y}" width="${W - 40}" height="${h}" rx="14"/><text x="36" y="${y + 21}" class="s3">${esc(band.title)}</text></g>`
    for (const b of band.blocks) {
      const by = y + 32 + (b.r ?? 0) * (BH + 30)
      B[b.id] = { x: b.x, y: by, w: b.w }
      out += box(b.x, by, b.w, BH, `b ${b.cls ?? ""}`, b.lines)
      if (b.n) out += `<g class="num"><circle cx="${b.x + 2}" cy="${by + 2}" r="11"/><text x="${b.x + 2}" y="${by + 6.5}" text-anchor="middle">${b.n}</text></g>`
    }
    y += h + 50
  }
  for (const l of d.links) {
    let p = l.path, lx = l.lx, ly = l.ly
    if (!p) {
      const a = B[l.from], b = B[l.to]
      if (a.y === b.y) { const yy = a.y + BH / 2; p = a.x < b.x ? `M${a.x + a.w} ${yy} H${b.x - 2}` : `M${a.x} ${yy} H${b.x + b.w + 2}` }
      else {
        const down = b.y > a.y, ax = l.ax ?? a.x + a.w / 2, bx = l.bx ?? b.x + b.w / 2
        const y1 = down ? a.y + BH : a.y, y2 = down ? b.y - 2 : b.y + BH + 2, mid = l.mid ?? (y1 + y2) / 2
        p = ax === bx ? `M${ax} ${y1} V${y2}` : `M${ax} ${y1} V${mid} H${bx} V${y2}`
        lx ??= (ax === bx ? ax : Math.min(ax, bx)) + 8; ly ??= ax === bx ? (y1 + y2) / 2 + 4 : mid - 6
      }
    }
    out += line(p, d.cls, l.dash) + (l.label ? lab(lx, ly, l.label, l.anchor) : "")
  }
  return `<svg viewBox="0 0 ${W} ${y - 34}" role="img" aria-label="${esc(d.aria)}">${out}</svg>`
}
const APP = "App container · the app does not change", KERNEL = "Linux kernel · eBPF", TEST = "Our test"
const JUDGE = (how) => ({ id: "judge", x: 300, w: 500, cls: "judge", lines: ["Judge script", how] })
const DIAGRAMS = [
  { tool: "Parca", cls: "pa", ver: "agent v0.52 (privileged container on each machine) · server v0.30",
    aria: "Parca: the kernel timer and scheduler events start an eBPF unwinder. Events go to a buffer. The agent adds the stacks and sends them with debug data to the Parca server. The server gives names, keeps the data in memory and answers queries from the judge.",
    bands: [
      { title: APP, blocks: [{ id: "app", x: 40, w: 620, lines: ["App process", "its threads run the 5 problem functions"] }, { id: "files", x: 680, w: 380, lines: ["Files that the agent reads", "program files and debug data", "perf map files (names of JIT code)"] }] },
      { title: KERNEL, cls: "kernel", rows: 2, blocks: [
        { id: "timer", x: 40, w: 300, n: 1, cls: "pa", lines: ["Processor timer", "99 times each second, each processor"] },
        { id: "sched", x: 360, w: 300, n: 2, cls: "pa", lines: ["Scheduler events", "a thread stops, then starts again"] },
        { id: "buf", x: 700, w: 360, n: 4, cls: "pa", lines: ["Event buffer", "stack, time and process of each event"] },
        { id: "unw", r: 1, x: 40, w: 620, n: 3, cls: "pa", lines: ["eBPF unwinder program", "walks the user stack: frame pointers, unwind data,", "readers for language engines"] }] },
      { title: "Parca agent", blocks: [
        { id: "disc", x: 40, w: 240, n: 5, lines: ["Process discovery", "finds containers · makes", "unwind data for each file"] },
        { id: "send", x: 300, w: 230, n: 8, lines: ["Sender (gRPC)", "profiles in Arrow format", "debug data upload"] },
        { id: "names", x: 550, w: 240, n: 7, lines: ["Language names", "Python, Java, Node, .NET", "JIT code"] },
        { id: "handler", x: 810, w: 250, n: 6, lines: ["Trace handler", "adds equal stacks", "together for 5 s"] }] },
      { title: "Parca server", blocks: [
        { id: "sym", x: 40, w: 300, n: 9, lines: ["Symbolizer", "addresses → function names", "from the debug data"] },
        { id: "store", x: 360, w: 300, n: 10, lines: ["In-memory store", "4 GB in this test (default 512 MB)"] },
        { id: "api", x: 680, w: 380, n: 11, lines: ["Query API and user interface", "flame graphs · filter by function"] }] },
      { title: TEST, blocks: [JUDGE("asks for one container · compares with /stats")] },
    ],
    links: [
      { from: "app", to: "timer", ax: 190, label: "running thread" }, { from: "app", to: "sched", ax: 510, label: "thread stops or starts" },
      { from: "timer", to: "unw", ax: 190, bx: 190 }, { from: "sched", to: "unw", ax: 510, bx: 510 },
      { path: "M660 327 H680 V235 H698" }, { from: "buf", to: "handler", ax: 935, label: "events", ly: 395 },
      { from: "disc", to: "unw", ax: 160, label: "unwind data into kernel maps", ly: 395 },
      { path: "M1060 79 H1086 V436 H670 V450", dash: true, label: "reads files", lx: 900, ly: 431 },
      { from: "handler", to: "names" }, { from: "names", to: "send" },
      { from: "send", to: "sym", label: "profiles · debug data" }, { from: "sym", to: "store" }, { from: "store", to: "api" },
      { from: "api", to: "judge", ax: 870, bx: 700, label: "query + function filter" },
    ],
    steps: [
      ["Processor timer", "The agent asks the kernel for a timer event on each processor. We set 99 events each second (default 19). Each event records the thread that runs."],
      ["Scheduler events", "When a thread stops to wait and starts again, the program records the stack and the wait time. The default records no waits. We set it to record all waits."],
      ["eBPF unwinder", "A program in the kernel walks the user stack. It uses frame pointers, unwind data from the program files, and readers for language engines (for example Python, Java, Node.js and .NET)."],
      ["Event buffer", "Each event goes into a buffer: the stack, the time and the process."],
      ["Process discovery", "The agent finds each process and its container. For each program file, it makes unwind data and puts it into kernel maps."],
      ["Trace handler", "The agent reads the buffer. It adds equal stacks together for 5 seconds."],
      ["Language names", "The agent gets the names of language functions and JIT code from the process. Native code (Go, Rust, C) stays as addresses."],
      ["Sender", "The agent sends the profiles to the server (gRPC, Arrow format). It sends each program file with debug data to the server one time."],
      ["Symbolizer", "The server changes addresses into function names with the debug data. The debug data also shows functions that the compiler put inside other functions. Thus Parca finds the Rust functions."],
      ["In-memory store", "The server keeps the profiles in memory. With the default 512 MB, it deleted old data after some minutes. We set 4 GB."],
      ["Query API", "The user interface and our judge use the same API. The judge asks for all samples of one container. Then it asks for the samples that include the function."],
    ],
    sample: ["One wait sample (Java, real)", ["App.getShippingQuote()", "LockSupport.park", "Unsafe.park", "futex_wait (kernel)", "schedule (kernel)"], "value: approximately 60 ms of wait · label: container = tm-java"] },
  { tool: "Coroot", cls: "co", ver: "node agent, latest version (privileged container on each machine)",
    aria: "Coroot: kernel hooks for the processor timer, disk and sockets feed eBPF programs and an L7 parser. The node agent makes profiles and trace spans and sends them to the Coroot server. The server keeps them in ClickHouse. The judge reads ClickHouse.",
    bands: [
      { title: APP, blocks: [{ id: "app", x: 40, w: 620, lines: ["App process", "threads · disk writes · network messages"] }, { id: "inside", x: 680, w: 380, lines: ["Inside the app (Java and Go only)", "Java: async-profiler from the agent", "Go: memory records of the Go runtime"] }] },
      { title: KERNEL, cls: "kernel", rows: 2, blocks: [
        { id: "timer", x: 40, w: 240, n: 1, cls: "co", lines: ["Processor timer", "100 times each second"] },
        { id: "io", x: 295, w: 240, n: 2, cls: "co", lines: ["Disk (block I/O) hooks", "disk time with the stack"] },
        { id: "sock", x: 550, w: 250, n: 3, cls: "co", lines: ["Socket and system call hooks", "connect · read · write"] },
        { id: "stk", r: 1, x: 40, w: 495, lines: ["eBPF stack programs", "stack of the thread for each event"] },
        { id: "l7", r: 1, x: 550, w: 250, n: 4, cls: "co", lines: ["L7 parser", "Postgres query, HTTP request", "start and end of each message"] },
        { id: "ebuf", r: 1, x: 815, w: 245, lines: ["Event buffer", "64 pages for each processor"] }] },
      { title: "Coroot node agent", blocks: [
        { id: "disc", x: 40, w: 200, n: 5, lines: ["Container discovery", "from cgroups"] },
        { id: "prof", x: 255, w: 260, n: 6, lines: ["Profiler", "adds stacks · sends each 60 s", "drops paths below 0.25%"] },
        { id: "lang", x: 530, w: 250, n: 7, lines: ["Language profilers", "Java async-profiler", "Go memory reader"] },
        { id: "tracer", x: 795, w: 265, n: 8, lines: ["Tracer", "one span for each query or call", "time and address, no function"] }] },
      { title: "Coroot server", blocks: [
        { id: "srv", x: 40, w: 300, n: 9, lines: ["Coroot server", "receives profiles, traces, metrics"] },
        { id: "ch", x: 360, w: 320, n: 10, lines: ["ClickHouse database", "profile tables · otel_traces table"] },
        { id: "ui", x: 700, w: 360, lines: ["Coroot user interface", "flame graphs · traces"] }] },
      { title: TEST, blocks: [JUDGE("reads the ClickHouse tables · compares with /stats")] },
    ],
    links: [
      { from: "app", to: "timer", ax: 210, bx: 210, label: "running thread" }, { from: "app", to: "io", ax: 415, label: "disk writes" },
      { from: "app", to: "sock", ax: 640, bx: 675, mid: 141, label: "network messages", lx: 683, ly: 136 },
      { from: "timer", to: "stk", ax: 210, bx: 210 }, { from: "io", to: "stk", ax: 415, bx: 415 }, { from: "sock", to: "l7", ax: 675 }, { from: "l7", to: "ebuf" },
      { from: "stk", to: "prof", ax: 385, label: "stacks", ly: 395 }, { from: "ebuf", to: "tracer", ax: 937, label: "messages", ly: 395 },
      { path: "M1060 79 H1086 V436 H690 V450", dash: true, label: "loads the profiler · reads records", lx: 800, ly: 431 },
      { from: "disc", to: "prof" }, { from: "lang", to: "prof" },
      { from: "prof", to: "srv", mid: 548, label: "profiles each 60 s" }, { from: "tracer", to: "srv", ax: 927, bx: 300, mid: 566, label: "trace spans", lx: 700, ly: 560 },
      { from: "srv", to: "ch" }, { from: "ch", to: "ui" },
      { from: "ch", to: "judge", ax: 520, label: "SQL" },
    ],
    steps: [
      ["Processor timer", "100 events each second. Each sample is 10 ms of processor time."],
      ["Disk hooks", "For each disk operation, the agent records the stack and the time (disk time profile)."],
      ["Socket and system call hooks", "The agent sees each connection, and each read and write of the app."],
      ["L7 parser", "A program reads the start of each message. It finds the protocol (Postgres, HTTP and others). It measures the time from the request to the response."],
      ["Container discovery", "The agent finds the container of each process from its cgroup."],
      ["Profiler", "The agent adds the stacks together. Each 60 seconds, it sends them to the server. It drops code paths that have less than 0.25% of a profile."],
      ["Language profilers", "Java: the agent loads async-profiler into the JVM 30 seconds after the start. When Pyroscope is in the app, this does not occur. Go: the agent reads the memory records that the Go runtime keeps."],
      ["Tracer", "Each query and each call becomes one trace span, with its time and address. A span has no function name. The agent keeps all spans."],
      ["Coroot server", "It receives profiles, traces and metrics from the agent."],
      ["ClickHouse", "Profiles and traces go into ClickHouse tables. Our judge reads these tables directly with SQL."],
    ],
    sample: ["Real samples (Go)", ["main.main.func1", "main.scoreOrders", "math.ldexp"], "value: 10 ms of processor time · label: /docker/tm-go", ["trace: GET http://tm-shipping:8080/quote"], "3,328 calls · average 60.5 ms · function: not known"] },
  { tool: RAWT, cls: "rw", ver: "our script · bpftrace 0.23 (privileged container with the host process list)",
    aria: "Raw eBPF: five kernel hooks start our bpftrace programs. The programs keep counts and times for each stack in BPF maps. At the end, bpftrace reads the maps, gets the names and writes one JSON file. The judge reads the file.",
    bands: [
      { title: APP, blocks: [{ id: "app", x: 40, w: 620, lines: ["App process", "its threads run the 5 problem functions"] }, { id: "set", x: 680, w: 380, lines: ["Settings for names and stacks", "perf map: Java, .NET, Python, Node", "Java: -XX:+PreserveFramePointer"] }] },
      { title: KERNEL, cls: "kernel", rows: 2, blocks: [
        { id: "h1", x: 40, w: 190, n: 1, cls: "rw", lines: ["profile:hz:99", "running thread"] },
        { id: "h2", x: 242, w: 190, n: 2, cls: "rw", lines: ["sched_switch", "thread stops, starts"] },
        { id: "h3", x: 444, w: 190, n: 3, cls: "rw", lines: ["fsync enter, exit", "each disk write"] },
        { id: "h4", x: 646, w: 190, n: 4, cls: "rw", lines: ["page-faults", "new memory"] },
        { id: "h5", x: 848, w: 212, n: 5, cls: "rw", lines: ["tcp_sendmsg, recvmsg", "tcp_close"] },
        { id: "prog", r: 1, x: 40, w: 820, n: 6, cls: "rw", lines: ["Our bpftrace programs (probes.bt)", "user stack (up to 127 frames) and kernel stack · only one process"] },
        { id: "maps", r: 1, x: 880, w: 180, lines: ["BPF maps", "count or time", "for each stack"] }] },
      { title: "bpftrace", blocks: [
        { id: "bt", x: 40, w: 560, n: 7, cls: "rw", lines: ["bpftrace", "loads the programs · at the end, reads the maps,", "gets the names, writes one JSON file"] },
        { id: "none", x: 620, w: 440, cls: "ghost", lines: ["Not included", "no server, no storage, no user interface", "a person must make them"] }] },
      { title: TEST, blocks: [JUDGE("reads the JSON file · same rules · compares with /stats")] },
    ],
    links: [
      { path: "M337 110 V202", label: "each event of the app process", lx: 345, ly: 150 },
      { from: "h1", to: "prog", ax: 135, bx: 135 }, { from: "h2", to: "prog", ax: 337, bx: 337 }, { from: "h3", to: "prog", ax: 539, bx: 539 }, { from: "h4", to: "prog", ax: 741, bx: 741 },
      { from: "h5", to: "prog", ax: 954, bx: 850, mid: 281 }, { from: "prog", to: "maps" },
      { from: "maps", to: "bt", ax: 970, bx: 450, mid: 395, label: "maps at the end", lx: 600, ly: 389 },
      { path: "M1060 79 H1086 V436 H560 V450", dash: true, label: "names from the perf map", lx: 800, ly: 431 },
      { from: "bt", to: "judge", ax: 450, label: "JSON file" },
    ],
    steps: [
      ["profile:hz:99", "A timer event 99 times each second. The program records the stack of the app thread that runs."],
      ["sched_switch", "When an app thread stops, the program keeps the time. When the thread starts again, the program adds the wait time to its stack. The kernel stack shows the cause: disk, network, lock or sleep."],
      ["fsync", "The program measures each disk write call from start to end, with its stack."],
      ["page-faults", "The program counts each page fault with its stack. A page fault occurs when the app uses new memory for the first time."],
      ["tcp_sendmsg, tcp_recvmsg, tcp_close", "For each message to a different service, the program keeps the stack and the time of the send. It stops the time at the last part of the reply. The port shows the service: 5432 is the database, 8080 is the shipping service."],
      ["Our programs", "They keep all data in BPF maps in the kernel: a count or a time for each stack. They record only the app process."],
      ["bpftrace", "It loads the programs. At the end, it reads the maps, gets the function names (symbol tables and perf map files) and writes one JSON file."],
    ],
    sample: ["One sample (Go, real)", ["main.main.func3", "main.saveReceiptSync", "os.(*File).Sync", "internal/poll.(*FD).Fsync", "syscall.Fsync"], "value: 3 fsync calls, 3.9 ms in total. Each call is measured (not sampled). · label: process tm-go-plain"] },
]
const diagrams = DIAGRAMS.map((d) => `<figure class="arch tooldiag" style="--tool: var(--${slug(d.tool)})">
  <div class="dhead"><span class="tooldot"></span><b>${d.tool}</b><span>${d.ver}</span></div>
  <div class="svgwrap">${blockDiagram(d)}</div>
  <div class="dbody"><ol class="dsteps">${d.steps.map(([h, t], i) => `<li><span class="n">${i + 1}</span><div><b>${esc(h)}.</b> ${esc(t)}</div></li>`).join("")}</ol>
  <div class="dsample"><h4>${d.sample[0]}</h4>${sample(d.sample[1], d.sample[2])}${d.sample[3] ? sample(d.sample[3], d.sample[4]) : ""}</div></div>
</figure>`).join("")

// OBI table: does OBI link each slow call to the endpoint (URL) that sent it? Status from linked calls / real calls.
const OBI_ROWS = [["Java", "java"], [".NET", "dotnet"], ["Go", "go"], ["Python", "python"], ["Node.js", "node"], ["Rust", "rust"], ["Ruby", "ruby"], ["Bun", "bun"]]
const OBI_WORD = { y: "Endpoint found", p: "Endpoint found for part of the calls", n: "Only the app" }
function obiCell(lang, r, group) {
  const styles = ROWS.find((x) => x.lang === lang).styles[group] ?? [[group, ""]]
  const parts = styles.map(([kind, label]) => {
    const c = r.cells[kind], frac = c.truth?.calls ? c.linked.n / c.truth.calls : 0
    const st = frac >= 0.8 ? "y" : frac >= 0.1 ? "p" : "n"
    const avgSpan = c.all.n ? c.all.ms / c.all.n : 0, avgTrue = c.truth.totalMs / c.truth.calls
    const wrongTime = c.all.n && avgSpan < 0.2 * avgTrue ? ` Time incorrect: ${avgSpan.toFixed(1)} ms for each call (real: ${Math.round(avgTrue)} ms).` : ""
    const txt = st === "n" ? `${c.all.n.toLocaleString("en")} calls seen, not linked to ${c.path}.` : `${c.linked.n.toLocaleString("en")} of ${c.truth.calls.toLocaleString("en")} calls linked to <code>${c.path}</code>, ${Math.round((100 * c.linked.ms) / c.truth.totalMs)}% of the real time.`
    return { st, html: `<li>${label ? `<b>${esc(label)}:</b> ` : ""}${txt}${wrongTime}</li>` }
  })
  const st = parts.every((p) => p.st === parts[0].st) ? parts[0].st : "p"
  return `<td class="cell ${st}"><span class="v"><span class="i">${ICON[st]}</span>${OBI_WORD[st]}</span><ul class="obil">${parts.map((p) => p.html).join("")}</ul></td>`
}
const obiRows = OBI_ROWS.filter(([, t]) => latestObi[t]).map(([lang, t]) => `<tr><th class="lang" scope="row">${lang}</th>${obiCell(lang, latestObi[t], "db")}${obiCell(lang, latestObi[t], "net")}<td class="cell untested"><span class="v">Not measured</span>OBI records no processor, memory or disk data.</td></tr>`).join("")

// Companion collector table: fw verdict per box, with stock Parca and raw eBPF from the same judge run.
const pct = (c) => (c.verdict === "y" ? `${Math.round(100 * c.ratio)}%` : c.verdict === "p" ? "only the app" : "not found")
function fwCell(lang, t, group) {
  const styles = ROWS.find((x) => x.lang === lang).styles[group] ?? [[group, ""]]
  const parts = styles.map(([kind, label]) => {
    const c = t.cells[kind], f = c.fw
    const txt = f.verdict === "y" ? `<code>${c.fn}</code>: ${esc(f.evidence)}.` : f.verdict === "p" ? `${esc(f.evidence.replace(/^per app only: /, "Only the app: "))}.` : `<code>${c.fn}</code> not found.`
    const cnt = f.trueCalls ? ` fsync calls: ${f.calls.toLocaleString("en")} in the function, ${f.appCalls.toLocaleString("en")} in the app, real ${f.trueCalls.toLocaleString("en")}.` : ""
    return { st: f.verdict, html: `<li>${label ? `<b>${esc(label)}:</b> ` : ""}${txt}${cnt} <span class="ex">Stock Parca: ${pct(c.parca)}. Raw eBPF: ${c.raw ? pct(c.raw) : "no run"}.</span></li>` }
  })
  const st = parts.every((p) => p.st === parts[0].st) ? parts[0].st : "p"
  return `<td class="cell ${st}"><span class="v"><span class="i">${ICON[st]}</span>${WORD[st]}</span><ul class="obil">${parts.map((p) => p.html).join("")}</ul></td>`
}
const fwRows = latestFw.map((t) => `<tr><th class="lang" scope="row">${t.lang}</th>${fwCell(t.lang, t, "db")}${fwCell(t.lang, t, "net")}${fwCell(t.lang, t, "disk")}</tr>`).join("")

// What raw eBPF measures that the 3 tools do not: computed from the raw runs (best mode per language).
const RAWBEST = [["Java", "java-fp"], [".NET", "dotnet-perfmap"], ["Go", "go-plain"], ["Python", "python-perf"], ["Node.js", "node"], ["Rust", "rust"], ["Ruby", "ruby-plain"], ["Bun", "bun"]]
const realSum = (r, re) => Object.entries(r.cells).filter(([k]) => re.test(k)).reduce((a, [, c]) => a + (c.truth?.totalMs ?? 0), 0)
const pctOf = (a, b) => (b ? `${Math.round((100 * a) / b)}%` : "–")
const sec = (ms) => `${(ms / 1000).toLocaleString("en", { maximumFractionDigits: 1 })} s`
const reqs = (r) => Object.values(r?.counts ?? {}).reduce((a, b) => a + b, 0)

// SDK (L3) table: newest run of each SDK target, next to the SDK-off app of the same run (fw-judge.mjs *-sdk targets).
const SDK_BASE = { "java-sdk": "java-plain", "dotnet-sdk": "dotnet-plain", "python-sdk": "python-plain", "node-sdk": "node-noflags", "ruby-sdk": "ruby-plain", "bun-sdk": "bun" }
const latestSdk = {}
for (const f of readdirSync(RES).filter((f) => /^fw-.*\.json$/.test(f)).sort()) {
  const rs = JSON.parse(readFileSync(join(RES, f), "utf8")).results
  for (const r of rs) if (SDK_BASE[r.name]) latestSdk[r.name] = { r, base: rs.find((b) => b.name === SDK_BASE[r.name]) }
}
const SDK_SKIP = {
  "Java|db": "Not needed: JDBC waits in the function itself, so the collector finds it.",
  ".NET|db": "Not needed: the collector finds it (async and blocking).",
  ".NET|net": "Not needed: the collector finds it (async and blocking).",
  "Bun|memory": "Bun has no heap profiler that the SDK can use (<code>HeapProfiler.startSampling</code> is missing).",
}
function sdkCell(lang, r, kinds) {
  const cs = kinds.map((k) => [k, r.cells[k]]).filter(([, c]) => c?.sdk)
  if (!cs.length) return `<td class="cell untested"><span class="v">No SDK data</span>${SDK_SKIP[`${lang}|${kinds[0]}`] ?? ""}</td>`
  const st = cs.reduce((a, [, c]) => (RANK[c.sdk.verdict] > RANK[a] ? c.sdk.verdict : a), "n")
  const txt = (c) => (c.sdk.share != null ? `${Math.round(100 * c.sdk.share)}% of the ${/inuse_space/.test(c.sdk.evidence) ? "live" : "allocated"} memory of the app` : esc(c.sdk.evidence))
  const li = cs.map(([k, c]) => `<li>${k.endsWith("-async") ? "<b>async:</b> " : ""}<code>${c.fn}</code>: ${txt(c)}.</li>`).join("")
  return `<td class="cell ${st}"><span class="v"><span class="i">${ICON[st]}</span>${WORD[st]}</span><ul class="obil">${li}</ul></td>`
}
const sdkRows = Object.keys(SDK_BASE).filter((t) => latestSdk[t]).map((t) => {
  const { r, base } = latestSdk[t], on = reqs(r), off = reqs(base)
  const cost = off ? `${on.toLocaleString("en")} requests with the SDK, ${off.toLocaleString("en")} without (${on >= off ? "+" : ""}${(100 * (on - off) / off).toFixed(1)}%).` : "Not measured."
  return `<tr><th class="lang" scope="row">${r.lang}</th>${sdkCell(r.lang, r, ["db", "db-async"])}${sdkCell(r.lang, r, ["net", "net-async"])}${sdkCell(r.lang, r, ["memory"])}<td class="cell untested">${cost}</td></tr>`
}).join("")
const extraRows = RAWBEST.map(([lang, t]) => {
  const r = latestRaw[t]; if (!r) return ""
  const d = r.rawebpf, db = (d.call["5432"]?.total ?? 0) / 1e6, net = (d.call["8080"]?.total ?? 0) / 1e6 // ns → ms
  const dbReal = realSum(r, /^db/), netReal = realSum(r, /^net/)
  const rs = d.off.reasons.savereceiptsync ?? {}, rsTot = Object.values(rs).reduce((a, b) => a + b, 0)
  const diskPart = rsTot ? `${Math.round((100 * (rs.disk ?? 0)) / rsTot)}% disk` : "function not visible"
  const base = latest[t], cost = base ? `${reqs(r).toLocaleString("en")} / ${reqs(base).toLocaleString("en")} (${Math.round((100 * reqs(r)) / reqs(base)) - 100}%)` : `${reqs(r).toLocaleString("en")} / no run without the script`
  return `<tr><td><b>${lang}</b><small>${t}</small></td><td>${d.diskCalls.toLocaleString("en")} / ${(r.cells.disk?.truth?.calls ?? 0).toLocaleString("en")}</td><td>${sec(db)} / ${sec(dbReal)} <b>(${pctOf(db, dbReal)})</b></td><td>${sec(net)} / ${sec(netReal)} <b>(${pctOf(net, netReal)})</b></td><td>${diskPart}</td><td>${cost}</td></tr>`
}).join("")
const summary = TOOLS.map((t) => {
  const f = found[t], pct = (n) => (100 * n) / (f.tested || 1)
  return `<div class="sum" style="--tool: var(--${slug(t)})"><div class="sumhead"><span class="tooldot"></span><b>${t}</b></div>
  <span class="big">${f.y}<small> / ${f.tested} found</small></span>
  <div class="bar" role="img" aria-label="${t}: ${f.y} found, ${f.p} partially found, ${f.n} not found"><i class="y" style="width:${pct(f.y)}%"></i><i class="p" style="width:${pct(f.p)}%"></i><i class="n" style="width:${pct(f.n)}%"></i></div>
  <span class="sub">✓ ${f.y} found · ~ ${f.p} partially found · ✕ ${f.n} not found</span></div>`
}).join("")

const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Which tool finds the problem function, by language (tested)</title>
<style>
  :root { color-scheme: light; --s0: #f9f9f9; --s1: #fff; --line: #e7e7e7; --line2: #c2c2c2; --t1: #191919; --t2: #666;
    --good: #0aac23; --warn: #fbb315; --crit: #dc3c3d; --goodtx: #006c10; --warntx: #8a5d00; --crittx: #b42c2d;
    --tg: #e9f7ec; --tw: #fdf5e0; --tb: #fcecec; --tn: #f0f0ee;
    --pyroscope: #257de0; --parca: #f47230; --coroot: #00b894; --raw: #6a4ce2; }
  @media (prefers-color-scheme: dark) { :root { color-scheme: dark; --s0: #0b0b0b; --s1: #191919; --line: #303030; --line2: #474747; --t1: #efefef; --t2: #9c9c9c;
    --goodtx: #53c556; --warntx: #f0c050; --crittx: #f07a7a; --tg: #132a17; --tw: #33290f; --tb: #351818; --tn: #222;
    --pyroscope: #338ced; --parca: #e76624; --coroot: #00a888; --raw: #9887ef; } }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--s0); color: var(--t1); font: 15px/1.55 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
  main { max-width: 1320px; margin: 0 auto; padding: 28px 20px 70px; }
  code { font: 0.92em ui-monospace, SFMono-Regular, Menlo, monospace; }
  .hero { background: var(--s1); border: 1px solid var(--line); border-radius: 18px; padding: 28px 28px 22px; margin-bottom: 26px; position: relative; overflow: hidden; }
  .hero::before { content: ""; position: absolute; inset: 0 0 auto 0; height: 5px; background: linear-gradient(90deg, var(--pyroscope) 0 25%, var(--parca) 25% 50%, var(--coroot) 50% 75%, var(--raw) 75%); }
  .eyebrow { font-size: 12px; font-weight: 700; letter-spacing: .08em; text-transform: uppercase; color: var(--t2); }
  h1 { font-size: 32px; line-height: 1.2; margin: 6px 0 10px; letter-spacing: -.01em; }
  .lead { color: var(--t2); margin: 0 0 14px; max-width: 860px; font-size: 16px; }
  .chips { display: flex; flex-wrap: wrap; gap: 8px; margin: 4px 0 14px; }
  .chip { border: 1px solid var(--line); background: var(--s0); border-radius: 999px; padding: 3px 12px; font-size: 13px; }
  .chip b { font-size: 14px; }
  .jump { display: flex; flex-wrap: wrap; gap: 6px 16px; font-size: 14px; } .jump a { color: inherit; text-underline-offset: 3px; }
  h2 { font-size: 22px; margin: 40px 0 6px; letter-spacing: -.01em; }
  .sec { color: var(--t2); margin: 0 0 14px; max-width: 860px; }
  .steps { display: grid; grid-template-columns: repeat(auto-fit, minmax(230px, 1fr)); gap: 12px; counter-reset: s; }
  .step { background: var(--s1); border: 1px solid var(--line); border-radius: 14px; padding: 14px 16px; font-size: 14px; }
  .step::before { counter-increment: s; content: counter(s); display: inline-grid; place-items: center; width: 26px; height: 26px; border-radius: 50%; background: var(--t1); color: var(--s1); font-weight: 700; font-size: 13px; margin-bottom: 8px; }
  .step b { display: block; font-size: 15px; margin-bottom: 2px; }
  .probs { display: grid; grid-template-columns: repeat(auto-fit, minmax(230px, 1fr)); gap: 12px; }
  .prob { background: var(--s1); border: 1px solid var(--line); border-radius: 14px; padding: 12px 16px; font-size: 14px; }
  .prob .ico { font-size: 22px; display: block; margin-bottom: 2px; } .prob b { font-size: 15px; } .prob code { display: block; margin: 2px 0; }
  .tooldot { display: inline-block; width: 12px; height: 12px; border-radius: 50%; background: var(--tool); flex: none; }
  .sums { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 12px; }
  .sum { background: var(--s1); border: 1px solid var(--line); border-top: 4px solid var(--tool); border-radius: 14px; padding: 14px 16px; display: flex; flex-direction: column; gap: 6px; font-size: 14px; }
  .sumhead { display: flex; align-items: center; gap: 8px; font-size: 16px; }
  .sum .big { font-size: 34px; font-weight: 700; line-height: 1.05; } .sum .big small { font-size: 15px; color: var(--t2); font-weight: 500; } .sum .sub { color: var(--t2); font-size: 13px; }
  .bar { display: flex; gap: 2px; height: 10px; border-radius: 5px; overflow: hidden; background: var(--line); }
  .bar i { display: block; height: 100%; } .bar i:first-child { border-radius: 5px 0 0 5px; } .bar i:last-child { border-radius: 0 5px 5px 0; }
  .bar .y { background: var(--good); } .bar .p { background: var(--warn); } .bar .n { background: var(--crit); }
  .status { color: var(--t2); font-size: 13px; margin: 10px 0 12px; }
  .legend { display: flex; flex-wrap: wrap; gap: 8px 20px; font-size: 14px; margin-bottom: 10px; }
  .scroll { overflow-x: auto; border: 1px solid var(--line); border-radius: 14px; background: var(--s1); }
  table { width: 100%; border-collapse: collapse; min-width: 1080px; }
  table.judge { min-width: 980px; } table.judge small { display: block; font-weight: 400; color: var(--t2); font-size: 12px; }
  h3 { font-size: 17px; margin: 22px 0 6px; }
  table.obi td.cell { width: 34%; } table.fw td.cell { width: 30%; } .obil { margin: 4px 0 0; padding-left: 16px; font-size: 12.5px; } .obil li { margin-bottom: 3px; } table.judge td { font-size: 13.5px; }
  th, td { padding: 10px 11px; text-align: left; vertical-align: top; border-bottom: 1px solid var(--line); }
  thead th { position: sticky; top: 0; background: var(--s1); font-size: 13px; font-weight: 600; border-bottom: 2px solid var(--line2); z-index: 1; }
  thead th .ico { font-size: 18px; display: block; } thead th small { display: block; font-weight: 400; color: var(--t2); }
  tr.first td, tr.first th { border-top: 2px solid var(--line2); }
  th.lang { font-size: 17px; width: 100px; background: var(--s1); }
  th.lang small { display: block; font-weight: 400; font-size: 12px; color: var(--t2); }
  td.tool { font-weight: 600; white-space: nowrap; width: 104px; } td.tool .tooldot { margin-right: 7px; vertical-align: -1px; }
  td.cell { font-size: 13px; width: 18%; }
  td.cell .v { display: block; font-weight: 700; font-size: 14px; }
  td.cell .i { display: inline-block; width: 18px; }
  td.y { background: var(--tg); } td.y .v { color: var(--goodtx); }
  td.p { background: var(--tw); } td.p .v { color: var(--warntx); }
  td.n { background: var(--tb); } td.n .v { color: var(--crittx); }
  td.untested { background: var(--tn); color: var(--t2); } td.untested .v { font-weight: 600; }
  .why { display: block; margin-top: 2px; } .why code { overflow-wrap: anywhere; }
  .was, .chg { display: block; font-size: 11.5px; margin-top: 4px; color: var(--t2); }
  .chg { font-weight: 700; color: var(--t1); }
  details { margin-top: 4px; font-size: 12px; color: var(--t2); } summary { cursor: pointer; }
  details ul { margin: 4px 0 0; padding-left: 16px; } details li { overflow-wrap: anywhere; }
  tr.how td { background: var(--s0); font-size: 13px; color: var(--t2); } tr.how b { color: var(--t1); }
  .calls { white-space: nowrap; }
  figure { margin: 0; }
  .arch { background: var(--s1); border: 1px solid var(--line); border-radius: 16px; padding: 16px; }
  .arch .svgwrap { overflow-x: auto; } .arch svg { display: block; width: 100%; min-width: 880px; height: auto; color: var(--t1); }
  .arch figcaption { color: var(--t2); font-size: 14px; margin-top: 10px; }
  svg .b rect { fill: var(--s1); stroke: var(--line2); stroke-width: 1.5; }
  svg .b.py rect { stroke: var(--pyroscope); stroke-width: 2; } svg .b.pa rect { stroke: var(--parca); stroke-width: 2; } svg .b.co rect { stroke: var(--coroot); stroke-width: 2; } svg .b.rw rect { stroke: var(--raw); stroke-width: 2; }
  svg .b.judge rect { stroke: var(--t1); stroke-width: 2; }
  svg .container rect { fill: var(--s0); stroke: var(--line2); stroke-dasharray: 6 5; }
  svg .kernel rect { fill: var(--tn); stroke: var(--line2); }
  svg text { fill: currentColor; } svg .s1 { font-size: 14px; font-weight: 700; } svg .s2 { font-size: 12px; fill: var(--t2); } svg .s3 { font-size: 12px; font-weight: 700; fill: var(--t2); }
  svg .lab { font-size: 11.5px; fill: var(--t2); paint-order: stroke; stroke: var(--s1); stroke-width: 4px; stroke-linejoin: round; }
  svg .con { fill: none; stroke: var(--t2); stroke-width: 1.6; } svg .con.dash { stroke-dasharray: 5 4; }
  svg .con.py { stroke: var(--pyroscope); } svg .con.pa { stroke: var(--parca); } svg .con.co { stroke: var(--coroot); } svg .con.rw { stroke: var(--raw); }
  svg .mk { fill: var(--t2); } svg .mk.py { fill: var(--pyroscope); } svg .mk.pa { fill: var(--parca); } svg .mk.co { fill: var(--coroot); } svg .mk.rw { fill: var(--raw); }
  .tooldiag { margin-top: 16px; border-top: 4px solid var(--tool); }
  .dhead { display: flex; align-items: center; gap: 10px; margin-bottom: 8px; } .dhead b { font-size: 19px; } .dhead span:last-child { color: var(--t2); font-size: 13px; }
  svg .band rect { fill: var(--s0); stroke: var(--line2); } svg .band.kernel rect { fill: var(--tn); }
  svg .b.ghost rect { stroke-dasharray: 6 5; fill: transparent; }
  svg .num circle { fill: var(--tool); stroke: var(--s1); stroke-width: 3px; } svg .num text { fill: #fff; font-size: 12px; font-weight: 700; }
  .dbody { display: grid; grid-template-columns: minmax(0, 2fr) minmax(240px, 1fr); gap: 16px; margin-top: 12px; align-items: start; }
  @media (max-width: 800px) { .dbody { grid-template-columns: 1fr; } }
  .dsteps { list-style: none; margin: 0; padding: 0; display: grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap: 8px 16px; font-size: 13.5px; }
  .dsteps li { display: flex; gap: 8px; align-items: flex-start; } .dsteps .n { flex: none; width: 22px; height: 22px; border-radius: 50%; background: var(--tool); color: #fff; font-weight: 700; font-size: 12px; display: grid; place-items: center; margin-top: 1px; }
  .dsample h4 { margin: 0 0 4px; font-size: 12px; text-transform: uppercase; letter-spacing: .04em; color: var(--t2); }
  .sample { font: 12px/1.45 ui-monospace, SFMono-Regular, Menlo, monospace; background: var(--s1); border: 1px dashed var(--line2); border-radius: 8px; padding: 7px 9px; margin-top: 5px; overflow-wrap: anywhere; }
  .sample .val { margin-top: 4px; color: var(--t2); font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
  .notes { font-size: 14px; color: var(--t2); } .notes li { margin-bottom: 6px; } .notes b { color: var(--t1); }
  .learn { display: grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); gap: 12px; padding: 0; list-style: none; }
  .learn li { background: var(--s1); border: 1px solid var(--line); border-radius: 14px; padding: 12px 16px; font-size: 14px; color: var(--t2); }
  .learn li b { display: block; color: var(--t1); font-size: 15px; margin-bottom: 3px; }
  .ex { display: block; margin-top: 4px; font-size: 12.5px; color: var(--t2); }
  footer { margin-top: 36px; color: var(--t2); font-size: 13px; border-top: 1px solid var(--line); padding-top: 14px; }
</style>
</head>
<body>
<main>
<header class="hero">
  <div class="eyebrow">Tested research · Pyroscope · Parca · Coroot · Raw eBPF</div>
  <h1>Can each tool identify the function that causes the problem?</h1>
  <p class="lead">We made the same small shop app in 8 languages. We put 5 problems in the app. Each problem is in its own function. Then we tested if Pyroscope, Parca and Coroot identify the correct function. We also wrote our own raw eBPF script and tested it the same way. A message such as "the app is slow" is not sufficient.</p>
  <div class="chips"><span class="chip"><b>8</b> languages</span><span class="chip"><b>3</b> tools + raw eBPF</span><span class="chip"><b>5</b> problems</span><span class="chip"><b>${testedCells}</b> of ${ROWS.length * 5 * TOOLS.length} boxes tested</span><span class="chip"><b>${changed}</b> results changed after the test</span></div>
  <nav class="jump">Go to: <a href="#results">Results</a><a href="#raw">Extra data from raw eBPF</a><a href="#obi">OBI test</a><a href="#fw">Our collector</a><a href="#sdk">SDKs</a><a href="#tools">How each tool works</a><a href="#judge">How the judge decides</a><a href="#learned">What we learned</a></nav>
</header>

<div class="sums">${summary}</div>

<h2>How the test works</h2>
<div class="steps">
  <div class="step"><b>Same app, 8 languages</b>A small shop app has 5 problems. Each problem is in one function with a known name.</div>
  <div class="step"><b>Test traffic</b>A script sends thousands of requests for 45 seconds. The requests use each problem.</div>
  <div class="step"><b>Three tools and one script monitor the app</b>Pyroscope runs inside the app. Parca, Coroot and our raw eBPF script monitor the app from outside. The app does not change.</div>
  <div class="step"><b>Compare the result</b>A script asks each tool which function causes each problem. It compares the answer with the clock in the app.</div>
</div>

<h2>The 5 problems in the app</h2>
<div class="probs">${PROBLEMS.map(([, i, n, fn, d]) => `<div class="prob"><span class="ico">${i}</span><b>${n}</b><code>${fn}</code>${d}</div>`).join("")}</div>

<h2 id="results">Results</h2>
<p class="status">${testedCells} of ${ROWS.length * 5 * TOOLS.length} boxes tested · ${changed} are different from the result before the test${pending.length ? ` · not tested: ${pending.join(", ")}` : " · all boxes tested"} · updated ${new Date().toISOString().slice(0, 16).replace("T", " ")} UTC</p>
<p class="sec"><b>Frozen results.</b> The Pyroscope, Parca and Coroot results in this table come from runs on 2026-12-14. We do not run Pyroscope and Coroot in the lab again. Pyroscope and Coroot are the names of their owners' projects. The newer Parca results are in the section about our collector.</p>
<div class="legend">
  <span><b style="color:var(--goodtx)">✓ Found</b>: the tool identifies the correct function.</span>
  <span><b style="color:var(--warntx)">~ Partially found</b>: only in some configurations, only a very small part, or only "the app is slow".</span>
  <span><b style="color:var(--crittx)">✕ Not found</b>: the tool does not identify the function.</span>
</div>
<div class="scroll"><table>
<thead><tr><th>Language</th><th>Tool</th>${PROBLEMS.map(([, i, n, fn]) => `<th><span class="ico">${i}</span>${n}<small>${fn}</small></th>`).join("")}</tr></thead>
<tbody>${body}</tbody>
</table></div>

<h2 id="raw">Extra data from raw eBPF</h2>
<p class="sec">Raw eBPF means that we wrote the probes ourselves (bpftrace). We ran the script in a separate run, so it does not change the results of the other tools. The script measures each event. It does not take samples. Thus it gives exact counts and times that the other tools do not give. Each value shows: script / app clock.</p>
<div class="scroll"><table class="judge">
<thead><tr><th>Language<small>copy of the app</small></th><th>💾 Disk writes counted<small>script / app</small></th><th>⏳ Database time<small>script / app (all versions)</small></th><th>🌐 Shipping time<small>script / app (all versions)</small></th><th>Cause of the saveReceiptSync wait<small>from the kernel stack</small></th><th>Requests in 45 s<small>with the script / without (cost)</small></th></tr></thead>
<tbody>${extraRows}</tbody></table></div>
<ul class="learn" style="margin-top:14px">
  <li><b>Exact counts, not samples.</b> The script counted each fsync call and each database message. The counts agree with the app clock. The other tools give estimates from samples.</li>
  <li><b>Time of each query and call, also in async code.</b> The script times each message to the database and to the shipping service. This works in all 8 languages. In blocking code, and in .NET async code, it also gives the function. Coroot gives traces too, but its .NET and Java database times were incorrect.</li>
  <li><b>The cause of each wait.</b> The kernel part of the stack shows why a thread waits: disk, network, lock or sleep. For example, in Go and Node.js, the saveReceiptSync wait is 100% disk. In Python, other waits are also in the function.</li>
  <li><b>Small cost.</b> With the script on, the apps served 4% fewer to 2% more requests than without it. This is in the range of normal differences between runs.</li>
  <li><b>More data is possible.</b> The same method can record page faults, kernel stacks, the text of each SQL query and more. We did not test SQL text capture.</li>
</ul>
<h3>What raw eBPF cannot do</h3>
<ul class="notes">
  <li><b>It cannot read names that the language keeps inside its engine.</b> Ruby and Bun show only the engine or memory addresses. Java, .NET, Python and Node need a setting that writes function names to a file (perf map). Without it, the script shows addresses.</li>
  <li><b>It needs complete stacks.</b> Java must start with <code>-XX:+PreserveFramePointer</code>. Without it, the disk and database functions were not visible. The Rust release build also has gaps in its stacks.</li>
  <li><b>It cannot see functions that the compiler put inside other functions.</b> bpftrace does not read debug data. Parca reads it and finds the Rust functions.</li>
  <li><b>It does not see the memory that a language manages.</b> Page faults show only new memory from the system. The memory profilers of Pyroscope and Coroot see more.</li>
  <li><b>There is no product.</b> You must make the storage, the user interface, the name lookup and the continuous operation. You must also fix errors in the probes. We found and fixed three errors during this test (wrong return value type, reused sockets, replies in parts).</li>
</ul>

<h2 id="obi">Test of OBI (OpenTelemetry eBPF Instrumentation)</h2>
<p class="sec">OBI version 1.0.1 runs on the machine, like Parca and Coroot. It records traces, not profiles. It records each request to the app and each database query and HTTP call of the app. It links each call to the request that caused it. It does not give function names. Thus we tested only the database and network problems. In our app, each endpoint (URL) calls one problem function. In a real app, one endpoint can call many functions.</p>
<div class="legend">
  <span><b style="color:var(--goodtx)">✓ Endpoint found</b>: OBI links 80% or more of the calls to the endpoint that sent them.</span>
  <span><b style="color:var(--warntx)">~ Part of the calls</b>: OBI links 10% to 80% of the calls.</span>
  <span><b style="color:var(--crittx)">✕ Only the app</b>: OBI sees the calls, but does not link them to an endpoint.</span>
</div>
<div class="scroll"><table class="judge obi">
<thead><tr><th>Language</th><th><span class="ico">⏳</span>Slow database<small>listProducts · /db</small></th><th><span class="ico">🌐</span>Slow network call<small>getShippingQuote · /net</small></th><th>Processor, memory, disk</th></tr></thead>
<tbody>${obiRows}</tbody></table></div>
<ul class="notes">
  <li><b>OBI also captures the SQL text</b> of each query (for example <code>SELECT p.id, p.name, …</code>) in all 8 languages.</li>
  <li><b>Start time:</b> in a first run, OBI had only 30 seconds after its start. It linked fewer calls, and it saw no Java calls. Java needs time to load the OBI agent. With 60 seconds, a second run of Node.js, Python, Ruby and Bun gave the same results.</li>
  <li><b>Pyroscope was in the apps</b> during this test. It does not change the database and network traffic. The judge ignores the Pyroscope uploads.</li>
</ul>

<h2 id="fw">Test of our collector (prioby)</h2>
<p class="sec">The Prioby collector (<code>prioby</code>, earlier name <code>fwcollector</code>) runs on the machine, next to the stock Parca agent. It adds our own eBPF probes for database calls, network calls and disk writes (fsync). It uses the profiler library of Parca to find the function names. It sends the data to the same Parca server. The apps have no settings for it. We tested it in the same run as stock Parca, with the same judge. Thus each box also gives the stock Parca result and the raw eBPF result. fwcollector does not measure processor or memory problems. The stock Parca agent continues to do that.</p>
<div class="legend">
  <span><b style="color:var(--goodtx)">✓ Found</b>: the time in the correct function is 10% or more of the real time.</span>
  <span><b style="color:var(--warntx)">~ Partially found</b>: the calls are timed, but only for the app, not for the function.</span>
  <span><b style="color:var(--crittx)">✕ Not found</b>: no time in the function.</span>
</div>
<div class="scroll"><table class="judge obi fw">
<thead><tr><th>Language</th><th><span class="ico">⏳</span>Slow database<small>listProducts</small></th><th><span class="ico">🌐</span>Slow network call<small>getShippingQuote</small></th><th><span class="ico">💾</span>Slow disk write<small>saveReceiptSync</small></th></tr></thead>
<tbody>${fwRows}</tbody></table></div>
<ul class="notes">
  <li><b>New limits:</b> the collector does not find the network function in Java and in async Rust. The call goes out from a different thread (the JDK HttpClient thread, the hyper worker thread). Stock Parca and raw eBPF find these two from the off-CPU wait of the calling thread. The Parca agent records off-CPU waits only with the setting <code>--off-cpu-threshold</code>. It is off by default. Our test agent recorded all off-CPU events.</li>
  <li><b>fsync counts are almost exact.</b> In all 8 languages, the number of fsync calls in the app agrees with the real number (for example 2,242 of 2,244 in Go). In Bun, the collector counts the calls but cannot find the function. In Ruby, it finds the function since a fix in the profiler library (Ruby 3.3 on arm64). Stock Parca does not have this fix.</li>
  <li><b>Minimum permissions:</b> the container runs without <code>--privileged</code> and without SYS_ADMIN. It needs BPF, PERFMON, SYS_PTRACE, SYS_RESOURCE, SYSLOG and CHECKPOINT_RESTORE. Without CHECKPOINT_RESTORE, the Java, .NET and Python names would be missing with no error, so the collector stops with an error message.</li>
  <li><b>Cost:</b> the collector used 4–9% of one processor core and approximately 220 MiB of memory. The stock agent used 8–28% and approximately 470 MiB, with off-CPU recording on. The request rate of the apps did not decrease (Go +0.8%, .NET +1.5%).</li>
  <li><b>Tested on:</b> Linux 7.0 on arm64 (Docker on an Apple Silicon Mac). The x86_64 image builds, but we did not run it on an x86_64 kernel.</li>
  <li><b>Rollback:</b> when we stopped the collector, the stock agent continued to send data. When we started it again, it connected again.</li>
  <li><b>Stock Parca stopped once</b> during the first full run, for approximately 3 minutes, for all apps. The table uses a later run without this problem.</li>
</ul>

<h2 id="sdk">Test of the Prioby SDKs (opt-in, one line per app)</h2>
<p class="sec">Some problems are not visible from the kernel: async calls (the function returns before the wait) and memory inside the language engine. For these, an app can load a Prioby SDK with one line. The SDK sends its data to the same Parca server. We ran each app with and without the SDK in the same judge run. The memory box counts as found when 30% or more of the memory profile is in the function.</p>
<div class="scroll"><table class="judge obi fw">
<thead><tr><th>Language</th><th><span class="ico">⏳</span>Slow database<small>listProducts</small></th><th><span class="ico">🌐</span>Slow network call<small>getShippingQuote</small></th><th><span class="ico">📦</span>High memory use<small>renderCatalogRows</small></th><th>Cost</th></tr></thead>
<tbody>${sdkRows}</tbody></table></div>
<ul class="notes">
  <li><b>Go and Rust</b> have no SDK. Go and Rust memory comes from the apps' own memory profiles, which Parca reads.</li>
  <li><b>Live or allocated memory:</b> Node, Python and Ruby report live memory. Java and .NET report the memory that the function allocates (from JFR and from .NET runtime events).</li>
  <li><b>Python and Ruby</b> record allocations only 0.2 seconds in every 10 seconds, because recording all allocations makes the app much slower (Python 10–17 times, Ruby 3 times).</li>
  <li><b>Node.js:</b> when V8 puts a hot function inside its caller (inlining), the memory goes to the caller. In a run with only the memory problem, the function had 24–29% of the memory.</li>
</ul>

<h2 id="tools">How each tool works</h2>
<p class="sec">The diagram shows where each tool runs and how its data gets to the judge. Colored lines show the data path of each tool.</p>
<figure class="arch">
  <div class="svgwrap">${ARCH}</div>
  <figcaption>Pyroscope records from inside the app. Parca, Coroot and our raw eBPF script record from the Linux kernel. The app does not change for them. The judge reads the three stores and the file of the script. It compares each answer with the real time that the app measures (/stats).</figcaption>
</figure>
<h3>Inside Parca, Coroot and raw eBPF</h3>
<p class="sec">Each diagram has the same levels: the app, the Linux kernel, the agent, the server and our test. The numbers in the blocks agree with the steps under each diagram. A sample is a list of functions. The list starts at the outer function and stops at the function that runs or waits. Each sample also has a value, for example 10 ms of processor time. </p>
${diagrams}

<h2 id="judge">How the judge decides, for each problem</h2>
<div class="scroll"><table class="judge">
<thead><tr><th>Problem</th><th><span class="tooldot" style="--tool:var(--pyroscope)"></span> Data from Pyroscope</th><th><span class="tooldot" style="--tool:var(--parca)"></span> Data from Parca</th><th><span class="tooldot" style="--tool:var(--coroot)"></span> Data from Coroot</th><th><span class="tooldot" style="--tool:var(--raw)"></span> Data from raw eBPF</th><th>Rule for "Found"</th></tr></thead>
<tbody>
<tr><td><b>🧠 High processor use</b><br><code>scoreOrders</code></td><td>Processor samples (normal mode).</td><td>Processor samples (99 each second).</td><td>Processor samples (100 each second).</td><td>Processor samples (99 each second).</td><td>The function has 10% or more of the processor time that the tool records for the app. The function uses the most processor time in the app.<span class="ex">Example: Go, Parca: ${ex("go", "cpu", "parca")}</span></td></tr>
<tr><td><b>📦 High memory use</b><br><code>renderCatalogRows</code></td><td>Memory samples: memory allocated or memory in use.</td><td>Only the memory report of the app (Go and Rust). The agent does not record memory.</td><td>Java memory samples (its own profiler) and Go memory records.</td><td>Page faults: the stack each time that the app uses new memory.</td><td>The function has 30% or more of the memory that the tool records.<span class="ex">Example: .NET, Pyroscope: ${ex("dotnet", "memory", "pyroscope")}</span></td></tr>
<tr><td><b>💾 Slow disk write</b><br><code>saveReceiptSync</code></td><td>Wait samples (wait-time mode, .NET wall time, Go block and lock data).</td><td>Wait samples: stack and time of each wait.</td><td>Disk time samples: stack and time of each disk operation.</td><td>Each wait with its stack and time. Each fsync call with its stack and time.</td><td rowspan="3">The wait time that the tool gives to the function is 10% or more of the real wait time. The app measures the real wait time with its own clock. The tools record only samples, so 10% is sufficient to show the function.<span class="ex">Example: Node.js, Parca, disk: ${ex("node", "disk", "parca")}</span><span class="ex">Example: Java, Parca, database: ${ex("java", "db", "parca")}</span><span class="ex">Example: Go, Parca, network: ${ex("go", "net", "parca")}</span></td></tr>
<tr><td><b>⏳ Slow database</b><br><code>listProducts</code></td><td>Same as disk.</td><td>Same as disk.</td><td>Traces of database queries. They show the app, not the function.</td><td>Each wait. Each message to port 5432: stack and time to the reply.</td></tr>
<tr><td><b>🌐 Slow network call</b><br><code>getShippingQuote</code></td><td>Same as disk.</td><td>Same as disk.</td><td>Traces of HTTP calls. They show the app, not the function.</td><td>Each wait. Each message to port 8080: stack and time to the reply.</td></tr>
</tbody></table></div>
<ul class="notes">
  <li><b>Partially found:</b> the function has a small part only. For processor use, this is 0.5% to 10%. For memory, this is 2% to 30%. For waits, this is 1% to 10% of the real wait.</li>
  <li><b>Partially found</b> also applies to these conditions:
    <ul>
      <li>The tool finds the function in one version of the code only (for example, blocking code but not async code).</li>
      <li>The tool shows the function that calls the problem function.</li>
      <li>Coroot shows only the slow queries or calls of the app.</li>
    </ul>
  </li>
  <li><b>Parca wait data needs an agent setting.</b> All Parca results for the database, network and disk problems come from off-CPU (wait) data. The Parca agent records this data only with the setting <code>--off-cpu-threshold</code>. The value is the probability that the agent records a wait (0 to 1). The default is 0: the agent records no waits. In all runs, our agent used 1 (all waits). With the default setting, these Parca boxes do not apply. In a separate test with 0.1, the agent used approximately a quarter of the processor time and named the same Java and Rust functions. But Parca then shows only approximately 10% of the real wait time, because it does not correct the values for the probability. Raw eBPF records each wait by design (its script has a probe on each thread switch).</li>
  <li><b>Configurations:</b> if a tool finds the function in one configuration, the box shows "Found". The text then gives the configuration, for example "(only without Pyroscope)".</li>
</ul>

<h2 id="learned">What we learned from the test</h2>
<ul class="learn">
  <li><b>The tools can interfere with each other.</b> When Pyroscope is in a Java app, Coroot does not start its own Java profiler. In Go, the memory data of Pyroscope hides the memory data of the app from Coroot. Without Pyroscope, Coroot finds the Java and Go functions. Thus we also tested Parca and Coroot on copies of the app without Pyroscope.</li>
  <li><b>Waits in async code are difficult for all tools.</b> Async code waits without a busy thread. The wait data has no thread to show. The tools found waits in blocking code more frequently (.NET, Python).</li>
  <li><b>Compilers put small functions inside their callers.</b> Then a tool can show the caller, not the function (Coroot on Node and Rust). The Pyroscope Rust library and Parca use debug data to show the function.</li>
  <li><b>Coroot never shows a function for database or network waits.</b> But it shows each query and call of the app, with counts and times. For .NET and Java, its database times were incorrect: approximately 0.2 ms, but the real time was 30 ms.</li>
  <li><b>Parca needs careful operation.</b> After new app containers started, we had to restart the agent. If not, it did not read Java and Python names. With its default memory, it deleted old data after some minutes. It cannot read Ruby in the official Ruby Docker image.</li>
  <li><b>Coroot needs time.</b> After the start of a new app, Coroot needed some minutes to get complete data.</li>
  <li><b>Pyroscope also has costs.</b> Its Python library used approximately 20% of the processor time of the Python app. Its Node library stops Bun. Each language needs its own Pyroscope library. A person must add it to the app.</li>
  <li><b>The tools record only samples.</b> The wait times from the tools are estimates. Short waits can have large errors, also when the function is correct. Coroot showed up to 9 times the real disk wait in Go. Parca showed 13 times once in Rust, and 93% in the final run.</li>
  <li><b>Raw eBPF gives the most exact numbers, but it is not a tool.</b> With the correct settings, our script found the function for Go, .NET, Python and Java in most boxes. It found the database and network functions in async .NET code. No other tool found them. But it needs a setting for each language, and it has no storage and no user interface.</li>
  <li><b>OBI links async calls to the endpoint.</b> In Java, Go, Python, Node.js and Ruby, OBI linked each database query and network call to the endpoint (URL) that sent it, also in async code. No other tool did this for Node.js. But OBI does not give the function. For .NET, its database times were incorrect (approximately 0.3 ms, real 30 ms), the same as Coroot. It did not link the calls in Rust.</li>
  <li><b>Our companion collector finds the waits that stock Parca does not find.</b> It found the database function in async .NET, Go and async Python, and the network function in async .NET and async Python. Stock Parca found 0% in these boxes. The apps need no settings. It does not find the function in Node.js, Ruby and Bun, and not for the network calls in Java and async Rust.</li>
  <li><b>The test database had too many connections</b> at the end of the final run. 18 copies of the app ran at the same time. 1–2% of the database calls failed for three copies. Their results agree with an earlier run without errors.</li>
</ul>

<footer>
  The "numbers" link in each box shows the measurement. The raw data is in lab/tool-matrix/results/.
  Configuration: Docker on an Apple Silicon Mac (Linux arm64), Pyroscope 2.5, Parca agent 0.52, Coroot (latest version), bpftrace 0.23 (script: lab/tool-matrix/rawebpf/probes.bt).
  The text on this page follows the ASD-STE100 Simplified Technical English rules.
</footer>
</main>
</body>
</html>
`
writeFileSync(join(here, "..", "tools-by-language.html"), html)
console.log(`tools-by-language.html: ${testedCells}/${ROWS.length * 5 * TOOLS.length} boxes tested, ${changed} changed, pending: ${pending.join(", ") || "none"}`)
