import { parseIni } from "ac-cardata/core"
import { describe, expect, it } from "vitest"

import { carFromFiles } from "../src/car.js"
import { fileValues, mergeSetup, plan } from "../src/plan.js"
import { trackFromLine } from "../src/track.js"
import { CAR } from "./support/car-files.js"
import { circle } from "./support/fast-lane.js"

describe("a setup file's values", () => {
  it("names each by the key setup files use, not setup.ini's section", () => {
    expect(
      fileValues({
        values: {
          GEAR_1: 2,
          GEAR_6: 12,
          FINAL_GEAR_RATIO: 11,
          FRONT_BIAS: 78,
          WING_1: 4,
          FUEL: 34,
        },
        gearSet: 2,
      }),
    ).toEqual({
      // A setup file counts gears from reverse: first gear is INTERNAL_GEAR_2.
      INTERNAL_GEAR_2: 2,
      INTERNAL_GEAR_7: 12,
      FINAL_RATIO: 11,
      FRONT_BIAS: 78,
      WING_1: 4,
      FUEL: 34,
      GEARSET: 2,
    })
  })

  it("names the gear set chosen as setup.ini numbers it, though a set before it was left out", () => {
    const setup = [
      "[GEARS]\nUSE_GEARSET=1",
      // Two gears on a three-gear car: left out, so the sets read are 1 and 2.
      "[GEAR_SET_0]\nGEAR_1=3\nGEAR_2=2",
      "[GEAR_SET_1]\nNAME=Short\nGEAR_1=3.5\nGEAR_2=2.4\nGEAR_3=1.7",
      "[GEAR_SET_2]\nNAME=Long\nGEAR_1=2.9\nGEAR_2=1.8\nGEAR_3=1.238",
    ].join("\n")
    const files = new Map(
      Object.entries({ ...CAR, "setup.ini": setup }).map(([k, v]) => [k, Buffer.from(v, "latin1")]),
    )
    const car = carFromFiles("touring", files)
    const p = plan(car, trackFromLine(circle(150, "left")), "circle")
    const chosen =
      car.gears.kind === "sets" ? car.gears.sets.find((s) => s.setting === p.gearSet) : undefined
    expect(chosen?.ratios).toEqual(p.ratios.gears)
    expect(fileValues(p).GEARSET).toBe(chosen?.setting)
    expect([1, 2]).toContain(p.gearSet)
  })

  it("sets no gear set for a car that doesn't choose one", () => {
    expect(fileValues({ values: { FRONT_BIAS: 60 } })).toEqual({ FRONT_BIAS: 60 })
  })
})

describe("a setup written over the driver's own", () => {
  // As the game saves one: every setting, CRLF.
  const base = [
    "[ARB_FRONT]",
    "VALUE=12000",
    "",
    "[FRONT_BIAS]",
    "VALUE=63",
    "",
    "[INTERNAL_GEAR_2]",
    "VALUE=0",
    "",
    "[CAR]",
    "MODEL=ac_legends_gt_911rsr_74",
    "",
    "[__EXT_PATCH]",
    "VERSION=0.2.5",
    "",
  ].join("\r\n")

  it("changes only the values given, adding any the base lacks, and keeps the rest byte for byte", () => {
    const merged = mergeSetup(base, { FRONT_BIAS: 70, INTERNAL_GEAR_2: 3, FINAL_RATIO: 2 })
    expect(merged).toBe(
      base
        .replace("VALUE=63", "VALUE=70")
        .replace("[INTERNAL_GEAR_2]\r\nVALUE=0", "[INTERNAL_GEAR_2]\r\nVALUE=3") +
        "[FINAL_RATIO]\r\nVALUE=2\r\n",
    )
  })

  it.each([
    // No VALUE line, first or last.
    ["[FRONT_BIAS]\n[CAR]\nMODEL=x\n", "[FRONT_BIAS]\nVALUE=70\n[CAR]\nMODEL=x\n"],
    ["[CAR]\nMODEL=x\n[FRONT_BIAS]", "[CAR]\nMODEL=x\n[FRONT_BIAS]\nVALUE=70"],
    // Listed twice: the game reads the last, so both change.
    [
      "[FRONT_BIAS]\nVALUE=1\n[CAR]\nMODEL=x\n[FRONT_BIAS]\nVALUE=9\nVALUE=8\n",
      "[FRONT_BIAS]\nVALUE=70\n[CAR]\nMODEL=x\n[FRONT_BIAS]\nVALUE=70\nVALUE=70\n",
    ],
    // A comment after a header, and on the line changed, which it keeps.
    [
      "[CAR] ; mine\nMODEL=x\n[FRONT_BIAS] // brakes\n  value = 1 ; was 1\n",
      "[CAR] ; mine\nMODEL=x\n[FRONT_BIAS] // brakes\n  value = 70 ; was 1\n",
    ],
    // A VALUE line added under a header ending CR: the header keeps its CR.
    ["[CAR]\nMODEL=x\n[FRONT_BIAS]\r; keep\r", "[CAR]\nMODEL=x\n[FRONT_BIAS]\rVALUE=70\n; keep\r"],
    // Names in another case; mixed and CR-only line endings, each kept.
    ["[car]\r\nMODEL=x\n[front_bias]\rVALUE=1\r", "[car]\r\nMODEL=x\n[front_bias]\rVALUE=70\r"],
  ])("sets FRONT_BIAS in %j as the game would read it", (base, merged) => {
    expect(mergeSetup(base, { FRONT_BIAS: 70 })).toBe(merged)
  })

  it.each([
    ["", { FRONT_BIAS: 70 }, /no \[CAR\] section/],
    ["[FRONT_BIAS]\nVALUE=63\n", { FRONT_BIAS: 70 }, /no \[CAR\] section/],
    ["[CAR]\nMODEL=x\n", { FUEL: Number.NaN }, /can't hold FUEL = NaN/],
    ["[CAR]\nMODEL=x\n", { FUEL: Number.POSITIVE_INFINITY }, /can't hold FUEL = Infinity/],
  ])("refuses to write over %j", (base, values, message) => {
    expect(() => mergeSetup(base, values)).toThrow(message)
  })

  it("reads a VALUE line with a long run of spaces inside quickly, as a base from anyone's disk may hold", () => {
    // A value read by a backtracking regex took 5 s on 80,000 spaces, growing as their square.
    const base = `[CAR]\nMODEL=x\n[FUEL]\nvalue=a${" ".repeat(50_000)}b ; mine\n`
    const t0 = performance.now()
    const merged = mergeSetup(base, { FUEL: 30 })
    expect(performance.now() - t0).toBeLessThan(500)
    expect(merged).toBe("[CAR]\nMODEL=x\n[FUEL]\nvalue=30 ; mine\n")
  })

  it("writes a value a sum of steps left float noise on as the step meant it", () => {
    expect(mergeSetup("[CAR]\nMODEL=x\n", { FUEL: 1 + 23 * 0.1 })).toBe(
      "[CAR]\nMODEL=x\n[FUEL]\nVALUE=3.3\n",
    )
  })

  it("keeps every setting of any base, with the given values over them, and every other line as it was", () => {
    let seed = 7
    const r = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648
      return seed / 2147483648
    }
    const pick = <T>(xs: readonly T[]) => xs[Math.floor(r() * xs.length)]!
    const keys = [
      "ARB_FRONT",
      "FRONT_BIAS",
      "FUEL",
      "INTERNAL_GEAR_2",
      "FINAL_RATIO",
      "WING_1",
      "TYRES",
    ]
    for (let run = 0; run < 2000; run++) {
      // A messy base: repeats, comments, a header or VALUE line odd in every way the reader allows.
      const lines: string[] = []
      for (const key of keys.filter(() => r() < 0.6).flatMap((k) => (r() < 0.15 ? [k, k] : [k]))) {
        lines.push(`${r() < 0.2 ? " " : ""}[${key}]${pick(["", " ; c", " // c"])}`)
        if (r() < 0.85)
          lines.push(
            `${pick(["VALUE", "value", "  VALUE "])}=${Math.floor(r() * 100)}${pick(["", " ; c"])}`,
          )
        if (r() < 0.2) lines.push(pick(["", "; a note", "OTHER=1"]))
      }
      lines.splice(Math.floor(r() * (lines.length + 1)), 0, "[CAR]", "MODEL=x")
      const text = lines
        .map((l) => l + pick(["\r\n", "\n", "\r"]))
        .join("")
        .slice(0, r() < 0.3 ? -1 : undefined)
      const given = Object.fromEntries(
        keys.filter(() => r() < 0.4).map((k) => [k, Math.floor(r() * 100)]),
      )
      const merged = mergeSetup(text, given)
      // As the game reads both, each setting is the given value or the base's.
      const read = (t: string) =>
        new Map(
          [...parseIni(t.replace(/\r\n?/g, "\n"))].map(([section, entries]) => [
            section.toUpperCase(),
            new Map([...entries].map(([k, v]) => [k.toUpperCase(), v])),
          ]),
        )
      const before = read(text)
      const after = read(merged)
      for (const [section, entries] of before)
        for (const [key, value] of entries)
          expect(after.get(section)?.get(key), JSON.stringify({ text, given })).toBe(
            key === "VALUE" && section in given ? String(given[section]) : value,
          )
      for (const [section, value] of Object.entries(given))
        expect(after.get(section)?.get("VALUE")).toBe(String(value))
      // Every line but a given section's VALUE is byte for byte as it was, its
      // ending included; all that's new is VALUE lines, and headers at the end.
      const kept = (t: string) => {
        let current: string | undefined
        return t
          .split(/(?<=\r\n|\n|\r(?!\n))/)
          .filter((line) => {
            const head = /^\s*\[([^\]]+)\]/.exec(line)
            if (head) current = head[1]!.trim()
            return !(current !== undefined && current in given && /^\s*value\s*=/i.test(line))
          })
          .join("")
      }
      const old = kept(text)
      const now = kept(merged)
      expect(now.startsWith(old), JSON.stringify({ text, given })).toBe(true)
      expect(now.slice(old.length)).toMatch(/^(\r\n|\n|\r)?(\[[A-Z_0-9]+\](\r\n|\n|\r))*$/)
    }
  })
})
