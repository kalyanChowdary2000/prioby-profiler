// For the tests: Parca's HTTP API over profiles in memory, as v0.30.1 answers it. What has no series gets Parca's own web
// page with a 200, and a merge keeps the labels it is grouped by.
import { gzipSync } from "node:zlib"

// minimal protobuf encoder
export const varint = (n) => { const b = []; do { let x = n % 128; n = Math.floor(n / 128); if (n) x |= 128; b.push(x) } while (n); return b }
export const field = (f, v) => typeof v === "number" ? [...varint(f * 8), ...varint(v)] : [...varint(f * 8 + 2), ...varint(v.length), ...v]
export const msg = (...fs) => fs.flat(), packed = (xs) => xs.flatMap(varint), str = (s) => [...Buffer.from(s)]
export const sample = (locs, v, labels = []) => field(2, msg(field(1, packed(locs)), field(2, packed([v])), ...labels.map(([k, x]) => field(3, msg(field(1, k), field(2, x))))))
// a profile from stacks written root first: [[[name, file, line], ...], value, labels]; a frame [address] has no name
export function profileOf(stacks) {
  const strs = [""], ids = new Map([["", 0]]), id = (x) => { if (!ids.has(x)) ids.set(x, strs.push(x) - 1); return ids.get(x) }, out = [], locs = new Map()
  const loc = (frame) => {
    const k = JSON.stringify(frame), [name, file = "", line = 0] = frame, l = locs.size + 1
    if (locs.has(k)) return locs.get(k)
    locs.set(k, l)
    if (typeof name === "number") out.push(field(4, msg(field(1, l), field(3, name))))
    else out.push(field(5, msg(field(1, l), field(2, id(name)), ...(file ? [field(4, id(file))] : []))), field(4, msg(field(1, l), field(4, msg(field(1, l), field(2, line))))))
    return l
  }
  for (const [stack, v, labels = {}] of stacks) out.push(sample(stack.map(loc).reverse(), Math.round(v), Object.entries(labels).map(([k, x]) => [id(k), id(x)])))
  return Buffer.from(msg(...out, ...strs.map((x) => field(6, str(x)))))
}

const WINDOW = 1e4, SAMPLE_NS = 1e9 / 19
const TYPES = { net: "net_wait", fsync: "fsync_wait", async: "async_wait", lock: "lock_wait", in: "request_time" }
const typesOf = (kind) => { const count = kind === "in" ? "requests" : "calls"; return [`prioby_${kind}:${TYPES[kind]}:nanoseconds:${count}:count:delta`, `prioby_${kind}:${count}:count:${count}:count:delta`] }
const holds = (labels, [, k, op, v]) => {
  const x = v.replace(/\\(.)/g, "$1"), fits = () => new RegExp(x.replace("(?i)", ""), x.startsWith("(?i)") ? "i" : "").test(labels[k] ?? "")
  return op === "=~" ? k in labels && fits() : op === "!~" ? !fits() : ((labels[k] ?? "") === x) === (op === "=")
}
export class FakeParca {
  data = [] // { type, labels, t, stacks }
  put(type, labels, t, stacks) { this.data.push({ type, labels, t, stacks }) }
  // n windows of one container from a time on. cpu: [stack, samples]; net, fsync, async, lock, in: [stack, calls, ms per
  // call, labels]; all of them per window, with a small wobble so that no two parts are equal
  side({ from, n = 60, labels = {}, collector = "v1.2.1", cpu = [], ...kinds }) {
    const own = { container: "shop", container_id: "c1", node: "n1", ...labels }, { version, ...rest } = own
    for (let i = 0; i < n; i++) {
      const t = from + i * WINDOW + 1, wobble = 1 + 0.05 * Math.sin(i * 2.4)
      if (cpu.length) this.put("parca_agent:samples:count:cpu:nanoseconds:delta", own, t, cpu.map(([stack, c]) => [stack, c * wobble * SAMPLE_NS]))
      for (const [kind, list] of Object.entries(kinds)) for (const [stack, c, ms, more] of list) {
        const calls = Math.max(1, Math.round(c * wobble)), l = { ...rest, ...(kind === "async" ? { sdk_version: "1.2.1" } : { prioby_version: collector }), ...(kind === "net" ? { proto: "tcp", dport: "5432" } : {}), ...more }
        typesOf(kind).forEach((type, j) => this.put(type, l, t, [[stack, j ? calls : calls * ms * 1e6 * (1 + 0.05 * Math.cos(i * 1.7))]]))
      }
    }
    return this
  }
  pick(query, from, to) {
    const [, type, sel] = /^([^{]+)\{(.*)\}$/s.exec(query), ms = [...sel.matchAll(/(\w+)(=~|!~|!=|=)"((?:[^"\\]|\\.)*)"/g)]
    return this.data.filter((x) => x.type === type && x.t >= Date.parse(from) && x.t <= Date.parse(to) && ms.every((m) => holds(x.labels, m)))
  }
  // [status, headers, body] of a request
  answer(url) {
    const q = url.searchParams, path = url.pathname.slice("/api/profiles/".length), [start, end] = path === "query" ? ["merge.start", "merge.end"] : ["start", "end"]
    if (path !== "types" && Date.parse(q.get(start)) > Date.parse(q.get(end))) return [400, { "content-type": "application/json" }, '{"code":3,"message":"end: start timestamp must be before end.","details":[]}']
    const keep = (labels, names) => Object.fromEntries(names.filter((k) => labels[k] != null).map((k) => [k, labels[k]]))
    let out = null
    if (path === "types") out = { types: [...new Set(this.data.map((x) => x.type))].map((t) => { const [name, sampleType, sampleUnit, periodType, periodUnit, delta] = t.split(":"); return { name, sampleType, sampleUnit, periodType, periodUnit, delta: delta === "delta" } }) }
    if (path === "labels") out = { labelNames: [...new Set(this.data.flatMap((x) => Object.keys(x.labels)))].sort() }
    if (path === "query_range") {
      const by = new Map(), step = parseInt(q.get("step")) * 1e3
      for (const x of this.pick(q.get("query"), q.get("start"), q.get("end"))) {
        const labels = keep(x.labels, q.getAll("sumBy")), k = JSON.stringify(labels), t = Math.floor(x.t / step) * step, s = by.get(k) ?? { labels, at: new Map() }
        by.set(k, s); s.at.set(t, (s.at.get(t) ?? 0) + x.stacks.reduce((sum, [, v]) => sum + v, 0))
      }
      if (by.size) out = { series: [...by.values()].map(({ labels, at }) => ({ labelset: { labels: Object.entries(labels).map(([name, value]) => ({ name, value })) }, samples: [...at].map(([t, v]) => ({ timestamp: new Date(t).toISOString(), value: String(Math.round(v)) })) })) }
    }
    if (path === "query") out = { pprof: gzipSync(profileOf(this.pick(q.get("merge.query"), q.get("merge.start"), q.get("merge.end")).flatMap((x) => x.stacks.map(([stack, v]) => [stack, v, keep(x.labels, q.getAll("groupBy.fields").map((f) => f.replace("labels.", "")))])))).toString("base64") }
    return [200, { "content-type": out ? "application/json" : "text/html", "grpc-metadata-content-type": "application/grpc" }, out ? JSON.stringify(out) : "<!DOCTYPE html><title>Parca</title>"]
  }
}
