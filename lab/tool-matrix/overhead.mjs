#!/usr/bin/env node
// What running Prioby costs the apps it watches, and what it uses itself.
// For each mode (off: no profiler; prioby: the collector with its defaults; prioby-all: + every optional probe,
// -lock -fileio -runq -in -chan -gc; agent: only a stock Parca agent of your own, to compare), each app
// gets the same mixed load (CPU, memory, disk, database, HTTP endpoints, 8 workers) while capped at --cpus CPUs, so
// time the profiler takes from the app shows as fewer requests per second and slower requests. Rounds interleave the
// modes (each round starts at a different one) so drift on the host is spread over all of them. During each load the
// collector, the agent and Parca are sampled with docker stats.
// usage: node overhead.mjs [--seconds 30] [--rounds 3] [--cpus 1] [--targets go-plain,node-noflags,python-plain,java-plain]
//          [--modes off,prioby,prioby-all] [--compose "-p prioby-ob -f deploy/compose.yml -f override.yml"]
// needs: the tool-matrix base and the plain apps up (docker compose -f docker-compose.yml up -d; and
// docker compose -f apps/<lang>/compose.yml --profile plain up -d <service>), the Prioby compose stack (deploy/compose.yml).
// It stops and starts the collector of that stack (and stops the --agent container, if there is one), and leaves it on with the defaults at the end.
import { execFile } from "node:child_process"
import { writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { change as pct, existing, measuredOn, median, tooLong } from "./lib.mjs"

const here = dirname(fileURLToPath(import.meta.url)), root = join(here, "..", "..")
const exec = promisify(execFile), sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d }
const SECONDS = Number(arg("seconds", 30)), ROUNDS = Number(arg("rounds", 3)), CPUS = arg("cpus", "1"), WARM = Number(arg("warm", 20))
const COMPOSE = arg("compose", "-p prioby-ob -f deploy/compose.yml").split(/\s+/)
const COLLECTOR = arg("collector", "prioby-ob-prioby-1"), AGENT = arg("agent", "prioby-ob-parca-agent-1"), PARCA = arg("parca", "prioby-ob-parca-1")
const TARGETS = { "go-plain": "tm-go-plain", "node-noflags": "tm-node-noflags", "python-plain": "tm-python-plain", "java-plain": "tm-java-plain", "dotnet-plain": "tm-dotnet-plain", "ruby-plain": "tm-ruby-plain" }
const SELECTED = arg("targets", "go-plain,node-noflags,python-plain,java-plain").split(",")
const MODES = arg("modes", "off,prioby,prioby-all").split(",")
const LOAD = [["GET", "/cpu", 15], ["POST", "/memory", 15], ["POST", "/disk", 15], ["GET", "/db", 25], ["GET", "/net", 25]]
for (const t of SELECTED) if (!TARGETS[t]) throw new Error(`unknown target ${t}`)
for (const m of MODES) if (!["off", "agent", "prioby", "prioby-all"].includes(m)) throw new Error(`unknown mode ${m}`)

const docker = (...a) => exec("docker", a, { maxBuffer: 1 << 24 })
async function setMode(mode) {
  if (!mode.startsWith("prioby")) await docker("stop", COLLECTOR).catch(() => {})
  if (mode === "agent") await docker("start", AGENT)
  else await docker("stop", AGENT).catch(() => {}) // none in the install; one of your own would take the CPU samples over
  if (mode.startsWith("prioby")) {
    const on = String(mode === "prioby-all")
    await exec("docker", ["compose", ...COMPOSE, "up", "-d", "--no-deps", "--force-recreate", "prioby"],
      { cwd: root, env: { ...process.env, PRIOBY_LOCK: on, PRIOBY_FILEIO: on, PRIOBY_RUNQ: on, PRIOBY_IN: on, PRIOBY_CHAN: on, PRIOBY_GC: on } })
  }
}
const watched = await existing(docker, [COLLECTOR, AGENT, PARCA]) // the install has no agent
// docker stats of them every 5 s until stop() is called: CPU in % of one core, memory in MiB
function sampler() {
  const got = {}
  let on = true
  const loop = (async () => {
    while (on) {
      const { stdout } = await docker("stats", "--no-stream", "--format", "{{.Name}}\t{{.CPUPerc}}\t{{.MemUsage}}", ...watched).catch(() => ({ stdout: "" }))
      for (const [name, cpu, mem] of stdout.trim().split("\n").filter(Boolean).map((l) => l.split("\t"))) {
        const m = /([\d.]+)\s*(KiB|MiB|GiB)/.exec(mem), mib = m ? Number(m[1]) * { KiB: 1 / 1024, MiB: 1, GiB: 1024 }[m[2]] : 0
        ;(got[name] ??= []).push({ cpu: parseFloat(cpu), mib })
      }
      await sleep(5000)
    }
  })()
  return async () => { on = false; await loop; return got }
}
async function load(container) {
  const { stdout } = await docker("run", "--rm", "--cpus", "2", "--network", "toolmatrix", "-v", `${here}:/lg:ro`, "node:24-slim",
    "node", "/lg/loadgen.mjs", `http://${container}:8080`, String(SECONDS), "8", JSON.stringify(LOAD))
  const r = JSON.parse(stdout.trim().split("\n").at(-1))
  const calls = Object.values(r.counts).reduce((a, b) => a + b, 0), errors = Object.values(r.errors).reduce((a, b) => a + b, 0)
  const took = (r.endedAt - r.startedAt) / 1000
  return { rps: calls / took, took, errors, ...r.latencyMs }
}

const host = await measuredOn(docker, COLLECTOR), runs = [], leftOut = []
console.log(JSON.stringify(host))
try {
  for (const t of SELECTED) await docker("update", "--cpus", CPUS, TARGETS[t])
  for (let r = 0; r < ROUNDS; r++) {
    for (const mode of [...MODES.slice(r % MODES.length), ...MODES.slice(0, r % MODES.length)]) {
      await setMode(mode)
      await sleep(WARM * 1000)
      for (const t of SELECTED) {
        const stop = sampler(), res = await load(TARGETS[t]), stats = await stop()
        if (tooLong(res.took, SECONDS)) {
          leftOut.push(`round ${r + 1} ${mode} ${t}: ${res.took.toFixed(1)} s of load instead of ${SECONDS}`)
          console.log(`left out: ${leftOut.at(-1)}`)
          continue
        }
        runs.push({ round: r + 1, mode, target: t, ...res, stats })
        console.log(`round ${r + 1} ${mode.padEnd(10)} ${t.padEnd(13)} ${res.rps.toFixed(1)} req/s  p50 ${res.p50} ms  p99 ${res.p99} ms  errors ${res.errors}`)
      }
    }
  }
} finally {
  await setMode("prioby").catch((e) => console.error("could not restore the collector:", e.message))
  for (const t of SELECTED) await docker("update", "--cpus", "0", TARGETS[t]).catch(() => {})
}

// --- summary: medians over rounds, change against no profiler ---
const out = ["| App | Mode | req/s | p50 ms | p99 ms |", "|---|---|---|---|---|"]
for (const t of SELECTED) {
  const of = (m) => runs.filter((x) => x.target === t && x.mode === m), base = { rps: median(of("off").map((x) => x.rps)), p50: median(of("off").map((x) => x.p50)), p99: median(of("off").map((x) => x.p99)) }
  for (const m of MODES) {
    if (!of(m).length) { out.push(`| ${t} | ${m} | every round was left out | | |`); continue }
    const rps = median(of(m).map((x) => x.rps)), p50 = median(of(m).map((x) => x.p50)), p99 = median(of(m).map((x) => x.p99))
    out.push(`| ${t} | ${m} | ${rps?.toFixed(1)} ${m === "off" ? "" : pct(rps, base.rps)} | ${p50} ${m === "off" ? "" : pct(p50, base.p50)} | ${p99} ${m === "off" ? "" : pct(p99, base.p99)} |`)
  }
}
out.push("", "| Mode | Container | CPU % of one core (median, max) | Memory MiB (median) |", "|---|---|---|---|")
for (const m of MODES) for (const c of [COLLECTOR, AGENT, PARCA]) {
  const s = runs.filter((x) => x.mode === m).flatMap((x) => x.stats[c] ?? [])
  if (s.length) out.push(`| ${m} | ${c} | ${median(s.map((x) => x.cpu))?.toFixed(1)}, ${Math.max(...s.map((x) => x.cpu)).toFixed(1)} | ${median(s.map((x) => x.mib))?.toFixed(0)} |`)
}
console.log("\n" + out.join("\n"))
const file = join(here, "results", `overhead-${new Date().toISOString().replace(/[:.]/g, "-")}.json`)
writeFileSync(file, JSON.stringify({ host, seconds: SECONDS, rounds: ROUNDS, cpus: CPUS, load: LOAD, runs, leftOut, summary: out }, null, 2))
console.log(`\n${file}`)
