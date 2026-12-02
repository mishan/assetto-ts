/** Cars and tracks whose every number is chosen, so a result can be worked out by hand. */

import type { Car, Tire } from "../../src/car.js"
import type { LapTrack, TrackPoint } from "../../src/track.js"

export function tire(o: Partial<Tire> = {}): Tire {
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
    angularInertia: 0,
    rate: 250_000,
    falloff: 0.9,
    ...o,
  }
}

/** A car whose every number is chosen, so a result can be worked out by hand. */
export function car(o: Partial<Car> = {}, t: Partial<Tire> = {}): Car {
  return {
    name: "test",
    mass: 1000,
    fuel: { liters: 0, max: 60 },
    ranges: {},
    frontWeight: 0.5,
    wheelbase: 2.5,
    cgHeight: 0.45,
    drive: "RWD",
    engine: {
      torque: { x: [0, 10000], y: [200, 200] },
      limiter: 20000,
      idle: 0,
      turbos: [],
      inertia: 0,
    },
    gearboxInertia: 0,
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
    suspension: {
      front: { track: 1.5, spring: 60_000, arb: 20_000, hubMass: 20, rollCenter: 0 },
      rear: { track: 1.5, spring: 60_000, arb: 10_000, hubMass: 20, rollCenter: 0 },
    },
    brakes: { maxTorque: 3000, frontShare: 0.6 },
    abs: false,
    warnings: [],
    ...o,
  }
}

/** A gearbox with a single ratio of 1, so a test's numbers stay round. */
export const oneGear: Car["gears"] = {
  kind: "each",
  gears: [{ choices: [{ label: "", ratio: 1 }], own: 1, default: 0, snapped: false }],
}
export const track = (points: Omit<TrackPoint, "s">[], step = 2): LapTrack => ({
  length: points.length * step,
  step,
  points: points.map((p, i) => ({ s: i * step, ...p })),
})
export const flat = { curvature: 0, bank: 0, grade: 0, vertical: 0 }
