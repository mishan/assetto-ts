import { describe, expect, it } from "vitest"

import { ALONE_M, calibrate, type Run } from "../src/calibrate.js"
import { type Car, lut } from "../src/car.js"
import type { LapSample } from "../src/laps.js"
import { forces, type Setup, shape } from "../src/sim.js"
import { car, flat, oneGear, track } from "./support/car.js"

const G = 9.81

const straight = track(Array.from({ length: 5000 }, () => flat))
/** A long banked curve, climbing: slip drag and the climb both take their share. */
const curve = track(
  Array.from({ length: 5000 }, () => ({ curvature: 1 / 300, bank: 0.3, grade: 0.02, vertical: 0 })),
)
const setup: Setup = { gears: [1], final: 4 }
const c = car(
  { gears: oneGear, gearboxInertia: 0.014, engine: { ...car().engine, inertia: 0.05 } },
  { rollingResistance0: 20, frictionLimitAngle: 8, angularInertia: 1.4 },
)
/** The mass a change of speed moves, worked out here rather than taken from the model under test. */
const moved = (k: number, of: Car = c) =>
  1000 +
  (4 * of.tires.front.angularInertia) / 0.3 ** 2 +
  (of.engine.inertia + of.gearboxInertia) * k * k

interface Drive {
  power: number
  drag: number
  from: number
  seconds: number
  gap?: number
  tow?: number
  gas?: number
  on?: typeof straight
  limiter?: number
  /** Meters off the racing line, driving on flat ground whatever the line does. */
  lateral?: number
  /** Meters a second of saw-tooth error added to each sample's speed. */
  noise?: number
}

/**
 * A car driven from `from` m/s by these forces with power and drag scaled as
 * given, at throttle `gas`, behind a car `gap` meters ahead taking `tow` of
 * its drag, sampled 20 times a second. At the limiter it holds its speed.
 */
function run(o: Drive): Run {
  const driven = o.limiter ? { ...c, engine: { ...c.engine, limiter: o.limiter } } : c
  const f = forces(driven, setup)
  const at = shape((o.lateral ? straight : (o.on ?? straight)).points[0]!)
  const k = f.gearing(0)
  const accel = (v: number) =>
    ((o.gas ?? 1) * o.power * f.force(v, 0) -
      o.drag * (1 - (o.tow ?? 0)) * f.drag(v) -
      f.rolling(v) -
      f.slip(at, v) -
      f.climb(at)) /
    moved(k)
  const samples: LapSample[] = []
  let v = o.from
  let s = 0
  for (let i = 0; i <= o.seconds * 20; i++) {
    const wobble = o.noise ? o.noise * ((i % 3) - 1) : 0
    samples.push({
      t: i / 20,
      pos: [0, 0, s],
      vel: [0, 0, v + wobble],
      rpm: f.rpmAt(v, 0),
      gear: 1,
      gas: o.gas ?? 1,
      s: s % 10000,
      speed: v + wobble,
      lateral: o.lateral ?? 0,
    })
    // Small steps between samples, so the samples' speed changes are the forces' own.
    for (let j = 0; j < 20; j++) {
      v += accel(v) / 400
      if (f.rpmAt(v, 0) > driven.engine.limiter) v = driven.engine.limiter / f.rpmAt(1, 0)
      s += v / 400
    }
  }
  return { samples, gaps: samples.map(() => o.gap ?? Number.POSITIVE_INFINITY) }
}

/** Three runs of one car pulling away from 12, 15 and 18 m/s. */
const three = (o: Omit<Drive, "from" | "seconds">) =>
  [12, 15, 18].map((from) => run({ ...o, from, seconds: 40 }))
const real = { power: 1.1, drag: 0.85 }
const found = (k: ReturnType<typeof calibrate>) => [k.power, k.drag]
const expected = [expect.closeTo(1.1, 2), expect.closeTo(0.85, 2)]

describe("calibrating a car's forces to real laps", () => {
  it("finds the power and drag that pulled the car up from low speed to high, in runs that agree", () => {
    const k = calibrate(c, straight, three(real))
    expect(found(k)).toEqual(expected)
    expect(k.used.runs).toBe(3)
    expect(k.unidentified).toEqual(["tow"])
  })

  it("says how far its acceleration misses, in m/s^2", () => {
    // Speeds read up to 2 cm/s off: measured over a fifth of a second, that's up to 0.2 m/s^2.
    const k = calibrate(c, straight, three({ ...real, noise: 0.02 }))
    expect(k.residual).toBeGreaterThan(0.02)
    expect(k.residual).toBeLessThan(0.3)
  })

  it.each([
    ["one run pulling far harder than the others", [1.1, 0.8, 0.95]],
    ["only two runs", [1.1, 1.1]],
  ])("won't name power or drag from runs that don't agree: %s", (_, powers) => {
    const k = calibrate(
      c,
      straight,
      powers.map((power, i) => run({ power, drag: 0.85, from: 12 + 3 * i, seconds: 40 })),
    )
    expect(k.unidentified).toEqual(expect.arrayContaining(["power", "drag"]))
    expect(found(k)).toEqual([1, 1])
  })

  it("won't name power or drag when the runs near one median aren't those near the other", () => {
    // Three runs sit near the power median and three near the drag median, but only one near both.
    const scales = [
      [1.1, 0.85],
      [1.1, 1.3],
      [1.1, 0.6],
      [0.7, 0.85],
      [1.5, 0.85],
    ]
    const k = calibrate(
      c,
      straight,
      scales.map(([power, drag], i) =>
        run({ power: power!, drag: drag!, from: 12 + i, seconds: 40 }),
      ),
    )
    expect(k.unidentified).toEqual(expect.arrayContaining(["power", "drag"]))
  })

  it("doesn't count a run held at one speed, which can't tell drive from drag", () => {
    // From near its top speed: it gains under 10 m/s in half a minute.
    const k = calibrate(c, straight, [
      ...three(real).slice(0, 2),
      run({ ...real, from: 90, seconds: 30 }),
    ])
    expect(k.used.runs).toBe(2)
    expect(k.unidentified).toEqual(expect.arrayContaining(["power", "drag"]))
  })

  it.each<[string, () => Run[], typeof straight]>([
    [
      "part throttle, and samples behind another car",
      () => [
        ...three(real),
        run({ ...real, from: 60, seconds: 5, gas: 0.4 }),
        run({ ...real, from: 12, seconds: 40, gap: 20, tow: 0.4 }),
      ],
      straight,
    ],
    [
      "samples far off a banked, climbing racing line",
      () => [
        ...three({ ...real, on: curve }),
        run({ ...real, from: 12, seconds: 20, lateral: 10 }),
      ],
      curve,
    ],
    [
      "a crawl, where the clutch may slip",
      () => three(real).map((r) => after(r, garbage({ from: 3, to: 9.5, every: 0.05 }))),
      straight,
    ],
    [
      "samples seen too far apart to read a speed change from",
      () => three(real).map((r) => after(r, garbage({ from: 30, to: 60, every: 0.6 }))),
      straight,
    ],
    [
      "samples sharing one moment, with no time between them to read a change over",
      () =>
        three(real).map((r) => after(r, garbage({ from: 30, to: 60, every: 0.05, frozen: true }))),
      straight,
    ],
    [
      "samples whose numbers aren't numbers",
      () =>
        three(real).map((r) =>
          after(r, garbage({ from: 30, to: 60, every: 0.05, rpm: Number.NaN })),
        ),
      straight,
    ],
  ])("leaves out %s", (_, runs, on) => {
    expect(found(calibrate(c, on, runs()))).toEqual(expected)
  })

  it("leaves out time on the limiter, where the engine gives less than it could", () => {
    // Held at 63 m/s by an 8000 rpm limiter for half of each run.
    const limited = { ...c, engine: { ...c.engine, limiter: 8000 } }
    const runs = [12, 15, 18].map((from) => run({ ...real, from, seconds: 60, limiter: 8000 }))
    expect(found(calibrate(limited, straight, runs))).toEqual(expected)
  })

  it("leaves out pulling away hard enough for the driven tires to slip", () => {
    // Five times the torque low down: more than the tires can take, so the
    // engine spins up faster than the car goes, and the car only goes as fast
    // as the tires let it.
    const strong = {
      ...c,
      engine: { ...c.engine, torque: { x: [0, 3000, 3001, 10000], y: [1000, 1000, 200, 200] } },
    }
    const f = forces(strong, setup)
    const slipping: LapSample[] = []
    let v = 5
    for (let i = 0; v < 22; i++) {
      const grip = 2 * 1.2 * ((1000 * G) / 4)
      v += (grip - f.drag(v) - f.rolling(v)) / f.m / 20
      slipping.push({
        t: i / 20,
        pos: [0, 0, 0],
        vel: [0, 0, v],
        rpm: 2900,
        gear: 1,
        gas: 1,
        s: 0,
        speed: v,
      })
    }
    const k = calibrate(strong, straight, [
      ...[25, 28, 31].map((from) => run({ ...real, from, seconds: 40 })),
      { samples: slipping, gaps: slipping.map(() => Number.POSITIVE_INFINITY) },
    ])
    expect(found(k)).toEqual(expected)
  })

  it("finds the share of drag a car ahead takes away, by the gap to it", () => {
    const k = calibrate(c, straight, [
      ...three(real),
      run({ ...real, from: 12, seconds: 40, gap: 15, tow: 0.4 }),
      run({ ...real, from: 12, seconds: 40, gap: 45, tow: 0.15 }),
      // Behind a car that somehow adds drag: no share below none.
      run({ ...real, from: 12, seconds: 40, gap: 90, tow: -0.3 }),
    ])
    expect(k.tow).toBeDefined()
    expect(lut(k.tow!, 15)).toBeCloseTo(0.4, 2)
    expect(lut(k.tow!, 45)).toBeCloseTo(0.15, 2)
    expect(lut(k.tow!, 90)).toBe(0)
    expect(lut(k.tow!, ALONE_M)).toBe(0)
  })

  it("says it found no tow when no car ran close behind another", () => {
    const k = calibrate(c, straight, three(real))
    expect([k.tow, k.unidentified]).toEqual([undefined, ["tow"]])
  })

  it.each([
    [
      "gaps that don't go one for one with samples",
      (r: Run) => ({ ...r, gaps: r.gaps.slice(1) }),
      /one for one/,
    ],
    [
      "samples out of time order",
      (r: Run) => ({ ...r, samples: [...r.samples].reverse() }),
      /time order/,
    ],
  ])("refuses a run with %s", (_, spoil, message) => {
    expect(() => calibrate(c, straight, [...three(real), spoil(three(real)[0]!)])).toThrow(message)
  })
})

/** A run, then more of the same car's samples a second after it ends. */
function after(run: Run, more: Run): Run {
  const end = run.samples.at(-1)!.t + 1
  const samples = [...run.samples, ...more.samples.map((x) => ({ ...x, t: x.t + end }))]
  return { samples, gaps: samples.map(() => Number.POSITIVE_INFINITY) }
}

/**
 * Flat-out samples whose speeds say nothing true: speeding up 3 m/s^2 against
 * an rpm that would pull 0.5, from `from` to `to` m/s, a sample every `every` seconds.
 */
function garbage(o: {
  from: number
  to: number
  every: number
  rpm?: number
  frozen?: boolean
}): Run {
  const f = forces(c, setup)
  const samples: LapSample[] = []
  for (let i = 0, v = o.from; v < o.to; i++, v += 3 * o.every)
    samples.push({
      t: o.frozen ? 0 : i * o.every,
      pos: [0, 0, 0],
      vel: [0, 0, v],
      rpm: o.rpm ?? f.rpmAt(v, 0),
      gear: 1,
      gas: 1,
      s: 0,
      speed: v,
    })
  return { samples, gaps: samples.map(() => Number.POSITIVE_INFINITY) }
}
