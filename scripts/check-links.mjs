#!/usr/bin/env node
// The repo's Markdown and HTML files: every relative link points at a file that exists and at a heading in it, and no command
// ends in a comment. A Mac's zsh knows no comments when one types: "#" and the words after it go to the command.
// usage: node scripts/check-links.mjs   (exit 1 and a list of what is wrong)
import { execFileSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"

const root = resolve(dirname(new URL(import.meta.url).pathname), "..")
const files = execFileSync("git", ["ls-files", "*.md", "*.html"], { cwd: root, encoding: "utf8" }).split("\n")
  .filter((f) => f && !/^(upstream|third_party|licenses)\//.test(f) && !f.includes("/results/") && !f.startsWith(".github/ISSUE_TEMPLATE"))
const bad = []
const anchors = {} // file -> its headings' names as GitHub makes them, and the ids in its HTML
const anchorsOf = (path) => (anchors[path] ??= (() => {
  const text = readFileSync(path, "utf8").replace(/```[\s\S]*?```/g, ""), seen = {}
  const of = (h) => {
    const s = h.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").trim().toLowerCase().replace(/[^\p{L}\p{N} _-]/gu, "").replaceAll(" ", "-")
    const n = (seen[s] = (seen[s] ?? -1) + 1)
    return n ? `${s}-${n}` : s
  }
  return new Set([...[...text.matchAll(/^#{1,6} (.+)$/gm)].map((m) => of(m[1])), ...[...text.matchAll(/(?:id|name)="([^"]+)"/g)].map((m) => m[1])])
})())
for (const f of files) {
  const all = readFileSync(join(root, f), "utf8")
  if (f.endsWith(".md") && !f.startsWith("docs/project/")) {
    for (const [, block] of all.matchAll(/^ *```(?:sh|bash|shell)\n([\s\S]*?)```/gm)) {
      const typed = block.replace(/<<-?\s*'?(\w+)'?[^\n]*\n[\s\S]*?\n\s*\1\b/g, "") // what a here-document holds goes to a file
      for (const l of typed.split("\n")) if (/(^|\s)#\s/.test(l)) bad.push(`${f}: a comment in a command: ${l.trim()}`)
    }
  }
  const text = all.replace(/```[\s\S]*?```/g, "") // links inside code blocks are examples
  const links = [...text.matchAll(/\]\(([^)\s]+)\)/g), ...text.matchAll(/(?:href|src)="([^"]+)"/g)].map((m) => m[1])
  for (const l of links) {
    if (/^([a-z]+:|\/\/|mailto:)/i.test(l) || l.includes("${")) continue
    const path = decodeURIComponent(l.split("#")[0].split("?")[0]), to = path ? join(root, dirname(f), path) : join(root, f), at = l.split("#")[1]
    if (!existsSync(to)) bad.push(`${f}: ${l}`)
    else if (at && /\.(md|html)$/.test(to) && !(at.startsWith("/") && f.endsWith(".html")) && !anchorsOf(to).has(at)) bad.push(`${f}: ${l}: no such heading`)
  }
}
if (bad.length) { console.error(`wrong:\n  ${bad.join("\n  ")}`); process.exit(1) }
console.log(`links ok in ${files.length} files`)
