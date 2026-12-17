#!/usr/bin/env node
// Every relative link in the repo's Markdown and HTML files points at a file that exists (anchors not checked).
// usage: node scripts/check-links.mjs   (exit 1 and a list when a link is broken)
import { execFileSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"

const root = resolve(dirname(new URL(import.meta.url).pathname), "..")
const files = execFileSync("git", ["ls-files", "*.md", "*.html"], { cwd: root, encoding: "utf8" }).split("\n")
  .filter((f) => f && !/^(upstream|third_party|licenses)\//.test(f) && !f.includes("/results/") && !f.startsWith(".github/ISSUE_TEMPLATE"))
const bad = []
for (const f of files) {
  const text = readFileSync(join(root, f), "utf8").replace(/```[\s\S]*?```/g, "") // links inside code blocks are examples
  const links = [...text.matchAll(/\]\(([^)\s]+)\)/g), ...text.matchAll(/(?:href|src)="([^"]+)"/g)].map((m) => m[1])
  for (const l of links) {
    if (/^([a-z]+:|#|\/\/|mailto:)/i.test(l) || l.includes("${")) continue
    const path = decodeURIComponent(l.split("#")[0].split("?")[0])
    if (path && !existsSync(join(root, dirname(f), path))) bad.push(`${f}: ${l}`)
  }
}
if (bad.length) { console.error(`broken links:\n  ${bad.join("\n  ")}`); process.exit(1) }
console.log(`links ok in ${files.length} files`)
