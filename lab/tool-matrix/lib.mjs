// Pure helpers of the tool-matrix scripts (fw-judge, overhead, sampling-rate), kept here so lib.test.mjs can test them.

// function names compared without case and punctuation ("list_products" = "listProducts")
export const norm = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, "")
// a camelCase name in the app's own style: snake, pascal or (else) as is
export const spell = (name, style) => style === "snake" ? name.replace(/[A-Z]/g, (c) => "_" + c.toLowerCase()) : style === "pascal" ? name[0].toUpperCase() + name.slice(1) : name

// waits: >= 10% of the true time = found (y), >= 1% = partly (p)
export const verdict = (ratio) => (ratio >= 0.1 ? "y" : ratio >= 0.01 ? "p" : "n")
// CPU and memory: share of the profile, found at >= found, partly above partly
export const shareVerdict = (s, found, partly) => (s >= found ? "y" : s > partly ? "p" : "n")

// Value through `fn`, minus names that contain it ("listProducts" also matches "listProductsSync").
// total(query, win, contains) is the profile total, filtered to stacks with a function containing `contains`.
export async function through(total, query, win, fn, all) {
  let v = await total(query, win, fn)
  for (const o of all) if (o !== fn && o.includes(fn)) v -= await total(query, win, o)
  return Math.max(0, v)
}

// overhead.mjs: median ignoring nulls (upper middle on even counts), and the change against a base as "+1.2%"
export const median = (v) => { const s = v.filter((x) => x != null).sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)] : null }
export const change = (x, base) => (base ? `${x >= base ? "+" : ""}${(100 * (x - base) / base).toFixed(1)}%` : "")

// sampling-rate.mjs: docker stats fields ("12.5%", "1.5GiB") and a series summary
export const percent = (s) => Number(s.replace("%", ""))
export const mib = (s) => { const [v, u] = [parseFloat(s), s.replace(/[\d.]/g, "")]; return u.startsWith("GiB") ? v * 1024 : u.startsWith("KiB") ? v / 1024 : v }
export const stat = (xs) => { const s = [...xs].sort((a, b) => a - b); return { median: s[Math.floor(s.length / 2)] ?? 0, mean: s.reduce((a, b) => a + b, 0) / (s.length || 1), max: s.at(-1) ?? 0 } }
