import { describe, expect, it } from "vitest"

import type { Car, Tire } from "../src/car.js"
import { ownSetup, type SimOptions, simulate } from "../src/sim.js"
import type { LapTrack, TrackPoint } from "../src/track.js"

const G = 9.81

function tire(o: Partial<Tire> = {}): Tire {
  return {
    radius: 0.3,
    width: 0.2,
    dxRef: 1.2,
    dyRef: 1.2,
    fz0: 3000,
    lsExpX: 1,
    lsExpY: 1,
    rollingResistance0: 0,
    rollingResistance1: 0,
    frictionLimitAngle: 0,
    ...o,
  }
}

/** A car whose every number is chosen, so a result can be worked out by hand. */
function car(o: Partial<Car> = {}, t: Partial<Tire> = {}): Car {
  return {
    name: "test",
    mass: 1000,
    fuel: { liters: 0, max: 60 },
    frontWeight: 0.5,
    wheelbase: 2.5,
    cgHeight: 0.45,
    drive: "RWD",
    engine: { torque: { x: [0, 10000], y: [200, 200] }, limiter: 20000, turbos: [] },
    gears: {
      kind: "each",
      gears: [3, 2, 1.5, 1.2, 1].map((r) => ({
        choices: [{ label: "", ratio: r }],
        own: r,
        default: 0,
        snapped: false,
      })),
    },
    final: { choices: [{ label: "", ratio: 4 }], own: 4, default: 0, snapped: false },
    shiftUpMs: 0,
    wings: [
      {
        name: "BODY",
        position: [0, 0, 0],
        chord: 1,
        span: 2,
        angle: 0,
        clGain: 0,
        cdGain: 0.3,
        cl: undefined,
        cd: { x: [0], y: [1] },
        clHeight: undefined,
        cdHeight: undefined,
      },
    ],
    tires: { front: tire(t), rear: tire(t) },
    brakes: { maxTorque: 3000, frontShare: 0.6 },
    warnings: [],
    ...o,
  }
}

const track = (points: Omit<TrackPoint, "s">[], step = 2): LapTrack => ({
  length: points.length * step,
  step,
  points: points.map((p, i) => ({ s: i * step, ...p })),
})
const flat = { curvature: 0, bank: 0, grade: 0 }
const circle = (r: number, bank = 0) =>
  track(
    Array.from({ length: Math.round((2 * Math.PI * r) / 2) }, () => ({
      ...flat,
      curvature: 1 / r,
      bank,
    })),
  )
const straight = (meters: number) => track(Array.from({ length: meters / 2 }, () => flat))
const lap = (c: Car, t: LapTrack, o?: SimOptions) => simulate(c, ownSetup(c), t, o)
const top = (c: Car, t: LapTrack, o?: SimOptions) => Math.max(...lap(c, t, o).speed)

describe("a lap, against what can be worked out by hand", () => {
  it.each([
    ["alone, on the level", {}, 0, 0],
    ["in a tow taking 30% of the drag", { tow: 0.3 }, 0, 0.3],
    ["up a 3% grade", {}, 0.03, 0],
  ] as const)(
    "reaches the speed where drive equals drag, rolling resistance and the climb on a long straight %s",
    (_, o, grade, tow) => {
      // 200 Nm through 1 x 4 on a 0.3 m tire is 2667 N; drag is 0.5 x 1.2 x 0.6 v^2; 4 tires x 20 N roll.
      const c = car(
        {
          gears: {
            kind: "each",
            gears: [{ choices: [{ label: "", ratio: 1 }], own: 1, default: 0, snapped: false }],
          },
        },
        { rollingResistance0: 20 },
      )
      const climb = 1000 * G * Math.sin(Math.atan(grade))
      const v = Math.sqrt((2667 - 80 - climb) / (0.5 * 1.2 * 0.6 * (1 - tow)))
      const t = track(Array.from({ length: 10000 }, () => ({ ...flat, grade })))
      expect(top(c, t, o)).toBeCloseTo(v, 0)
      // A short loop with nothing to slow for settles at the same speed all round.
      const short = track(Array.from({ length: 100 }, () => ({ ...flat, grade })))
      for (const s of lap(c, short, o).speed) expect(s).toBeCloseTo(v, 0)
    },
  )

  it("stops at the limiter when the gearing is too short for the drag", () => {
    const c = car({
      engine: { torque: { x: [0, 10000], y: [200, 200] }, limiter: 6000, turbos: [] },
    })
    const v = ((6000 * 2 * Math.PI) / 60) * (0.3 / 4)
    expect(top(c, straight(20000))).toBeCloseTo(v, 0)
    expect(lap(c, straight(20000)).limiter).toBeGreaterThan(0.5)
  })

  it.each([
    ["flat", 0],
    ["banked 20 degrees", (20 * Math.PI) / 180],
    ["banked 31 degrees", (31 * Math.PI) / 180],
  ])("takes a %s circle at the speed friction and banking allow, with no aero", (_, bank) => {
    const mu = 1.2
    const r = 120
    const t = Math.tan(bank)
    const v = Math.sqrt((G * r * (mu + t)) / (1 - mu * t))
    const c = car({ wings: [] }, {})
    const strong = { ...c, engine: { ...c.engine, torque: { x: [0, 10000], y: [2000, 2000] } } }
    for (const s of lap(strong, circle(r, bank)).speed) expect(s).toBeCloseTo(v, 1)
  })

  it("loses grip as a tire's load rises, at the static load on each tire", () => {
    const c = car({ wings: [] }, { lsExpY: 0.8, fz0: 3000 })
    const strong = { ...c, engine: { ...c.engine, torque: { x: [0, 10000], y: [2000, 2000] } } }
    const mu = 1.2 * ((1000 * G) / 4 / 3000) ** (0.8 - 1)
    for (const s of lap(strong, circle(100)).speed)
      expect(s).toBeCloseTo(Math.sqrt(mu * G * 100), 1)
  })

  it("brakes for a corner after a straight, no harder than the brakes and tires allow", () => {
    const pts = [...Array(500).fill(flat), ...Array(40).fill({ ...flat, curvature: 1 / 30 })]
    const t = track(pts)
    const c = car({ wings: [], brakes: { maxTorque: 30000, frontShare: 0.6 } })
    const { speed } = lap(c, t)
    const corner = Math.sqrt(1.2 * G * 30)
    expect(speed[520]!).toBeCloseTo(corner, 1)
    expect(Math.max(...speed)).toBeGreaterThan(corner * 1.5)
    // No deceleration beyond the tires' 1.2 g plus drag: brake force alone (100000 N) far exceeds grip.
    for (let i = 1; i < speed.length; i++) {
      const decel = (speed[i - 1]! ** 2 - speed[i]! ** 2) / (2 * t.step)
      expect(decel).toBeLessThan(1.2 * G + (0.5 * 1.2 * 0.6 * speed[i - 1]! ** 2) / 1000 + 0.01)
    }
  })

  it("brakes later for a corner at the top of a climb than at the foot of a descent", () => {
    const into = (grade: number) => {
      const pts = [
        ...Array(500).fill({ ...flat, grade }),
        ...Array(40).fill({ ...flat, curvature: 1 / 30 }),
      ]
      return lap(car({ wings: [] }), track(pts)).speed[480]!
    }
    expect(into(0.08)).toBeGreaterThan(into(-0.08) + 1)
  })
})

/** A small deterministic generator, so a failing case can be run again. */
function random(seed: number) {
  let s = seed >>> 0
  return () => {
    s = (Math.imul(s ^ (s >>> 15), 0x2c1b3c6d) + 0x6d2b79f5) >>> 0
    return s / 2 ** 32
  }
}

function randomCase(seed: number): { c: Car; t: LapTrack } {
  const r = random(seed)
  const between = (lo: number, hi: number) => lo + (hi - lo) * r()
  const points: Omit<TrackPoint, "s">[] = []
  for (let leg = 0; leg < 8; leg++) {
    const len = Math.round(between(20, 300))
    const bend = r() < 0.5 ? 0 : (r() < 0.5 ? 1 : -1) / between(20, 400)
    const bank = between(-0.2, 0.3)
    const grade = between(-0.06, 0.06)
    for (let i = 0; i < len; i++) points.push({ curvature: bend, bank, grade })
  }
  const base = car(
    {
      mass: between(700, 1500),
      frontWeight: between(0.4, 0.6),
      cgHeight: between(0.3, 0.6),
      drive: (["FWD", "RWD", "AWD"] as const)[Math.floor(r() * 3)]!,
      engine: {
        torque: {
          x: [0, 3000, 6000, 9000],
          y: [between(80, 200), between(150, 400), between(150, 400), between(100, 300)],
        },
        limiter: between(6500, 9000),
        turbos: [],
      },
      shiftUpMs: between(0, 200),
      wings: [
        { ...car().wings[0]!, cdGain: between(0.2, 0.4) },
        {
          name: "REAR",
          position: [0, 0.5, -1.8],
          chord: 0.3,
          span: 1.5,
          angle: 10,
          clGain: between(0, 1),
          cdGain: between(0, 0.3),
          cl: { x: [0, 20], y: [0.2, 1.2] },
          cd: { x: [0, 20], y: [0.05, 0.3] },
          clHeight: undefined,
          cdHeight: undefined,
        },
      ],
    },
    {
      lsExpY: between(0.7, 1),
      lsExpX: between(0.7, 1),
      rollingResistance0: between(0, 20),
      frictionLimitAngle: between(5, 10),
    },
  )
  return { c: base, t: track(points) }
}

describe("every lap, over random cars and tracks", () => {
  const seeds = Array.from({ length: 40 }, (_, i) => i + 1)
  const scaled = (c: Car, k: number): Car => ({
    ...c,
    engine: { ...c.engine, torque: { ...c.engine.torque, y: c.engine.torque.y.map((y) => y * k) } },
  })

  it.each(seeds)(
    "seed %d: more power never slows it, more drag or weight never speeds it",
    (seed) => {
      const { c, t } = randomCase(seed)
      const base = lap(c, t).time
      expect(lap(scaled(c, 1.2), t).time).toBeLessThanOrEqual(base + 1e-9)
      expect(lap(c, t, { drag: 1.3 }).time).toBeGreaterThanOrEqual(base - 1e-9)
      expect(lap(c, t, { tow: 0.3 }).time).toBeLessThanOrEqual(base + 1e-9)
      expect(lap(c, t, { ballast: 100 }).time).toBeGreaterThanOrEqual(base - 1e-9)
      expect(lap({ ...c, shiftUpMs: c.shiftUpMs + 200 }, t).time).toBeGreaterThanOrEqual(
        base - 1e-9,
      )
      expect(top(c, t, { drag: 1.3 })).toBeLessThanOrEqual(top(c, t) + 1e-9)
    },
  )

  it.each(seeds)("seed %d: a mirrored track takes the same time", (seed) => {
    const { c, t } = randomCase(seed)
    const mirrored = {
      ...t,
      points: t.points.map((p) => ({ ...p, curvature: -p.curvature, bank: -p.bank })),
    }
    expect(lap(c, mirrored).time).toBeCloseTo(lap(c, t).time, 9)
  })

  it.each(seeds)("seed %d: where the lap starts makes no difference", (seed) => {
    const { c, t } = randomCase(seed)
    const cut = Math.floor(t.points.length / 3)
    const rotated = { ...t, points: [...t.points.slice(cut), ...t.points.slice(0, cut)] }
    expect(lap(c, rotated).time).toBeCloseTo(lap(c, t).time, 6)
  })

  it.each(seeds)("seed %d: the time settles as the step shrinks", (seed) => {
    const { c, t } = randomCase(seed)
    const finer: LapTrack = {
      length: t.length,
      step: t.step / 2,
      points: t.points.flatMap((p) => [p, { ...p, s: p.s + t.step / 2 }]),
    }
    expect(Math.abs(lap(c, finer).time / lap(c, t).time - 1)).toBeLessThan(0.01)
  })
})
