#!/usr/bin/env node
// P11 (plan.md D19): the stock agent's CPU sampling rate. For each rate it restarts parca-agent with
// AGENT_SAMPLING_HZ (→ --profiling-cpu-sampling-frequency; no code change), then measures:
//   - agent and server CPU / memory (docker stats every 5 s during the load)
//   - agent samples sent and lost-event counters (agent :7071/metrics)
//   - Parca CPU verdicts (fw-judge.mjs --kinds cpu; its run file goes to results/sampling/)
//   - a short-burst test: one /cpu request per second on tm-go-plain (scoreOrders ≈ 10 ms),
//     and the scoreOrders samples Parca holds per 10 s window.
// usage: node sampling-rate.mjs [--hz 19,100,1000] [--seconds 45] [--targets go-plain,java-plain,python-plain]
// needs: the judged lab running (lab/parca, the plain app services, lab/compose.yml). Leaves the agent at 19 Hz.
import { execFile } from "node:child_process"
import { mkdirSync, readdirSync, renameSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"

const here = dirname(fileURLToPath(import.meta.url))
const run = promisify(execFile)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d }
const RATES = arg("hz", "19,100,1000").split(",").map(Number)
const SECONDS = arg("seconds", "45")
const TARGETS = arg("targets", "go-plain,java-plain,python-plain")
const PARCA_COMPOSE = join(here, "..", "parca", "docker-compose.yml")
const OUT = join(here, "results", "sampling")
mkdirSync(OUT, { recursive: true })

const UI = join(here, "..")
const require = createRequire(join(UI, "package.json"))
const grpc = require("@grpc/grpc-js"), protoLoader = require("@grpc/proto-loader")
const def = protoLoader.loadSync("parca/query/v1alpha1/query.proto", { includeDirs: [join(UI, "proto")], longs: String, enums: String, defaults: true, oneofs: true })
const parca = new (grpc.loadPackageDefinition(def).parca.query.v1alpha1.QueryService)("localhost:7070", grpc.credentials.createInsecure(), { "grpc.max_receive_message_length": 2e8 })
const ts = (ms) => ({ seconds: String(Math.floor(ms / 1000)), nanos: (ms % 1000) * 1e6 })
async function total(query, [from, to], contains) {
  const filter = contains ? [{ stackFilter: { criteria: { functionName: { contains } } } }] : []
  return new Promise((ok, ko) => parca.Query({ mode: "MODE_MERGE", merge: { query, start: ts(from), end: ts(to) }, reportType: "REPORT_TYPE_TOP", filter }, { deadline: Date.now() + 30000 },
    (e, r) => (e ? (/no profiles|not found|empty/i.test(e.details ?? "") ? ok(0) : ko(e)) : ok(Number(r.total ?? 0)))))
}
const CPU = "parca_agent:samples:count:cpu:nanoseconds:delta"

const pct = (s) => Number(s.replace("%", ""))
const mib = (s) => { const [v, u] = [parseFloat(s), s.replace(/[\d.]/g, "")]; return u.startsWith("GiB") ? v * 1024 : u.startsWith("KiB") ? v / 1024 : v }
const stat = (xs) => { const s = [...xs].sort((a, b) => a - b); return { median: s[Math.floor(s.length / 2)] ?? 0, mean: s.reduce((a, b) => a + b, 0) / (s.length || 1), max: s.at(-1) ?? 0 } }
console.assert(pct("12.5%") === 12.5 && mib("1.5GiB") === 1536 && stat([3, 1, 2]).median === 2, "parse self-check")

async function metrics() {
  const text = await (await fetch("http://localhost:7071/metrics")).text()
  const get = (name) => { const m = text.match(new RegExp(`^${name}(?:\\{[^}]*\\})? ([0-9.e+]+)$`, "m")); return m ? Number(m[1]) : null }
  return { samples: get("parca_reporter_samples_total"), perfLost: get("agent_errors_perf_event_lost"), traceLost: get("agent_errors_trace_event_lost") }
}

const results = []
for (const hz of RATES) {
  console.log(`\n=== ${hz} Hz: restarting parca-agent`)
  await run("docker", ["compose", "-f", PARCA_COMPOSE, "up", "-d", "--no-deps", "--force-recreate", "parca-agent"], { env: { ...process.env, AGENT_SAMPLING_HZ: String(hz) } })
  const cmd = (await run("docker", ["inspect", "-f", "{{json .Config.Cmd}}", "parca-lab-parca-agent-1"])).stdout
  if (!cmd.includes(`--profiling-cpu-sampling-frequency=${hz}"`)) throw new Error(`agent not at ${hz} Hz: ${cmd}`)
  await sleep(30000)

  const stats = { agentCpu: [], agentMem: [], serverCpu: [], serverMem: [] }
  let sampling = true
  const sampler = (async () => {
    while (sampling) {
      const { stdout } = await run("docker", ["stats", "--no-stream", "--format", "{{.Name}} {{.CPUPerc}} {{.MemUsage}}", "parca-lab-parca-agent-1", "parca-lab-parca-1"])
      for (const line of stdout.trim().split("\n")) {
        const [name, cpu, mem] = line.split(" ")
        const who = name.endsWith("agent-1") ? "agent" : "server"
        stats[`${who}Cpu`].push(pct(cpu)); stats[`${who}Mem`].push(mib(mem))
      }
      await sleep(5000)
    }
  })()
  const m0 = await metrics(), t0 = Date.now()

  // Parca CPU verdicts under the judge's load
  const { stdout: judgeOut } = await run("node", [join(here, "fw-judge.mjs"), "--no-restart", "--kinds", "cpu", "--targets", TARGETS, "--seconds", SECONDS], { maxBuffer: 1 << 26 })
  const saved = judgeOut.match(/saved (.*fw-[^\s]+\.json)/)[1]
  const judgeFile = join(OUT, `cpu-${hz}hz-${saved.split("/").at(-1)}`)
  renameSync(saved, judgeFile) // keep cpu-only runs out of results/ (the scoring runs there are the newest fw-*.json per app)
  const verdicts = Object.fromEntries((await import(judgeFile, { with: { type: "json" } })).default.results.map((r) => [r.name, { verdict: r.cells.cpu.parca.verdict, evidence: r.cells.cpu.parca.evidence }]))

  // short-burst test: 60 s, one /cpu request per second
  const b0 = Date.now()
  await run("docker", ["run", "--rm", "--network", "toolmatrix", "curlimages/curl", "sh", "-c", "for i in $(seq 60); do curl -s -o /dev/null http://tm-go-plain:8080/cpu; sleep 1; done"], { timeout: 180000 })
  const b1 = Date.now()
  await sleep(25000) // agent upload
  const windows = []
  for (let w = b0 + 5000; w + 10000 <= b1 - 5000; w += 10000) {
    const ns = await total(`${CPU}{container="tm-go-plain"}`, [w, w + 10000], "scoreOrders")
    windows.push(Math.round((ns * hz) / 1e9)) // each sample is worth 1/hz s
  }
  const m1 = await metrics(), secs = (Date.now() - t0) / 1000
  sampling = false
  await sampler

  const r = {
    hz, verdicts, burstSamplesPer10s: windows,
    agentCpuPct: stat(stats.agentCpu), agentMemMiB: stat(stats.agentMem), serverCpuPct: stat(stats.serverCpu),
    serverMemMiB: { start: stats.serverMem[0], end: stats.serverMem.at(-1) },
    samplesPerSec: m0.samples != null && m1.samples != null ? (m1.samples - m0.samples) / secs : null,
    lost: { perfEvent: m1.perfLost == null ? "not exported" : m1.perfLost - (m0.perfLost ?? 0), traceEvent: m1.traceLost == null ? "not exported" : m1.traceLost - (m0.traceLost ?? 0) },
    judgeFile: judgeFile.slice(here.length + 1),
  }
  results.push(r)
  console.log(JSON.stringify(r))
}

console.log("\nrestoring the agent at 19 Hz")
await run("docker", ["compose", "-f", PARCA_COMPOSE, "up", "-d", "--no-deps", "--force-recreate", "parca-agent"], { env: { ...process.env, AGENT_SAMPLING_HZ: "19" } })
const out = join(OUT, `sampling-${new Date().toISOString().replace(/[:.]/g, "-")}.json`)
writeFileSync(out, JSON.stringify({ seconds: Number(SECONDS), targets: TARGETS.split(","), results }, null, 2))
console.table(results.map((r) => ({ Hz: r.hz, "agent CPU % median (max)": `${r.agentCpuPct.median.toFixed(1)} (${r.agentCpuPct.max.toFixed(1)})`,
  "agent MiB": Math.round(r.agentMemMiB.median), "server CPU % median": r.serverCpuPct.median.toFixed(1), "server MiB start→end": `${Math.round(r.serverMemMiB.start)}→${Math.round(r.serverMemMiB.end)}`,
  "samples/s": r.samplesPerSec?.toFixed(0) ?? "?", "burst samples per 10 s": r.burstSamplesPer10s.join(" "), lost: `${r.lost.perfEvent}/${r.lost.traceEvent}`,
  verdicts: Object.entries(r.verdicts).map(([k, v]) => `${k}:${v.verdict}`).join(" ") })))
console.log(`saved ${out}`)
process.exit(0)
