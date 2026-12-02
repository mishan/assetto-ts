import { readFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { expect, it } from "vitest"

const packages = resolve(dirname(fileURLToPath(import.meta.url)), "../..")
// Where each package import leads, as the browser's bundle would follow it.
const entries: Record<string, string> = {
  "ac-cardata/core": join(packages, "ac-cardata/src/core.ts"),
  "ac-ai-line": join(packages, "ac-ai-line/src/index.ts"),
}

/** Node's own names, which a browser bundle has no definition for. */
const NODE_ONLY = /\b(Buffer|process|NodeJS|require|__dirname|global)\b|\bimport\s*\(/

/** Every module a file reaches through its imports, and each import or name that can't run in a browser. */
function reach(file: string, seen = new Set<string>(), bad: string[] = []) {
  if (seen.has(file)) return bad
  seen.add(file)
  const where = file.slice(packages.length + 1)
  const source = readFileSync(file, "utf8")
  const code = source.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "")
  const used = NODE_ONLY.exec(code)
  if (used) bad.push(`${where} uses ${used[0]}`)
  for (const [, spec] of code.matchAll(/^(?:import|export)\s+(?:[^;]*?\sfrom\s+)?"([^"]+)"/gms)) {
    if (spec!.startsWith(".")) reach(join(dirname(file), spec!.replace(/\.js$/, ".ts")), seen, bad)
    else if (entries[spec!]) reach(entries[spec!]!, seen, bad)
    else bad.push(`${where} imports ${spec}`)
  }
  return bad
}

it.each([
  ["ac-cardata/src/core.ts", "ac-cardata/src/core.ts"],
  ["ac-ai-line/src/index.ts", "ac-ai-line/src/ai-line.ts"],
  ["ac-lapsim/src/core.ts", "ac-cardata/src/core.ts"],
])("reaches nothing from %s that a browser lacks", (entry, reached) => {
  const seen = new Set<string>()
  expect(reach(join(packages, entry), seen)).toEqual([])
  expect(seen).toContain(join(packages, reached))
})
