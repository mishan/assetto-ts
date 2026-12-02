import { describe, expect, it } from "vitest"

import type { Car, Suspension, Tire } from "../src/car.js"
import {
  forces,
  ownSetup,
  type Setup,
  type SimOptions,
  shape,
  simulate,
  wheelBraking,
  braked,
} from "../src/sim.js"
import type { LapTrack, TrackPoint } from "../src/track.js"
import { car, flat, oneGear, tire, track } from "./support/car.js"

const G = 9.81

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
          gears: oneGear,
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
      engine: {
        torque: { x: [0, 10000], y: [200, 200] },
        limiter: 6000,
        idle: 0,
        inertia: 0,
        turbos: [],
      },
    })
    const v = ((6000 * 2 * Math.PI) / 60) * (0.3 / 4)
    expect(top(c, straight(20000))).toBeCloseTo(v, 0)
    expect(lap(c, straight(20000)).limiter).toBeGreaterThan(0.5)
  })

  it.each([
    ["flat", 0, 1.2],
    ["banked 20 degrees", (20 * Math.PI) / 180, 1.2],
    ["banked 31 degrees", (31 * Math.PI) / 180, 1.2],
    // Too slow, this car slides down the banking; its limit is still the top of the speeds that hold.
    ["banked steeper than the tires grip", (31 * Math.PI) / 180, 0.3],
    // Holding only between 26.3 and 26.9 m/s.
    ["banked, on next to no grip", (31 * Math.PI) / 180, 0.01],
  ])("takes a %s circle at the speed friction and banking allow, with no aero", (_, bank, mu) => {
    const r = 120
    const t = Math.tan(bank)
    const v = Math.sqrt((G * r * (mu + t)) / (1 - mu * t))
    const c = car({ wings: [] }, { dxRef: mu, dyRef: mu })
    const strong = { ...c, engine: { ...c.engine, torque: { x: [0, 10000], y: [2000, 2000] } } }
    for (const s of lap(strong, circle(r, bank)).speed) expect(s).toBeCloseTo(v, 1)
  })

  it("sets a wing to the setup's angle, its drag and lift read there", () => {
    // A 1 m^2 wing whose drag coefficient rises from 0 at 0 degrees to 1 at 10.
    const wing = {
      ...car().wings[0]!,
      name: "REAR",
      chord: 1,
      span: 1,
      cdGain: 1,
      cd: { x: [0, 10], y: [0, 1] },
      setting: { setting: "WING_1", min: 0, max: 10, step: 1 },
    }
    const c = car({ gears: oneGear, wings: [car().wings[0]!, wing] })
    const t = track(Array.from({ length: 10000 }, () => flat))
    const topAt = (angle: number) =>
      Math.max(...simulate(c, { ...ownSetup(c), wingAngles: { WING_1: angle } }, t).speed)
    expect(topAt(10)).toBeCloseTo(Math.sqrt(2667 / (0.5 * 1.2 * (0.6 + 1))), 0)
    expect(topAt(0)).toBeCloseTo(Math.sqrt(2667 / (0.5 * 1.2 * 0.6)), 0)
    // Its lift too: 2 at 10 degrees presses 0.5 x 1.2 x 2 x 30^2 N more onto the axles at 30 m/s.
    const lifting = { ...wing, clGain: 1, cl: { x: [0, 10], y: [0, 2] } }
    const l = car({ gears: oneGear, wings: [car().wings[0]!, lifting] })
    const load = (angle: number) => {
      const [front, rear] = forces(l, { ...ownSetup(l), wingAngles: { WING_1: angle } }).loads(
        30,
        G,
        0,
      )
      return 2 * (front + rear)
    }
    expect(load(10) - load(0)).toBeCloseTo(0.5 * 1.2 * 2 * 30 ** 2, 6)
  })

  it("loses grip as a tire's load rises, at the static load on each tire", () => {
    // With all the mass at the ground, no load moves across the car.
    const level = car().suspension
    const c = car(
      {
        wings: [],
        cgHeight: 0,
        suspension: {
          front: { ...level.front, hubMass: 0 },
          rear: { ...level.rear, hubMass: 0 },
        },
      },
      { lsExpY: 0.8, fz0: 3000 },
    )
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

  /** One gear with torque to spare, so the tires, not the engine, set the acceleration. */
  const gripLimited = (o: Partial<Car>, t: Partial<Tire> = {}) =>
    car(
      {
        gears: oneGear,
        engine: {
          torque: { x: [0, 1e6], y: [20000, 20000] },
          limiter: 1e6,
          idle: 0,
          inertia: 0,
          turbos: [],
        },
        wings: [],
        ...o,
      },
      t,
    )
  /** Each step's acceleration, where the car is speeding up. */
  const accelerations = (speed: number[], step: number) =>
    speed.flatMap((v, i) => {
      const next = speed[i + 1]
      return next !== undefined && next > v + 1e-9
        ? [{ i, v, a: (next * next - v * v) / (2 * step) }]
        : []
    })
  /** Every step of slowing for the hairpin, bar the first, where speeding up meets it, is at `decel`. */
  const expectBraking = (speed: number[], decel: number) => {
    const slowing = speed.flatMap((v, i) => {
      const next = speed[i + 1]
      return next !== undefined && next < v - 1e-9 && i < speed.length - 5
        ? [(v * v - next * next) / (2 * 2)]
        : []
    })
    expect(slowing.length).toBeGreaterThan(20)
    for (const x of slowing.slice(1)) expect(x / decel).toBeCloseTo(1, 2)
  }
  /** A hairpin, then a straight long enough to speed up on and brake from. */
  const hairpinThen = (meters: number) =>
    track([...Array(16).fill({ ...flat, curvature: 1 / 10 }), ...Array(meters / 2).fill(flat)])

  it.each([
    ["over the front axle, all of it on the front", 2.5 * 0.4, 1],
    ["behind the rear axle, lifting the front", -1.5 - 0.5, -0.2],
  ])(
    "pulls out of a corner as hard as the driven tires allow, with load moving back and a wing %s",
    (_, z, share) => {
      // Front drive, 60% on the front, 0.5 m high on a 2.5 m wheelbase, 1.2 grip,
      // and a wing whose lift curve makes 0.6 of its 1 m^2 at its 0.3 m height.
      const wing: Car["wings"][number] = {
        name: "WING",
        position: [0, -0.2, z],
        chord: 1,
        span: 1,
        angle: 0,
        clGain: 1,
        cdGain: 0,
        cl: { x: [0], y: [1] },
        cd: undefined,
        clHeight: { x: [0, 1], y: [0, 2] },
        cdHeight: undefined,
      }
      const c = gripLimited({ drive: "FWD", frontWeight: 0.6, cgHeight: 0.5, wings: [wing] })
      const { speed } = lap(c, hairpinThen(400))
      const seen = accelerations(speed, 2).filter((x) => x.i > 20 && x.i < 100)
      expect(seen.length).toBeGreaterThan(50)
      for (const { v, a } of seen) {
        const front = 1000 * G * 0.6 + 0.5 * 1.2 * v * v * 0.6 * share
        expect(a / ((1.2 * front) / (1000 * (1 + (1.2 * 0.5) / 2.5)))).toBeCloseTo(1, 2)
      }
    },
  )

  it("loses longitudinal grip as a tire's load rises", () => {
    const c = gripLimited(
      { drive: "FWD", frontWeight: 0.6, cgHeight: 0 },
      { lsExpX: 0.8, fz0: 3000 },
    )
    const fz = (1000 * G * 0.6) / 2
    const expected = (2 * 1.2 * (fz / 3000) ** (0.8 - 1) * fz) / 1000
    for (const { a } of accelerations(lap(c, hairpinThen(400)).speed, 2).filter(
      (x) => x.i > 20 && x.i < 100,
    ))
      expect(a).toBeCloseTo(expected, 2)
  })

  it("shares the tires' grip between turning and driving, on the way out of a corner", () => {
    // Curvature easing from 1/20 to nothing over 200 m: the more the corner takes, the less is left to drive with.
    const easing = Array.from({ length: 100 }, (_, i) => ({
      ...flat,
      curvature: (1 / 20) * (1 - i / 100),
    }))
    const t = track([
      ...Array(30).fill({ ...flat, curvature: 1 / 20 }),
      ...easing,
      ...Array(200).fill(flat),
    ])
    const c = gripLimited({ drive: "FWD", frontWeight: 0.6, cgHeight: 0 })
    const seen = accelerations(lap(c, t).speed, 2).filter((x) => x.i > 32 && x.i < 125)
    expect(seen.length).toBeGreaterThan(40)
    for (const { i, v, a } of seen) {
      const use = (v * v * t.points[i]!.curvature) / (1.2 * G)
      expect(a).toBeCloseTo(1.2 * G * 0.6 * Math.sqrt(1 - use * use), 1)
    }
  })

  describe("with grip that differs front to rear, each axle against its own share of the turn", () => {
    // 70% of the weight on whichever axle has the weaker tires: 1.0 against 1.5.
    const uneven = (drive: Car["drive"], weakFront: boolean) =>
      car({
        drive,
        wings: [],
        cgHeight: 0,
        frontWeight: weakFront ? 0.7 : 0.3,
        brakes: { maxTorque: 1e5, frontShare: 0.5 },
        abs: true,
        engine: {
          torque: { x: [0, 20000], y: [2000, 2000] },
          limiter: 20000,
          idle: 0,
          inertia: 0,
          turbos: [],
        },
        tires: {
          front: tire({ dxRef: weakFront ? 1 : 1.5, dyRef: weakFront ? 1 : 1.5 }),
          rear: tire({ dxRef: weakFront ? 1.5 : 1, dyRef: weakFront ? 1.5 : 1 }),
        },
      })

    it.each([
      ["the front", true],
      ["the rear", false],
    ])("takes a corner no faster than %s, the weaker axle, holds its share", (_, weakFront) => {
      for (const v of lap(uneven("RWD", weakFront), circle(50)).speed)
        expect(v).toBeCloseTo(Math.sqrt(1 * G * 50), 2)
    })

    // The stronger axle takes 30% of the turn on 1.5 grip where 1.0 is the limit: two thirds of its grip.
    const leftover = 1.5 * 1000 * G * 0.3 * Math.sqrt(1 - (1 / 1.5) ** 2)
    it.each([
      ["front-drive car with the weaker rear", "FWD", false, leftover],
      ["rear-drive car with the weaker front", "RWD", true, leftover],
      ["front-drive car with the weaker front", "FWD", true, 0],
      ["rear-drive car with the weaker rear", "RWD", false, 0],
    ] as const)(
      "drives a %s with what its own axle has left from the turn",
      (_, drive, weakFront, expected) => {
        for (const x of lap(uneven(drive, weakFront), circle(50)).traction)
          expect(x).toBeCloseTo(expected, 1)
      },
    )

    it("brakes with what each axle has left over from its own share of the turn", () => {
      // Along a 200 m radius into a tight one, with ABS and brakes to spare.
      const t = track([
        ...Array(300).fill({ ...flat, curvature: 1 / 200 }),
        ...Array(30).fill({ ...flat, curvature: 1 / 20 }),
      ])
      const { speed } = lap(uneven("RWD", true), t)
      const slowing = speed.flatMap((v, i) => {
        const next = speed[i + 1]
        return next !== undefined && next < v - 1e-9 && i < 299
          ? [{ v: next, d: (v * v - next * next) / 4 }]
          : []
      })
      expect(slowing.length).toBeGreaterThan(20)
      for (const { v, d } of slowing.slice(1)) {
        const turn = (v * v) / 200 / G
        const front = 1 * 0.7 * Math.sqrt(1 - (turn / 1) ** 2)
        const rear = 1.5 * 0.3 * Math.sqrt(1 - (turn / 1.5) ** 2)
        expect(d / (G * (front + rear))).toBeCloseTo(1, 2)
      }
    })

    it("brakes no harder than leaves the weaker rear, unloaded, its share of the turn", () => {
      const c = { ...uneven("RWD", false), cgHeight: 0.45 }
      const bend = { ...flat, curvature: 1 / 200 }
      const t = track([...Array(300).fill(bend), ...Array(30).fill({ ...flat, curvature: 1 / 20 })])
      const { speed } = lap(c, t)
      const f = forces(c, ownSetup(c))
      let slowing = 0
      for (let i = 0; i < 299; i++) {
        const [v, next] = [speed[i]!, speed[i + 1]!]
        if (!(next < v - 1e-9)) continue
        slowing++
        const { lateral, normal } = f.need(shape(t.points[i]!), next)
        const [front, rear] = f.loads(next, normal, -(v * v - next * next) / 4)
        expect(f.axleUse(front, rear, lateral, next).rear).toBeLessThanOrEqual(1 + 1e-3)
      }
      expect(slowing).toBeGreaterThan(20)
    })
  })

  describe("with load moved across each axle in a turn", () => {
    /** A small deterministic generator, so a failing seed can be run again. */
    const random = (seed: number) => {
      let x = seed
      return () => {
        x = (x * 1103515245 + 12345) % 2147483648
        return x / 2147483648
      }
    }
    const randomCar = (r: () => number) => {
      const axle = () => ({
        track: 1.3 + r() * 0.4,
        spring: 30_000 + r() * 150_000,
        arb: r() * 80_000,
        hubMass: 10 + r() * 30,
        rollCenter: -0.1 + r() * 0.3,
      })
      return car(
        {
          wings: [],
          frontWeight: 0.35 + r() * 0.3,
          cgHeight: 0.35 + r() * 0.25,
          suspension: { front: axle(), rear: axle() },
        },
        { lsExpY: 0.7 + r() * 0.3, lsExpX: 0.7 + r() * 0.3, rate: 150_000 + r() * 250_000 },
      )
    }
    const seeds = Array.from({ length: 40 }, (_, i) => i + 1)

    it.each(seeds)(
      "seed %d: moves the whole roll moment, m a h, wherever the two axles can carry it",
      (seed) => {
        const r = random(seed)
        const drawn = randomCar(r)
        // Roll centers up to above the weight, where an outside tire can lift.
        const center = (s: Suspension) => ({ ...s, rollCenter: -0.2 + r() * 0.9 })
        const { front: sf, rear: sr } = drawn.suspension
        const c = { ...drawn, suspension: { front: center(sf), rear: center(sr) } }
        const f = forces(c, ownSetup(c))
        const [front, rear] = f.loads(0, G, 0)
        const t = { front: c.suspension.front.track, rear: c.suspension.rear.track }
        for (const g of [0.3, 0.8, 1.5, 3, 10]) {
          const d = f.transfer(front, rear, g * G * (r() < 0.5 ? -1 : 1))
          const moment = f.m * g * G * c.cgHeight
          const most = front * t.front + rear * t.rear
          expect(Math.abs(d.front)).toBeLessThanOrEqual(front)
          expect(Math.abs(d.rear)).toBeLessThanOrEqual(rear)
          if (moment <= most * (1 - 1e-9)) {
            expect(d.front * t.front + d.rear * t.rear).toBeCloseTo(moment, 6)
          } else expect(d).toEqual({ front, rear })
        }
      },
    )

    it("grips no better across an axle than evenly loaded, and less with a stiffer bar at that end, until a wheel lifts", () => {
      let strictly = 0
      for (const seed of seeds) {
        const r = random(seed)
        const c = randomCar(r)
        const at = (arbFront: number) => {
          const stiffer = {
            ...c,
            suspension: { ...c.suspension, front: { ...c.suspension.front, arb: arbFront } },
          }
          const f = forces(stiffer, ownSetup(stiffer))
          const [front, rear] = f.loads(0, G, 0)
          return {
            grip: f.axleGrip(front, rear, 1.2 * G, true),
            moved: f.transfer(front, rear, 1.2 * G),
            front,
            rear,
          }
        }
        const f = forces(c, ownSetup(c))
        const [front, rear] = f.loads(0, G, 0)
        const even = f.axleGrip(front, rear, 0, true)
        const soft = at(c.suspension.front.arb)
        const stiff = at(c.suspension.front.arb + 50_000)
        expect(soft.grip.front).toBeLessThanOrEqual(even.front * (1 + 1e-12))
        expect(soft.grip.rear).toBeLessThanOrEqual(even.rear * (1 + 1e-12))
        expect(stiff.grip.front).toBeLessThanOrEqual(soft.grip.front * (1 + 1e-12))
        expect(stiff.grip.rear).toBeGreaterThanOrEqual(soft.grip.rear * (1 - 1e-12))
        if (stiff.moved.front < stiff.front && stiff.moved.rear < stiff.rear) {
          strictly++
          expect(soft.grip.front).toBeLessThan(even.front)
          expect(stiff.grip.front).toBeLessThan(soft.grip.front)
          expect(stiff.grip.rear).toBeGreaterThan(soft.grip.rear)
        }
      }
      expect(strictly).toBeGreaterThan(10)
    })

    it.each([
      // Sprung 910 kg at 0.5181 m; roll stiffness 73,143 front and 29,348
      // rear, N m a radian; hubs 40 kg at 0.30 m and 50 kg at 0.33 m.
      [0.8, 0, 0, 1709.33, 792.71],
      // The front's inside tire lifts at 2943 N: the rest of its 3205 N goes to the rear.
      [1.5, 0, 0, 2943, 1765.8],
      // The body's 61.5% front share times its roll centers' heights goes
      // through the arms; the rest of its moment, about the axis between them,
      // by stiffness.
      [0.8, 0.1, 0.05, 1726.73, 774.16],
      [0.8, -0.04, 0.12, 1530.85, 983.09],
    ])(
      "moves at %d g, roll centers %d m and %d m up, a load worked out by hand: %d N across the front, %d N the rear",
      (g, rollCenter, rearCenter, front, rear) => {
        const c = car(
          {
            wings: [],
            frontWeight: 0.6,
            cgHeight: 0.5,
            suspension: {
              front: { track: 1.6, spring: 40_000, arb: 20_000, hubMass: 20, rollCenter },
              rear: { track: 1.5, spring: 30_000, arb: 0, hubMass: 25, rollCenter: rearCenter },
            },
          },
          { rate: 200_000 },
        )
        const tires = {
          front: { ...c.tires.front, radius: 0.3 },
          rear: { ...c.tires.rear, radius: 0.33 },
        }
        const f = forces({ ...c, tires }, ownSetup(c))
        const [onFront, onRear] = f.loads(0, G, 0)
        const d = f.transfer(onFront, onRear, g * G)
        expect(d.front).toBeCloseTo(front, 1)
        expect(d.rear).toBeCloseTo(rear, 1)
      },
    )

    it.each([
      [0, 0],
      // The roll axis far above the body's weight: the front's outside tire lifts.
      [-0.2, 0.6],
    ])(
      "never loads a tire below none, though the center of gravity is set below the hubs, roll centers %d m and %d m up",
      (frontCenter, rearCenter) => {
        const level = car().suspension
        const c = car({
          wings: [],
          cgHeight: 0,
          frontWeight: 0.3,
          suspension: {
            front: { ...level.front, rollCenter: frontCenter },
            rear: { ...level.rear, rollCenter: rearCenter },
          },
        })
        const f = forces(c, ownSetup(c))
        for (const normal of [G, 0.001]) {
          const [front, rear] = f.loads(0, normal, 0)
          const d = f.transfer(front, rear, 10)
          expect(Math.abs(d.front)).toBeLessThanOrEqual(front)
          expect(Math.abs(d.rear)).toBeLessThanOrEqual(rear)
        }
      },
    )

    it("carries the whole roll moment when the axles would overflow opposite ways, as both together can", () => {
      // The roll axis far above the weight pushes the front's transfer
      // inward past its load and the rear's outward past its.
      const level = car().suspension
      const c = car({
        wings: [],
        cgHeight: 0.2,
        frontWeight: 0.5,
        suspension: {
          front: { ...level.front, rollCenter: -0.2 },
          rear: { ...level.rear, rollCenter: 1 },
        },
      })
      const f = forces(c, ownSetup(c))
      const [front, rear] = f.loads(0, G, 0)
      const d = f.transfer(front, rear, 30)
      expect(d.rear).toBe(rear)
      expect(Math.abs(d.front)).toBeLessThanOrEqual(front)
      expect(Math.abs(d.rear)).toBeLessThanOrEqual(rear)
      expect(d.front * 1.5 + d.rear * 1.5).toBeCloseTo(f.m * 30 * 0.2, 6)
    })

    it("corners slower on tires that lose grip with load than with all four evenly loaded", () => {
      const c = car({ wings: [] }, { lsExpY: 0.8, fz0: 3000 })
      const strong = { ...c, engine: { ...c.engine, torque: { x: [0, 10000], y: [2000, 2000] } } }
      const even = 1.2 * ((1000 * G) / 4 / 3000) ** (0.8 - 1)
      const speed = lap(strong, circle(100)).speed[0]!
      expect(speed).toBeLessThan(Math.sqrt(even * G * 100) * 0.995)
    })
  })

  it("pays the tires' slip angle as drag on a steady corner", () => {
    // 1500 N of drive on a 200 m circle, against nothing but the lateral force tilted back by the slip in use.
    const c = car(
      {
        gears: oneGear,
        engine: {
          torque: { x: [0, 1e6], y: [112.5, 112.5] },
          limiter: 1e6,
          idle: 0,
          inertia: 0,
          turbos: [],
        },
        wings: [],
      },
      { frictionLimitAngle: 8 },
    )
    const r = 200
    const resist = (v: number) => {
      const lateral = (1000 * v * v) / r
      return lateral * Math.sin((lateral / (1.2 * 1000 * G)) * ((8 * Math.PI) / 180))
    }
    let lo = 0
    let hi = Math.sqrt(1.2 * G * r)
    for (let k = 0; k < 60; k++) {
      const mid = (lo + hi) / 2
      if (resist(mid) < 1500) lo = mid
      else hi = mid
    }
    expect(lo).toBeLessThan(Math.sqrt(1.2 * G * r) * 0.99)
    for (const v of lap(c, circle(r)).speed) expect(v).toBeCloseTo(lo, 1)
  })

  it("with ABS, brakes as hard as the tires allow, with load moving forward onto the front", () => {
    // Brakes to spare, 0.8 load sensitivity: the share of load on each axle sets the grip.
    const c = gripLimited(
      { frontWeight: 0.4, cgHeight: 0.6, brakes: { maxTorque: 1e5, frontShare: 0.5 }, abs: true },
      { lsExpX: 0.8, fz0: 3000 },
    )
    const grip = (fz: number) => 2 * 1.2 * (fz / 3000) ** (0.8 - 1) * fz
    let d = 10
    for (let k = 0; k < 100; k++) {
      const shift = (1000 * d * 0.6) / 2.5
      d = (grip((1000 * G * 0.4 + shift) / 2) + grip((1000 * G * 0.6 - shift) / 2)) / 1000
    }
    const { speed } = lap(c, hairpinThen(400))
    const slowing = speed.flatMap((v, i) => {
      const next = speed[i + 1]
      return next !== undefined && next < v - 1e-9 && i < speed.length - 5
        ? [(v * v - next * next) / (2 * 2)]
        : []
    })
    expect(slowing.length).toBeGreaterThan(20)
    // The first step is where the speed up from the hairpin meets the braking for the next lap's.
    for (const x of slowing.slice(1)) expect(x / d).toBeCloseTo(1, 2)
  })

  it("brakes with each wheel's brake torque when the tires could take more", () => {
    // 500 Nm a wheel, 60% front, on 0.3 m tires: 2 x 500 / 0.3 = 3333 N, on tires that could take 3 g.
    const c = gripLimited({ brakes: { maxTorque: 500, frontShare: 0.6 } }, { dxRef: 3, dyRef: 3 })
    expectBraking(lap(c, hairpinThen(400)).speed, (2 * 500) / 0.3 / 1000)
  })

  it.each([
    // Even weight, no load transfer, 1.2 grip; 90% of the braking on the front.
    // Wheels at their grip are slowed by their brakes; the rest by the tires.
    ["with ABS, each axle to its own grip", true, 1.2 * G],
    [
      "without, only until the front locks, the bias setting the rear's share",
      false,
      ((0.5 * 1.2 * G) / 0.9) * (1000 / (1000 + (2 * 1.4) / 0.3 ** 2)),
    ],
  ])("brakes %s", (_, abs, decel) => {
    const c = gripLimited(
      { cgHeight: 0, brakes: { maxTorque: 1e5, frontShare: 0.9 }, abs },
      { angularInertia: 1.4 },
    )
    expectBraking(lap(c, hairpinThen(400)).speed, decel)
  })

  it("without ABS, brakes at the one deceleration whose load transfer allows it", () => {
    // Front-heavy and grippy, 70% front: the rear locks first, and loses grip
    // as load moves forward. Rear grip 1.7 x (0.38 g - d x 0.5 / 2.6) is 30% of d.
    const c = gripLimited(
      {
        drive: "FWD",
        frontWeight: 0.62,
        cgHeight: 0.5,
        wheelbase: 2.6,
        brakes: { maxTorque: 1e5, frontShare: 0.7 },
      },
      { dxRef: 1.7, dyRef: 1.7 },
    )
    const d = (1.7 * 0.38 * G) / 0.3 / (1 + (1.7 * 0.5) / 2.6 / 0.3)
    expectBraking(lap(c, hairpinThen(400)).speed, d)
  })

  it.each([
    // 2 m high on a 2.5 m wheelbase: each g of braking moves 0.8 of the weight forward.
    ["the front brakes alone, until the rear lifts and the front carries it all", 1, 1.2 * G],
    ["the rear brakes alone, losing grip as load leaves the rear", 0, (0.6 * G) / (1 + 1.2 * 0.8)],
  ])("brakes with %s", (_, frontShare, decel) => {
    const c = gripLimited({ cgHeight: 2, brakes: { maxTorque: 1e5, frontShare } })
    expectBraking(lap(c, hairpinThen(400)).speed, decel)
  })

  it.each([
    ["straight", 0],
    ["bend too slight to need grip", 1e-6],
  ])("flies over a crest on a %s rather than braking for it", (_, curvature) => {
    // Unloaded past 54 m/s by a crest of 300 m radius.
    const pts = [
      ...Array(450).fill({ ...flat, curvature }),
      ...Array(50).fill({ ...flat, curvature, vertical: -1 / 300 }),
    ]
    const c = car({})
    const f = forces(c, ownSetup(c))
    const { speed } = lap(c, track(pts))
    expect(Math.max(...speed)).toBeGreaterThan(60)
    for (let i = 1; i < speed.length; i++) {
      const slowing = (speed[i - 1]! ** 2 - speed[i]! ** 2) / (2 * 2)
      expect(slowing).toBeLessThanOrEqual(
        (f.drag(speed[i - 1]!) + f.rolling(speed[i - 1]!)) / c.mass + 1e-6,
      )
    }
  })

  it("holds a banked corner over a crest at the speed the banking alone turns the car at", () => {
    // Banked 0.3 rad, cresting at 100 m radius, on tires with next to no grip:
    // v^2 (k cos - vertical sin) = g sin, where the banking needs no grip.
    const c = gripLimited({}, { dxRef: 0.1, dyRef: 0.1 })
    const bank = 0.3
    const t = track(
      Array.from({ length: 314 }, () => ({
        ...flat,
        curvature: 1 / 100,
        bank,
        vertical: -1 / 100,
      })),
    )
    const still = Math.sqrt((G * Math.sin(bank)) / ((Math.cos(bank) + Math.sin(bank)) / 100))
    const { speed } = lap(c, t)
    for (const v of speed) expect(v).toBeGreaterThanOrEqual(still - 1e-6)
  })

  it("brakes harder than 10 g where downforce lets it", () => {
    // 12 m^2 of lift coefficient, no drag, ABS: 1.2 x (g + q x 12 / 1000) at each speed.
    const wing = {
      ...car().wings[0]!,
      name: "WING",
      chord: 2,
      span: 2,
      clGain: 3,
      cdGain: 0,
      cl: { x: [0], y: [1] },
    }
    const c = gripLimited({
      wings: [wing],
      cgHeight: 0,
      abs: true,
      brakes: { maxTorque: 1e6, frontShare: 0.5 },
    })
    const { speed } = lap(c, hairpinThen(3000))
    let hardest = 0
    for (let i = 0; i + 1 < speed.length - 5; i++) {
      const v = speed[i]!
      const next = speed[i + 1]!
      if (!(next < v - 1e-9) || speed[i - 1] === undefined || !(speed[i - 1]! > v)) continue
      const decel = (v * v - next * next) / (2 * 2)
      const expected = 1.2 * (G + (0.5 * 1.2 * next * next * 12) / 1000)
      expect(decel / expected).toBeCloseTo(1, 3)
      hardest = Math.max(hardest, decel)
    }
    expect(hardest).toBeGreaterThan(12 * G)
  })

  it("takes a tire's grip by load from its tables, when it has them", () => {
    // 2 at no load, falling to 1 at 5000 N; each tire carries a quarter of 1000 kg.
    const table = { x: [0, 5000], y: [2, 1] }
    const mu = 2 - (1000 * G) / 4 / 5000
    const c = gripLimited({ cgHeight: 0, abs: true }, { dxCurve: table, dyCurve: table })
    expect(lap(c, circle(100)).speed[0]).toBeCloseTo(Math.sqrt(mu * G * 100), 1)
    expectBraking(lap(c, hairpinThen(400)).speed, mu * G)
  })

  it.each([
    ["less over a crest", -1 / 500],
    ["more through a dip", 1 / 500],
  ])(
    "carries %s speed round a corner, as the road's curving up or down loads the tires",
    (_, vertical) => {
      // The tires hold 1.2 x (g + v^2 x vertical) across a 100 m radius.
      const c = gripLimited({})
      const t = track(
        Array.from({ length: 314 }, () => ({ ...flat, curvature: 1 / 100, vertical })),
      )
      const v = Math.sqrt((1.2 * G) / (1 / 100 - 1.2 * vertical))
      for (const s of lap(c, t).speed) expect(s).toBeCloseTo(v, 1)
    },
  )

  it("brakes with the setup's brake balance over the car's own", () => {
    // 90% front on an even car without ABS, set to the even split that brakes hardest.
    const c = gripLimited({ cgHeight: 0, brakes: { maxTorque: 1e5, frontShare: 0.9 } })
    expectBraking(simulate(c, { ...ownSetup(c), frontShare: 0.5 }, hairpinThen(400)).speed, 1.2 * G)
  })

  it.each([
    ["the rpm of its speed", 0],
    ["idle, above the rpm of its speed, as the clutch slips", 9000],
  ])(
    "burns rpm x throttle x CONSUMPTION / 1000 liters a second at %s, at the throttle that holds its speed",
    (_, idle) => {
      // Round a 100 m circle at its limit: the throttle holds 0.36 v^2 of drag
      // against 200 Nm x 4 / 0.3 m, at the rpm of that speed in its one gear.
      const c = car({
        gears: oneGear,
        fuel: { liters: 0, max: 60, consumption: 0.003 },
        engine: { ...car().engine, idle },
      })
      const lapped = lap(c, circle(100))
      const v = lapped.speed[0]!
      const rpm = Math.max(idle, (v / 0.3) * 4 * (60 / (2 * Math.PI)))
      const gas = (0.36 * v * v) / ((200 * 4) / 0.3)
      expect(lapped.fuel).toBeCloseTo((rpm * gas * 0.003 * lapped.time) / 1000, 4)
    },
  )

  it.each<[string, () => Car]>([
    ["the engine sets the pull", () => car({ wings: [] })],
    ["the tires set it", () => gripLimited({})],
    [
      "the limiter holds the speed",
      () => car({ wings: [], gears: oneGear, engine: { ...car().engine, limiter: 6000 } }),
    ],
  ])(
    "is flat out wherever it speeds up or holds at the limiter, and off on the brakes, where %s",
    (_, make) => {
      const c = { ...make(), fuel: { liters: 0, max: 60, consumption: 0.003 } }
      const { speed, gas, rpm, fuel, time, pulling } = lap(c, hairpinThen(600))
      let speeding = 0
      let slowing = 0
      for (let i = 0; i + 1 < speed.length; i++) {
        const a = speed[i + 1]! - speed[i]!
        const held = Math.abs(a) < 1e-9 && rpm[i]! >= c.engine.limiter * 0.995
        if (a > 1e-6 || held) {
          speeding++
          expect(gas[i]).toBeGreaterThan(0.99)
        }
        // Pulling up flat out is speeding up off the limiter, and speeding up
        // off it is pulling.
        const offLimiter = rpm[i]! < c.engine.limiter * 0.995
        if (pulling[i]) expect(a >= 0 && offLimiter && gas[i]! > 0.99).toBe(true)
        if (a > 1e-6 && offLimiter) expect(pulling[i]).toBe(true)
        if (a < -1e-6) {
          slowing++
          expect(gas[i]).toBeCloseTo(0, 6)
        }
      }
      expect(speeding > 20 && slowing > 20).toBe(true)
      expect(fuel! > 0 && fuel! < (c.engine.limiter * 0.003 * time) / 1000).toBe(true)
    },
  )

  it("takes a corner at the top of the highest band of speeds its calibrated grip holds", () => {
    // Grip from 0.7 at 14 m/s to all of it at 16: on a 23 m radius, 1.2 g holds
    // up to 16.4 m/s, but not 14 to 15. The corner's limit is the higher.
    const c = car({ wings: [] })
    const speed = lap(c, circle(23), { cornerGrip: { x: [14, 16], y: [0.7, 1] } }).speed
    for (const v of speed) expect(v).toBeCloseTo(Math.sqrt(1.2 * G * 23), 1)
  })

  it("finds a corner's band of holding speeds however narrow, at a point of its grip curve", () => {
    // Half the grip up to 16.4 m/s, all of it from 16.45: on a 23 m radius only the top holds.
    const c = car({ wings: [] })
    const speed = lap(c, circle(23), { cornerGrip: { x: [16.4, 16.45], y: [0.5, 1] } }).speed
    for (const v of speed) expect(v).toBeCloseTo(Math.sqrt(1.2 * G * 23), 1)
  })

  it("brakes through a long corner with the grip of the speed it's taken at, wherever it slows to", () => {
    // A 100 m bend taken at 34 m/s, braking within it for a 20 m one. The
    // curve halves grip below 25 m/s: slowing through it, the bend still
    // has the grip of the speed it's taken at, not none to brake with.
    const c = gripLimited({ cgHeight: 0, abs: true })
    const t = track([
      ...Array(300).fill(flat),
      ...Array(100).fill({ ...flat, curvature: 1 / 100 }),
      ...Array(30).fill({ ...flat, curvature: 1 / 20 }),
    ])
    const { speed } = lap(c, t, { cornerGrip: { x: [25, 26], y: [0.5, 1] } })
    for (let i = 300; i < 399; i++) {
      const slowing = (speed[i]! ** 2 - speed[i + 1]! ** 2) / (2 * 2)
      if (speed[i]! < 30 && speed[i + 1]! < speed[i]! - 1e-9)
        expect(slowing).toBeGreaterThan(0.2 * G)
    }
    expect(Math.min(...speed.slice(300, 400))).toBeLessThan(20)
  })

  it("loses time in every upshift and comes down the gears for a slow corner", () => {
    const c = car({ wings: [] })
    const t = hairpinThen(600)
    const quick = lap(c, t)
    expect(lap({ ...c, shiftUpMs: 200 }, t).time).toBeGreaterThan(quick.time + 0.01)
    const fastest = quick.speed.indexOf(Math.max(...quick.speed))
    expect(quick.gear[5]!).toBeLessThan(quick.gear[fastest]!)
    // Braking into the hairpin, already down the box.
    expect(quick.gear.at(-2)!).toBeLessThan(quick.gear[fastest]!)
  })

  it("boosts torque by a turbo's boost, held to its wastegate", () => {
    const c = car({
      gears: oneGear,
      engine: {
        torque: { x: [0, 10000], y: [200, 200] },
        limiter: 20000,
        idle: 0,
        inertia: 0,
        turbos: [{ maxBoost: 0.8, wastegate: 0.5, referenceRpm: 1000, gamma: 1 }],
      },
    })
    expect(top(c, straight(20000))).toBeCloseTo(Math.sqrt((2667 * 1.5) / (0.5 * 1.2 * 0.6)), 0)
  })

  it("counts only the stretches at the limiter as on it", () => {
    // Drag holds this car at 84.8 m/s, 11,000 rpm in its one gear: 95% of a 11,580 rpm limiter.
    const v = Math.sqrt(2667 / (0.5 * 1.2 * 0.6))
    const rpm = ((v / 0.3) * 4 * 60) / (2 * Math.PI)
    const c = car({
      gears: oneGear,
      engine: {
        torque: { x: [0, 20000], y: [200, 200] },
        limiter: rpm / 0.95,
        idle: 0,
        inertia: 0,
        turbos: [],
      },
    })
    expect(lap(c, straight(20000)).limiter).toBe(0)
  })

  it("pulls away on an engine with no torque at standstill, on the clutch, from idle", () => {
    const c = car({
      gears: oneGear,
      engine: {
        torque: { x: [0, 1000, 20000], y: [0, 200, 200] },
        limiter: 20000,
        idle: 1000,
        inertia: 0,
        turbos: [],
      },
    })
    expect(top(c, straight(20000))).toBeCloseTo(Math.sqrt(2667 / (0.5 * 1.2 * 0.6)), 0)
  })

  it("counts the tires' slip as drag while braking through a corner", () => {
    // Light brakes on grippy tires along a 200 m radius into a tight one: the slip in use helps slow the car.
    const c = car(
      { wings: [], brakes: { maxTorque: 150, frontShare: 0.5 } },
      { dxRef: 3, dyRef: 3, frictionLimitAngle: 8 },
    )
    const strong = { ...c, engine: { ...c.engine, torque: { x: [0, 20000], y: [2000, 2000] } } }
    const t = track([
      ...Array(300).fill({ ...flat, curvature: 1 / 200 }),
      ...Array(30).fill({ ...flat, curvature: 1 / 20 }),
    ])
    const { speed } = lap(strong, t)
    const slowing = speed.flatMap((v, i) => {
      const next = speed[i + 1]
      return next !== undefined && next < v - 1e-9 && i < 299
        ? [{ v: next, d: (v * v - next * next) / 4 }]
        : []
    })
    expect(slowing.length).toBeGreaterThan(20)
    for (const { v, d } of slowing.slice(1)) {
      const lateral = (1000 * v * v) / 200
      const slip = lateral * Math.sin((lateral / (3 * 1000 * G)) * ((8 * Math.PI) / 180))
      expect(d / (((2 * 150) / 0.3 + slip) / 1000)).toBeCloseTo(1, 2)
    }
  })

  it("refuses a track where no speed holds the car", () => {
    const steep = track(Array.from({ length: 100 }, () => ({ ...flat, bank: 1 })))
    expect(() => lap(car({ wings: [] }, { dxRef: 0.3, dyRef: 0.3 }), steep)).toThrow(
      /no speed holds the car 0 m/,
    )
  })

  it("speeds up the wheels, engine and gearbox along with the car", () => {
    // 2667 N of drive and nothing against it; 4 wheels of 1 kg m^2 on 0.3 m, and
    // 0.12 kg m^2 turning at 13.3 radians a meter.
    const c = car(
      {
        gears: oneGear,
        wings: [],
        gearboxInertia: 0.02,
        engine: {
          torque: { x: [0, 1e6], y: [200, 200] },
          limiter: 1e6,
          idle: 0,
          inertia: 0.1,
          turbos: [],
        },
      },
      { angularInertia: 1, dxRef: 3, dyRef: 3 },
    )
    const seen = accelerations(lap(c, hairpinThen(400)).speed, 2).filter(
      (x) => x.i > 20 && x.i < 100,
    )
    expect(seen.length).toBeGreaterThan(50)
    for (const { a } of seen)
      expect(a).toBeCloseTo(2667 / (1000 + 4 / 0.09 + 0.12 * (4 / 0.3) ** 2), 2)
  })

  it("leaves the driven wheels and engine out of the mass when the tires, not the engine, set the pull", () => {
    // Front drive, nothing high, 1.2 grip: 0.6 x 1000 x 9.81 x 1.2 N of pull
    // moves the car and the rear wheels, 2 x 1 kg m^2 on 0.3 m.
    const c = gripLimited(
      {
        drive: "FWD",
        frontWeight: 0.6,
        cgHeight: 0,
        gearboxInertia: 0.02,
        engine: {
          ...car().engine,
          torque: { x: [0, 1e6], y: [20000, 20000] },
          limiter: 1e6,
          inertia: 0.1,
        },
      },
      { angularInertia: 1 },
    )
    for (const { a } of accelerations(lap(c, hairpinThen(400)).speed, 2).filter(
      (x) => x.i > 20 && x.i < 100,
    ))
      expect(a).toBeCloseTo((1.2 * 1000 * G * 0.6) / (1000 + 2 / 0.09), 2)
  })

  it.each([
    ["the tires, so no wheels count", 1e5, (1.2 * 1000 * G) / 1000],
    ["the brakes, so every wheel counts", 200, (2 * 200) / 0.3 / (1000 + 4 / 0.09)],
  ])("brakes as hard as %s", (_, torque, expected) => {
    const c = gripLimited(
      { cgHeight: 0, brakes: { maxTorque: torque, frontShare: 0.5 } },
      { angularInertia: 1 },
    )
    const { speed } = lap(c, hairpinThen(400))
    const slowing = speed.flatMap((v, i) => {
      const next = speed[i + 1]
      return next !== undefined && next < v - 1e-9 && i < speed.length - 5
        ? [(v * v - next * next) / 4]
        : []
    })
    expect(slowing.length).toBeGreaterThan(10)
    for (const d of slowing.slice(1)) expect(d / expected).toBeCloseTo(1, 2)
  })

  it("coasts through a shift with the engine out of the mass", () => {
    // A heavy flywheel, a second-long shift, and only drag acting meanwhile.
    const c = car(
      {
        gears: {
          kind: "each",
          gears: [3, 1].map((r) => ({
            choices: [{ label: "", ratio: r }],
            own: r,
            default: 0,
            snapped: false,
          })),
        },
        shiftUpMs: 1000,
        engine: {
          torque: { x: [0, 1e4], y: [200, 200] },
          limiter: 6000,
          idle: 0,
          inertia: 5,
          turbos: [],
        },
      },
      { angularInertia: 1 },
    )
    const { speed, gear } = lap(c, hairpinThen(600))
    const shift = gear.findIndex((g, i) => g === 2 && gear[i - 1] === 1)
    expect(shift).toBeGreaterThan(0)
    const v = speed[shift]!
    const next = speed[shift + 1]!
    const drag = 0.5 * 1.2 * 0.6 * v * v
    expect((v * v - next * next) / 4 / (drag / (1000 + 4 / 0.09))).toBeCloseTo(1, 1)
  })

  it("refuses a setup with no gears", () => {
    expect(() => simulate(car(), { gears: [], final: 4 }, straight(1000))).toThrow(
      /at least one gear/,
    )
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
    // Over a crest or through a dip, some sharp enough to lift the car off at 57 m/s.
    const vertical = between(-0.003, 0.003)
    for (let i = 0; i < len; i++) points.push({ curvature: bend, bank, grade, vertical })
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
        idle: 0,
        inertia: 0,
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
  // Drawn last, so the draws above keep their values: brakes of any split,
  // with ABS or without, spinning wheels, and now and then a big wing.
  const brakes = { maxTorque: between(300, 4000), frontShare: between(0, 1) }
  const abs = r() < 0.5
  const angularInertia = between(0, 2)
  const downforce = r() < 0.3 ? between(2, 8) : 1
  const [body, rear] = base.wings as [Car["wings"][number], Car["wings"][number]]
  return {
    c: {
      ...base,
      brakes,
      abs,
      tires: {
        front: { ...base.tires.front, angularInertia },
        rear: { ...base.tires.rear, angularInertia },
      },
      wings: [body, { ...rear, clGain: rear.clGain * downforce }],
    },
    t: track(points),
  }
}

describe("an axle braking without ABS, tire by tire", () => {
  it.each([
    // Alike, the two share the turn evenly to the end, and neither can turn alone.
    [
      "alike, to the grip their shares of the turn leave",
      { inside: 2000, outside: 2000 },
      0.6,
      1600,
      -1,
    ],
    // Braked to the inside's whole grip, the outside still turns the axle:
    // 3000 x sqrt(1 - (1000 / 3000)^2) = 2828 of the 2000 asked. Alone, it
    // brakes to 3000 x sqrt(1 - (2000 / 3000)^2).
    [
      "one lighter, to its whole grip, the other taking over the turn",
      { inside: 1000, outside: 3000 },
      0.5,
      1000,
      2236.068,
    ],
    // A lifted wheel locks at once; the other turns alone, braked to 3000 x sqrt(1 - 0.5^2).
    ["one lifted, the other alone", { inside: 0, outside: 3000 }, 0.5, 0, 2598.076],
  ])("brakes each wheel of a pair %s", (_, grip, use, held, locked) => {
    const w = wheelBraking(grip, grip, use)
    expect(w.held).toBeCloseTo(held, 2)
    expect(w.locked).toBeCloseTo(locked, 2)
  })

  it.each([
    ["in a turn, locking the light inside front", 1 / 40, 1, true],
    ["in a turn, locking the light inside rear", 1 / 40, 0, true],
    ["straight, never locking one alone", 0, 0.6, false],
  ])("brakes %s", (_, curvature, frontShare, slides) => {
    // High and narrow: braking through the arc for the hairpin, the inside
    // tires carry little, and locking them is worth more than sparing them.
    const t = track([
      ...Array(16).fill({ ...flat, curvature: 1 / 10 }),
      ...Array(150).fill({ ...flat, curvature }),
    ])
    const time = (falloff: number) =>
      lap(
        car(
          {
            cgHeight: 0.7,
            brakes: { maxTorque: 3000, frontShare },
            suspension: {
              front: { track: 1.2, spring: 60_000, arb: 20_000, hubMass: 20, rollCenter: 0 },
              rear: { track: 1.2, spring: 60_000, arb: 10_000, hubMass: 20, rollCenter: 0 },
            },
          },
          { falloff },
        ),
        t,
      ).time
    if (slides) expect(time(0.95)).toBeLessThan(time(0.5))
    else expect(time(0.95)).toBe(time(0.5))
  })

  it("never locks a tire that slides too little to pay", () => {
    // Braking through an arc for the hairpin, the front alone: holding both
    // turning beats sliding one at 5% of its grip, so how little it would keep
    // can't matter, though the inside tire is light enough to lock first.
    const t = track([
      ...Array(16).fill({ ...flat, curvature: 1 / 10 }),
      ...Array(150).fill({ ...flat, curvature: 1 / 40 }),
    ])
    const time = (falloff: number) =>
      lap(car({ brakes: { maxTorque: 3000, frontShare: 1 } }, { falloff }), t).time
    expect(time(0.05)).toBe(time(0.01))
    expect(time(0.95)).toBeLessThan(time(0.05))
  })

  it("slows as ABS would down a gentle bend its brakes can't hold it on", () => {
    // 10% down, brakes short of the slope: the car must enter slow enough to
    // reach the hairpin no faster than it can take it. Far from their grip,
    // the tires brake alike with ABS or without.
    const t = track([
      ...Array(16).fill({ ...flat, curvature: 1 / 10 }),
      ...Array(150).fill({ ...flat, grade: -0.1, curvature: 1 / 60 }),
    ])
    const speed = (abs: boolean) => {
      // An engine strong enough that the brakes alone set the speed.
      const engine = {
        torque: { x: [0, 1e6], y: [2e4, 2e4] },
        limiter: 1e6,
        idle: 0,
        inertia: 0,
        turbos: [],
      }
      const c = car({
        brakes: { maxTorque: 130, frontShare: 0.6 },
        abs,
        gears: oneGear,
        wings: [],
        engine,
      })
      return lap(c, t).speed
    }
    const without = speed(false)
    const withAbs = speed(true)
    expect(Math.max(...without.slice(16))).toBeGreaterThan(Math.min(...without.slice(16)) + 2)
    for (const [i, v] of without.entries()) expect(v).toBeCloseTo(withAbs[i]!, 9)
  })

  it.each([
    // The pair above, 1000 and 3000 of grip, half its cornering grip taken.
    ["below the lighter tire's grip, both turning", 500, { force: 1000, turning: 2 }],
    ["at the lighter tire's grip, the other turning", 1000, { force: 2000, turning: 1 }],
    ["past it, the lighter sliding at 90%", 1500, { force: 2400, turning: 1 }],
    ["as hard as the other turns alone", 2236.068, { force: 3136.068, turning: 0 }],
    ["harder than that", 2500, undefined],
  ])("brakes an axle %s", (_, b, expected) => {
    const w = { weaker: 1000, stronger: 3000, held: 1000, locked: 2236.068 }
    expect(braked(w, 0.9, b)).toEqual(expected)
  })

  it("brakes an axle held back by the turn with both tires at their grip, and no harder", () => {
    const w = { weaker: 1000, stronger: 3000, held: 900, locked: -1 }
    expect([braked(w, 0.9, 900), braked(w, 0.9, 950)]).toEqual([
      { force: 1800, turning: 0 },
      undefined,
    ])
  })

  it("brakes each wheel as hard as the pair can while still turning, and no harder", () => {
    const r = random(7)
    let limited = 0
    for (let k = 0; k < 2000; k++) {
      const along = { inside: 4000 * r(), outside: 4000 * r() }
      const across = {
        inside: along.inside * (0.8 + 0.4 * r()),
        outside: along.outside * (0.8 + 0.4 * r()),
      }
      const use = r()
      const turn = use * (across.inside + across.outside)
      const w = wheelBraking(along, across, use)
      const weaker = Math.min(along.inside, along.outside)
      const holds = (b: number) =>
        across.inside * Math.sqrt(1 - (b / along.inside) ** 2) +
        across.outside * Math.sqrt(1 - (b / along.outside) ** 2)
      // No less than equal shares of the turn allow, and no more than the weaker's grip.
      expect(w.held).toBeGreaterThanOrEqual(weaker * Math.sqrt(1 - use * use) * (1 - 1e-9))
      expect(w.held).toBeLessThanOrEqual(weaker)
      // Short of the weaker's grip only where the turn sets it: there, exactly.
      if (w.held < weaker * (1 - 1e-9)) {
        limited++
        expect(holds(w.held) / turn).toBeCloseTo(1, 6)
      } else expect(holds(weaker)).toBeGreaterThanOrEqual(turn * (1 - 1e-9))
    }
    expect(limited).toBeGreaterThan(200)
  })
})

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
      // Weight adds grip too, which beats what doesn't grow with it: aero drag,
      // rolling resistance, a free wheel's spin. Without those it only costs.
      const bare = (x: Car["tires"]["front"]) => ({
        ...x,
        rollingResistance0: 0,
        rollingResistance1: 0,
        angularInertia: 0,
      })
      const plain = { ...c, tires: { front: bare(c.tires.front), rear: bare(c.tires.rear) } }
      expect(lap(plain, t, { drag: 0, ballast: 100 }).time).toBeGreaterThanOrEqual(
        lap(plain, t, { drag: 0 }).time - 1e-9,
      )
      expect(lap({ ...c, shiftUpMs: c.shiftUpMs + 200 }, t).time).toBeGreaterThanOrEqual(
        base - 1e-9,
      )
      expect(top(c, t, { drag: 1.3 })).toBeLessThanOrEqual(top(c, t) + 1e-9)
    },
  )

  it.each(seeds)("seed %d: the lap is finite, at speeds that are", (seed) => {
    const { c, t } = randomCase(seed)
    const { time, speed } = lap(c, t)
    expect(Number.isFinite(time) && time > 0).toBe(true)
    expect(speed.every((v) => Number.isFinite(v) && v > 0)).toBe(true)
  })

  it.each(seeds)("seed %d: a lap comes out the same whatever laps ran before it", (seed) => {
    const { c: base, t } = randomCase(seed)
    const rear = { ...base.wings[1]!, setting: { setting: "WING_1", min: 0, max: 10, step: 1 } }
    const c = { ...base, wings: [base.wings[0]!, rear] }
    const runs: [Setup, SimOptions][] = [
      [ownSetup(c), {}],
      [ownSetup(c), { fuel: 40 }],
      [ownSetup(c), { ballast: 80 }],
      [ownSetup(c), { grip: 0.8 }],
      [ownSetup(c), { cornerGrip: { x: [10, 40], y: [0.8, 1] } }],
      [{ ...ownSetup(c), wingAngles: { WING_1: 0 } }, {}],
      [{ ...ownSetup(c), wingAngles: { WING_1: 10 } }, {}],
      [
        { ...ownSetup(c), frontShare: 0.3 },
        { tow: 0.4, power: 1.1 },
      ],
    ]
    for (const [setup, o] of runs) simulate(c, setup, t, o)
    for (const [setup, o] of runs)
      expect(simulate(c, setup, t, o)).toEqual(
        simulate(structuredClone(c), setup, structuredClone(t), o),
      )
  })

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
