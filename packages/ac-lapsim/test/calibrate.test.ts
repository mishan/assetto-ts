import { describe, expect, it } from "vitest"

import { ALONE_M, calibrate, type Run } from "../src/calibrate.js"
import { lut } from "../src/car.js"
import type { LapSample } from "../src/laps.js"
import { forces, type Setup, shape } from "../src/sim.js"
import { car, flat, oneGear, track } from "./support/car.js"

const G = 9.81

const straight = track(Array.from({ length: 5000 }, () => flat))
/** A long banked curve, climbing: slip drag and the climb both take their share. */
const curve = track(
  Array.from({ length: 5000 }, () => ({ curvature: 1 / 300, bank: 0.3, grade: 0.02 })),
)
const setup: Setup = { gears: [1], final: 4 }
const c = car(
  { gears: oneGear, gearboxInertia: 0.014, engine: { ...car().engine, inertia: 0.05 } },
  { rollingResistance0: 20, frictionLimitAngle: 8, angularInertia: 1.4 },
)

/**
 * A car driven from `from` m/s by these forces with power and drag scaled as
 * given, at throttle `gas`, behind a car `gap` meters ahead taking `tow` of
 * its drag, sampled 20 times a second. At the limiter it holds its speed.
 */
function run(o: {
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
}): Run {
  const car = o.limiter ? { ...c, engine: { ...c.engine, limiter: o.limiter } } : c
  const f = forces(car, setup)
  const at = shape((o.lateral ? straight : (o.on ?? straight)).points[0]!)
  const accel = (v: number) =>
    ((o.gas ?? 1) * o.power * f.force(v, 0) -
      o.drag * (1 - (o.tow ?? 0)) * f.drag(v) -
      f.rolling(v) -
      f.slip(at, v) -
      f.climb(at)) /
    f.inertial(f.gearing(0))
  const samples: LapSample[] = []
  let v = o.from
  let s = 0
  for (let k = 0; k <= o.seconds * 20; k++) {
    const t = k / 20
    const rpm = f.rpmAt(v, 0)
    samples.push({
      t,
      pos: [0, 0, s],
      vel: [0, 0, v],
      rpm,
      gear: 1,
      gas: o.gas ?? 1,
      s: s % 10000,
      speed: v,
      lateral: o.lateral ?? 0,
    })
    // Small steps between samples, so the samples' speed changes are the forces' own.
    for (let j = 0; j < 20; j++) {
      v += accel(v) / 400
      if (f.rpmAt(v, 0) > car.engine.limiter) v = car.engine.limiter / f.rpmAt(1, 0)
      s += v / 400
    }
  }
  return { samples, gaps: samples.map(() => o.gap ?? Number.POSITIVE_INFINITY) }
}

describe("calibrating a car's forces to real laps", () => {
  it("finds the power and drag that pulled the car up from low speed to high, alone", () => {
    const k = calibrate(c, straight, [run({ power: 1.1, drag: 0.85, from: 12, seconds: 40 })])
    expect(k.power).toBeCloseTo(1.1, 2)
    expect(k.drag).toBeCloseTo(0.85, 2)
    expect(k.residual).toBeLessThan(0.02)
    expect(k.used.alone).toBeGreaterThan(700)
  })

  it("leaves out part throttle and samples behind another car when fitting power and drag", () => {
    const real = { power: 1.1, drag: 0.85 }
    const k = calibrate(c, straight, [
      run({ ...real, from: 12, seconds: 40 }),
      // Lifting: the car slows, which says nothing about full power.
      run({ ...real, from: 60, seconds: 5, gas: 0.4 }),
      run({ ...real, from: 12, seconds: 40, gap: 20, tow: 0.4 }),
    ])
    expect([k.power, k.drag]).toEqual([expect.closeTo(1.1, 2), expect.closeTo(0.85, 2)])
  })

  it("fits on a banked, climbing curve, counting slip drag and the climb", () => {
    const k = calibrate(c, curve, [
      run({ power: 1.1, drag: 0.85, from: 12, seconds: 40, on: curve }),
    ])
    expect([k.power, k.drag]).toEqual([expect.closeTo(1.1, 2), expect.closeTo(0.85, 2)])
  })

  it("leaves out samples far off the racing line, where its banking isn't the car's", () => {
    // Pulling out of the pits on a flat apron 10 m inside a banked, climbing line.
    const k = calibrate(c, curve, [
      run({ power: 1.1, drag: 0.85, from: 12, seconds: 40, on: curve }),
      run({ power: 1.1, drag: 0.85, from: 12, seconds: 20, lateral: 10 }),
    ])
    expect([k.power, k.drag]).toEqual([expect.closeTo(1.1, 2), expect.closeTo(0.85, 2)])
  })

  it("leaves out time on the limiter, where the engine gives less than it could", () => {
    // Held at 63 m/s by an 8000 rpm limiter for half a minute.
    const limited = { ...c, engine: { ...c.engine, limiter: 8000 } }
    const k = calibrate(limited, straight, [
      run({ power: 1.1, drag: 0.85, from: 12, seconds: 60, limiter: 8000 }),
    ])
    expect([k.power, k.drag]).toEqual([expect.closeTo(1.1, 2), expect.closeTo(0.85, 2)])
  })

  it("leaves out pulling away hard enough for the driven tires to slip", () => {
    // Five times the torque in first, low down: more than the tires can take,
    // so the engine spins up faster than the car goes, and the car only goes
    // as fast as the tires let it.
    const strong = {
      ...c,
      engine: { ...c.engine, torque: { x: [0, 3000, 3001, 10000], y: [1000, 1000, 200, 200] } },
    }
    const f = forces(strong, setup)
    const slipping: LapSample[] = []
    let v = 5
    for (let k = 0; v < 22; k++) {
      const grip = 2 * 1.2 * ((1000 * G) / 4) // rear-driven, half the weight on the rear
      v += (grip - f.drag(v) - f.rolling(v)) / f.m / 20
      slipping.push({
        t: k / 20,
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
      run({ power: 1.1, drag: 0.85, from: 25, seconds: 40 }),
      { samples: slipping, gaps: slipping.map(() => Number.POSITIVE_INFINITY) },
    ])
    expect([k.power, k.drag]).toEqual([expect.closeTo(1.1, 2), expect.closeTo(0.85, 2)])
  })

  it("can't tell power from drag when every sample is at one speed, and says so", () => {
    const k = calibrate(c, straight, [
      run({ power: 1.1, drag: 0.85, from: 60, seconds: 0 }),
      held(60),
    ])
    expect(k.unidentified).toEqual(expect.arrayContaining(["power", "drag"]))
    expect([k.power, k.drag]).toEqual([1, 1])
  })

  it("finds the share of drag a car ahead takes away, by the gap to it", () => {
    const real = { power: 1.1, drag: 0.85 }
    const k = calibrate(c, straight, [
      run({ ...real, from: 12, seconds: 40 }),
      run({ ...real, from: 12, seconds: 40, gap: 15, tow: 0.4 }),
      run({ ...real, from: 12, seconds: 40, gap: 45, tow: 0.15 }),
    ])
    expect(k.tow).toBeDefined()
    expect(lut(k.tow!, 15)).toBeCloseTo(0.4, 2)
    expect(lut(k.tow!, 45)).toBeCloseTo(0.15, 2)
    expect(lut(k.tow!, ALONE_M)).toBe(0)
  })

  it("says it found no tow when no car ran close behind another", () => {
    const k = calibrate(c, straight, [run({ power: 1, drag: 1, from: 12, seconds: 40 })])
    expect([k.tow, k.unidentified]).toEqual([undefined, ["tow"]])
  })
})

/** A car holding one speed for a minute: flat out, at the speed its drive balances. */
function held(v: number): Run {
  const f = forces(c, setup)
  const samples: LapSample[] = Array.from({ length: 1200 }, (_, k) => ({
    t: k / 20,
    pos: [0, 0, v * (k / 20)],
    vel: [0, 0, v],
    rpm: f.rpmAt(v, 0),
    gear: 1,
    gas: 1,
    s: (v * (k / 20)) % straight.length,
    speed: v,
  }))
  return { samples, gaps: samples.map(() => Number.POSITIVE_INFINITY) }
}
