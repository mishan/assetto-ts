import { parseIni } from "ac-cardata/core"
import { describe, expect, it } from "vitest"

import { fileValues, mergeSetup } from "../src/plan.js"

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
    ["[FRONT_BIAS]\n[FUEL]\nVALUE=10\n", "[FRONT_BIAS]\nVALUE=70\n[FUEL]\nVALUE=10\n"],
    ["[FUEL]\nVALUE=10\n[FRONT_BIAS]\n", "[FUEL]\nVALUE=10\n[FRONT_BIAS]\nVALUE=70\n"],
  ])(
    "gives a section the base names without a value its value, under its own header: %j",
    (base, merged) => {
      expect(mergeSetup(base, { FRONT_BIAS: 70 })).toBe(merged)
    },
  )

  it("keeps every setting of any base, with the given values over them", () => {
    let seed = 7
    const r = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648
      return seed / 2147483648
    }
    const keys = [
      "ARB_FRONT",
      "FRONT_BIAS",
      "FUEL",
      "INTERNAL_GEAR_2",
      "FINAL_RATIO",
      "WING_1",
      "TYRES",
    ]
    for (let run = 0; run < 500; run++) {
      const eol = r() < 0.5 ? "\r\n" : "\n"
      const own = keys.filter(() => r() < 0.6)
      const text = `${[...own.map((k) => `[${k}]${eol}VALUE=${Math.floor(r() * 100)}`), `[CAR]${eol}MODEL=x`].join(eol + eol)}${r() < 0.5 ? eol : ""}`
      const given = Object.fromEntries(
        keys.filter(() => r() < 0.4).map((k) => [k, Math.floor(r() * 100)]),
      )
      const before = parseIni(text)
      const after = parseIni(mergeSetup(text, given))
      for (const [section, entries] of before)
        for (const [key, value] of entries)
          expect(after.get(section)?.get(key)).toBe(
            key === "VALUE" && section in given ? String(given[section]) : value,
          )
      for (const [section, value] of Object.entries(given))
        expect(after.get(section)?.get("VALUE")).toBe(String(value))
    }
  })
})
