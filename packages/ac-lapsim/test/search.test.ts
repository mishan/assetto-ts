import { describe, expect, it } from "vitest"

import type { Car, RatioSetting } from "../src/car.js"
import { pick } from "../src/pick.js"
import { optimize } from "../src/search.js"
import { type Setup, simulate } from "../src/sim.js"
import type { LapTrack } from "../src/track.js"
import { car, flat, track } from "./support/car.js"

const setting = (name: string, ratios: number[], own: number): RatioSetting => ({
  setting: name,
  choices: ratios.map((ratio) => ({ label: "", ratio })),
  own,
  default: ratios.indexOf(own),
  snapped: false,
})

/** Three gears and a final to choose from, a heavy-drag body so the right top gear isn't simply the tallest. */
const box = (o: Partial<Car> = {}) =>
  car({
    gears: {
      kind: "each",
      gears: [
        setting("GEAR_1", [3, 2.8], 3),
        setting("GEAR_2", [2, 1.8], 2),
        setting("GEAR_3", [1.4, 1.2, 1, 0.9], 1.2),
      ],
    },
    final: setting("FINAL_GEAR_RATIO", [4.5, 4, 3.5], 4),
    engine: {
      torque: { x: [0, 10000], y: [200, 200] },
      limiter: 9000,
      idle: 0,
      inertia: 0,
      turbos: [],
    },
    ...o,
  })

/** Nothing to slow for: the lap is all top gear and top speed. */
const oval = track(Array.from({ length: 2000 }, () => ({ ...flat, curvature: 1 / 2000 })))
/** A hairpin and a long straight: every gear has its turn. */
const hairpinThen = track([
  ...Array(16).fill({ ...flat, curvature: 1 / 10 }),
  ...Array(300).fill(flat),
])

function exhaustive(c: Car, t: LapTrack): number {
  if (c.gears.kind !== "each") throw new Error("per-gear only")
  let best = Number.POSITIVE_INFINITY
  const [g1, g2, g3] = c.gears.gears.map((g) => g.choices.map((x) => x.ratio))
  for (const a of g1!)
    for (const b of g2!)
      for (const d of g3!)
        for (const f of c.final.choices.map((x) => x.ratio))
          if (a > b && b > d)
            best = Math.min(best, simulate(c, { gears: [a, b, d], final: f }, t).time)
  return best
}

describe("searching a car's gearing", () => {
  it.each([
    ["an oval taken flat out", oval],
    ["a hairpin and a straight", hairpinThen],
  ])("finds as fast a lap as trying every legal gearbox, on %s", (_, t) => {
    const c = box()
    const found = optimize(c, t)
    expect(found.lap.time).toBeLessThanOrEqual(exhaustive(c, t) + 0.01)
    expect(found.lap.time).toBeLessThanOrEqual(found.baseline.time)
    const [a, b, d] = found.setup.gears
    expect(a! > b! && b! > d!).toBe(true)
  })

  it("names each setting it searched by its setup.ini section, with the index of its choice", () => {
    const found = optimize(box(), hairpinThen)
    for (const [name, index] of Object.entries(found.values)) {
      const s = [...(box().gears as { gears: RatioSetting[] }).gears, box().final].find(
        (x) => x.setting === name,
      )!
      expect(found.setup.gears.concat(found.setup.final)).toContain(s.choices[index]!.ratio)
    }
  })

  it("leaves a gear the lap never uses where it is, and doesn't name it", () => {
    const found = optimize(box(), oval)
    expect(Object.keys(found.values).sort()).toEqual(["FINAL_GEAR_RATIO", "GEAR_3"])
    expect(found.setup.gears.slice(0, 2)).toEqual([3, 2])
  })

  it("keeps the car's own choice when another is no faster than a hundredth", () => {
    // One either side of the car's own, a hair longer and a hair shorter: one is faster, by less than a hundredth.
    const c = box({ final: setting("FINAL_GEAR_RATIO", [3.99999, 4, 4.00001], 4) })
    expect(optimize(c, hairpinThen).values.FINAL_GEAR_RATIO).toBe(1)
  })

  it("never chooses a gearbox whose gears don't fall from first to top", () => {
    // The fastest top ratio here, 3.5, is only had with a third gear shorter than second.
    const c = box({
      gears: {
        kind: "each",
        gears: [
          setting("GEAR_1", [3, 2.8], 3),
          setting("GEAR_2", [2, 1.8], 2),
          setting("GEAR_3", [2.5, 1.4, 1.2, 0.9], 1.2),
        ],
      },
      final: setting("FINAL_GEAR_RATIO", [1.4, 4.5, 4, 3.5], 4),
    })
    const [a, b, d] = optimize(c, oval).setup.gears
    expect(a! > b! && b! > d!).toBe(true)
  })

  it("starts from a gearbox that falls, when the choices nearest the car's own don't", () => {
    // The car's own third, 2.3, is nearest 2.5: above its second.
    const c = box({
      gears: {
        kind: "each",
        gears: [
          setting("GEAR_1", [3, 2.8], 3),
          setting("GEAR_2", [2, 1.8], 2),
          { ...setting("GEAR_3", [2.5, 1.4, 1.2, 1], 2.5), own: 2.3, snapped: true },
        ],
      },
    })
    const found = optimize(c, hairpinThen)
    const [a, b, d] = found.setup.gears
    expect(a! > b! && b! > d!).toBe(true)
    expect(found.assumptions).toContain(
      "the choices nearest the car's own gearing don't fall gear to gear; started from ones that do",
    )
    // Against the car's own third as it is, though it doesn't fall below second.
    expect(found.worth.GEAR_3).toBeCloseTo(
      simulate(
        c,
        { ...found.setup, gears: found.setup.gears.map((g, i) => (i === 2 ? 2.3 : g)) },
        hairpinThen,
      ).time - found.lap.time,
      9,
    )
  })

  it("starts from a gearbox that falls even when it means a gear above the car's own", () => {
    // The car's own first, 2.1, is nearest 1.9, under second's only choice; 2.4 falls.
    const c = box({
      gears: {
        kind: "each",
        gears: [
          { ...setting("GEAR_1", [1.9, 2.4], 1.9), own: 2.1, snapped: true },
          setting("GEAR_2", [2], 2),
        ],
      },
    })
    expect(optimize(c, hairpinThen).setup.gears).toEqual([2.4, 2])
  })

  it("refuses a car none of whose gear choices fall from first to top", () => {
    const c = box({
      gears: { kind: "each", gears: [setting("GEAR_1", [1.9], 1.9), setting("GEAR_2", [2], 2)] },
    })
    expect(() => optimize(c, hairpinThen)).toThrow(/no choice of its gears falls/)
  })

  it("searches a gear only the lap in a tow reaches, when that lap counts", () => {
    // Drag so heavy the car alone never pulls past first's limiter; half the drag gone, it does.
    const heavy = box({
      gears: {
        kind: "each",
        gears: [setting("GEAR_1", [2, 1.9], 2), setting("GEAR_2", [1.2, 1, 0.8], 1)],
      },
      final: setting("FINAL_GEAR_RATIO", [4], 4),
      wings: [{ ...car().wings[0]!, cdGain: 4.5 }],
    })
    const alone = optimize(heavy, oval)
    expect(Object.keys(alone.values)).not.toContain("GEAR_2")
    const towed = optimize(heavy, oval, {
      towCurve: { x: [0, 150], y: [0.5, 0] },
      towGap: 0,
      towWeight: 1,
    })
    expect(Object.keys(towed.values)).toContain("GEAR_2")
  })

  it("gears taller for a lap in a tow, as less drag lets the car run faster", () => {
    const top = (o: Parameters<typeof optimize>[2]) => {
      const { setup } = optimize(box(), oval, o)
      return setup.gears.at(-1)! * setup.final
    }
    const towCurve = { x: [0, 150], y: [0.4, 0] }
    expect(top({ towCurve, towWeight: 1, towGap: 0 })).toBeLessThan(top({}))
  })

  it("chooses among whole gearboxes, for a car whose setup offers sets", () => {
    const c = box({
      gears: {
        kind: "sets",
        sets: [
          { name: "short", ratios: [3, 2, 1.4], setting: 0 },
          { name: "long", ratios: [2.8, 1.8, 1], setting: 1 },
        ],
        own: [3, 2, 1.4],
        default: 0,
        snapped: false,
      },
    })
    const found = optimize(c, oval)
    const each = (set: number[], f: number) => simulate(c, { gears: set, final: f }, oval).time
    const best = Math.min(
      ...[
        [3, 2, 1.4],
        [2.8, 1.8, 1],
      ].flatMap((s) => [4.5, 4, 3.5].map((f) => each(s, f))),
    )
    expect(found.lap.time).toBeLessThanOrEqual(best + 0.01)
    expect(found.gearSet).toBeDefined()
  })

  it("never chooses a gear set that doesn't fall, however fast, and refuses a car with no other", () => {
    // The second set's top gear would be the fastest here, but its first is below its second.
    const sets = (list: number[][]) =>
      box({
        gears: {
          kind: "sets",
          sets: list.map((ratios, i) => ({ name: `${i}`, ratios, setting: i })),
          own: list[0]!,
          default: 0,
          snapped: false,
        },
      })
    expect(
      optimize(
        sets([
          [3, 2, 1.4],
          [2, 3, 0.875],
        ]),
        oval,
      ).gearSet,
    ).toBe(0)
    expect(() => optimize(sets([[2, 3, 0.875]]), oval)).toThrow(/none of its gear sets falls/)
  })
})

describe("naming what the search changed", () => {
  it("names every gear it moves, used or not, so its values give the gearbox it timed", () => {
    // A lap in third at most, whose best third is taller than fourth's own: fourth must move too.
    const c = car({
      shiftUpMs: 126,
      engine: {
        torque: { x: [0, 3000, 6000, 9000], y: [150, 381.24, 300, 200] },
        limiter: 8500,
        idle: 1000,
        inertia: 0.1,
        turbos: [],
      },
      gears: {
        kind: "each",
        gears: [
          setting("GEAR_1", [4, 3.2, 2.4], 2.4),
          setting("GEAR_2", [2.5, 1.5], 1.5),
          setting("GEAR_3", [1.818, 1.576, 1.333, 1.091], 1.333),
          setting("GEAR_4", [1.429, 1.143, 0.857], 1.143),
        ],
      },
      final: setting("FINAL_GEAR_RATIO", [4.5, 4, 3.5], 4),
    })
    const t = track([
      ...Array(24).fill({ ...flat, curvature: 1 / 10.3612 }),
      ...Array(287).fill(flat),
      ...Array(10).fill({ ...flat, curvature: 1 / 81.1994 }),
      ...Array(117).fill(flat),
    ])
    const found = optimize(c, t)
    if (c.gears.kind !== "each") throw new Error("per-gear only")
    const applied = c.gears.gears.map((g) =>
      g.setting && g.setting in found.values ? g.choices[found.values[g.setting]!]!.ratio : g.own,
    )
    expect(applied).toEqual(found.setup.gears)
  })
})

describe("searching a car's brake balance", () => {
  it.each([
    // 60% of the weight at the front and no load transfer: 60% front brakes hardest.
    ["without ABS, the balance that brakes hardest", false, 60],
    ["with ABS, which brakes as hard on any, the car's own", true, 80],
  ])("chooses, %s", (_, abs, percent) => {
    const c = box({
      frontWeight: 0.6,
      cgHeight: 0,
      abs,
      brakes: { maxTorque: 1e5, frontShare: 0.8 },
      ranges: { frontBias: { setting: "FRONT_BIAS", min: 50, max: 90, step: 5 } },
    })
    const found = optimize(c, hairpinThen)
    expect([found.values.FRONT_BIAS, found.setup.frontShare]).toEqual([percent, percent / 100])
  })

  it("keeps, where none brakes harder, the step nearest the car's own share, unrounded", () => {
    // 67.4% between steps of 2: 68 is nearer, though 67.4 rounds to 67, as near 66 as 68.
    const c = box({
      abs: true,
      brakes: { maxTorque: 1e5, frontShare: 0.674 },
      ranges: { frontBias: { setting: "FRONT_BIAS", min: 50, max: 90, step: 2 } },
    })
    expect(optimize(c, hairpinThen).values.FRONT_BIAS).toBe(68)
  })
})

describe("searching a car's wings", () => {
  /** The box car with a rear wing set from 0 to 10 degrees, at 5 of its own: lift to 3, drag to 0.6. */
  const winged = () =>
    box({
      wings: [
        car().wings[0]!,
        {
          ...car().wings[0]!,
          name: "REAR",
          // At the center of gravity, so it loads both axles alike: behind the
          // rear, it lifts the front, and the front then limits every corner.
          position: [0, 0.5, 0],
          angle: 5,
          clGain: 1,
          cdGain: 1,
          cl: { x: [0, 10], y: [0, 3] },
          cd: { x: [0, 10], y: [0, 0.6] },
          setting: { setting: "WING_1", min: 0, max: 10, step: 1 },
        },
      ],
    })
  const bend = track(Array.from({ length: 471 }, () => ({ ...flat, curvature: 1 / 150 })))

  it.each([
    ["none on an oval taken flat out, where only its drag counts", oval, {}, 0],
    [
      "all of it round a long bend its grip holds the car to, on an engine to spare",
      bend,
      { torque: { x: [0, 10000], y: [2000, 2000] } },
      10,
    ],
  ])("sets %s", (_, t, engine, angle) => {
    const c = winged()
    expect(optimize({ ...c, engine: { ...c.engine, ...engine } }, t).values.WING_1).toBe(angle)
  })

  it("gears for the wing it chooses", () => {
    const found = optimize(winged(), oval)
    const fixed = winged()
    fixed.wings[1] = { ...fixed.wings[1]!, angle: found.values.WING_1! }
    delete fixed.wings[1].setting
    const geared = optimize(fixed, oval)
    expect([found.setup.gears, found.setup.final]).toEqual([geared.setup.gears, geared.setup.final])
  })

  it("searches six wings of 31 angles each in seconds, not every combination of them", () => {
    const wing = winged().wings[1]!
    const c = winged()
    c.wings = [
      c.wings[0]!,
      ...Array.from({ length: 6 }, (_, i) => ({
        ...wing,
        cl: { x: [0, 30], y: [0, 1] },
        cd: { x: [0, 30], y: [0, 0.2] },
        setting: { setting: `WING_${i + 1}`, min: 0, max: 30, step: 1 },
      })),
    ]
    const found = optimize(c, bend)
    expect(Object.keys(found.values).filter((k) => k.startsWith("WING_"))).toHaveLength(6)
    // Every combination is 31^6, near 900 million laps: hours. This takes 2 s
    // here and over 5 s on a slow CI runner, so vitest's 5 s default is too tight.
  }, 20_000)

  it("offers and sets an angle as finely as the setup gives it", () => {
    const c = winged()
    c.wings[1] = {
      ...c.wings[1]!,
      angle: 0.1234567,
      setting: { setting: "WING_1", min: 0.1234567, max: 0.1234567, step: 1 },
    }
    const found = optimize(c, oval)
    expect(found.values.WING_1).toBe(0.1234567)
    expect(found.assumptions.join("\n")).not.toMatch(/isn't one the setup offers/)
  })

  it("says the car's own angle when the setup doesn't offer it", () => {
    const c = winged()
    c.wings[1] = { ...c.wings[1]!, angle: 32 }
    expect(optimize(c, oval).assumptions).toContain(
      "the car's own WING_1 angle, 32, isn't one the setup offers; compared with as it is",
    )
  })

  it("says what each choice gains over the car's own, the rest as found", () => {
    const c = {
      ...winged(),
      ranges: { frontBias: { setting: "FRONT_BIAS", min: 50, max: 90, step: 5 } },
    }
    const found = optimize(c, hairpinThen)
    const own: Record<string, Setup> = {
      ...Object.fromEntries(
        [3, 2, 1.2].map((ratio, i) => [
          `GEAR_${i + 1}`,
          { ...found.setup, gears: found.setup.gears.map((g, j) => (j === i ? ratio : g)) },
        ]),
      ),
      FINAL_GEAR_RATIO: { ...found.setup, final: 4 },
      FRONT_BIAS: { ...found.setup, frontShare: c.brakes.frontShare },
      WING_1: { ...found.setup, wingAngles: { WING_1: 5 } },
    }
    expect(Object.keys(found.worth).sort()).toEqual(Object.keys(own).sort())
    for (const [key, setup] of Object.entries(own))
      expect(found.worth[key]).toBeCloseTo(simulate(c, setup, hairpinThen).time - found.lap.time, 9)
  })

  it("says what the wing it chooses gains over the car's own", () => {
    const c = winged()
    const found = optimize(c, bend)
    const own = simulate(c, { ...found.setup, wingAngles: { WING_1: 5 } }, bend).time
    expect(found.worth.WING_1).toBeGreaterThan(0)
    expect(found.worth.WING_1).toBeCloseTo(own - found.lap.time, 6)
  })
})

describe("choosing among laps as fast as each other", () => {
  it("takes the one nearest the car's own within a hundredth of the fastest seen, not of the one in hand", () => {
    // Each 0.008 s faster than the last: a step at a time, all ties; from the fastest, only the last two.
    const candidates = [
      { at: "own", score: 10, distance: 0 },
      { at: "near", score: 9.992, distance: 1 },
      { at: "far", score: 9.984, distance: 2 },
    ]
    expect(pick(candidates, 9.984).at).toBe("near")
  })
})
