/**
 * A quasi-steady-state lap: the car as a point mass on the racing line, at
 * each point as fast as the corner allows, accelerating from the corners as
 * hard as the engine and tires allow, and braking for them as late as the
 * brakes and tires allow. The standard tool for gearing and top-speed
 * questions; it knows nothing of transients, so dampers and how a car turns
 * in are outside it. Springs and bars count only as they split the load
 * moved across each axle in a steady turn.
 *
 * Readings of AC's data this assumes, for calibration to confirm or scale:
 * - `power.lut` is torque at the wheels' drive before gearing, with no further loss;
 * - a turbo multiplies it by 1 + boost, boost rising as (rpm / REFERENCE_RPM)^GAMMA to MAX_BOOST,
 *   held to WASTEGATE;
 * - a wing's positive CL presses the car down;
 * - grip at a tire's load is `D_REF x (Fz / FZ0)^(LS_EXP - 1)`, or `D*_CURVE`'s by load where the tire has one;
 * - rolling resistance per tire is `ROLLING_RESISTANCE_0 + ROLLING_RESISTANCE_1 x v^2` newtons;
 * - `MAX_TORQUE` is each wheel's brake torque, times `FRONT_SHARE` at the front and the rest at the rear;
 * - `electronics.ini` `[ABS] PRESENT=1` lets each axle brake to its own grip;
 * - without ABS, a locked tire slides at `FALLOFF_LEVEL` of its peak grip;
 * - the engine burns rpm x throttle x `CONSUMPTION` / 1000 liters a second, as Kunos' car.ini notes say;
 * - the limiter, cutting in and out, holds the car at its rpm;
 * - `SPRING_RATE` is a wheel rate, and `HUB_MASS` each wheel's, counted in `TOTALMASS`;
 * - an anti-roll bar pushes each wheel by its rate times the difference in their travel;
 * - the roll centers are at the ground;
 * - `BASEY` places the wheels against the whole car's center of gravity.
 */

import { type Car, type Lut, lut, type Suspension, type Tire } from "./car.js"
import type { LapTrack, TrackPoint } from "./track.js"

const G = 9.81
const AIR_DENSITY = 1.2
const FUEL_KG_PER_L = 0.75
/** Fast enough that no car here is limited by it rather than by its engine or drag. */
const TOP_SPEED_CAP = 150
/** Enough laps from rest for any car here to settle on the shortest loop. */
/** Each step down a scan for the highest speed a corner holds, as a share of the last. */
const SCAN = 0.97
/** Lateral acceleration, m/s^2, too small to need the tires. */
const DRIFT = 0.05
const MAX_LAPS = 2000

/** The ratios a setup runs. */
export interface Setup {
  gears: number[]
  final: number
  /** Share of the brakes' torque at the front; the car's own when absent. */
  frontShare?: number
  /** Degrees, by the setup.ini section that sets each wing; a wing's own where absent. */
  wingAngles?: Record<string, number>
}

export interface SimOptions {
  /** Liters aboard; the car's default when absent. */
  fuel?: number
  /** Kilograms added, as ACSM's ballast adds them. */
  ballast?: number
  /** Share of aero drag the car ahead takes away, 0 to 1. */
  tow?: number
  /** Calibration: torque, aero drag and tire grip multipliers, 1 when absent. */
  power?: number
  drag?: number
  grip?: number
  /** Calibration: cornering grip's multiplier by speed, m/s, on top of `grip`. */
  cornerGrip?: Lut
}

export interface Lap {
  time: number
  /** Per track point: speed (m/s), gear (1-based) and rpm. */
  speed: number[]
  gear: number[]
  rpm: number[]
  /** Share of the lap's distance spent on the limiter. */
  limiter: number
  /** Per track point: the throttle, 0 to 1. */
  gas: number[]
  /** Per track point: speeding up flat out, as hard as the engine or the driven tires allow, off the limiter. */
  pulling: boolean[]
  /** Per track point: the most the driven tires can pull, newtons. */
  traction: number[]
  /** Per track point: the speed held to a limit, a corner's, the brakes' or the limiter's, past which more speed earlier doesn't carry. */
  held: boolean[]
  /** Liters the lap burns, where the car gives its consumption. */
  fuel?: number
}

/** The ratios the car runs with no setup loaded. */
export function ownSetup(car: Car): Setup {
  const gears = car.gears.kind === "each" ? car.gears.gears.map((g) => g.own) : car.gears.own
  return { gears, final: car.final.own }
}

/** How the track leans and turns at a point, as the forces need it. */
export interface Shape {
  cos: number
  sin: number
  k: number
  slope: number
  vertical: number
}

export function shape(p: TrackPoint): Shape {
  return {
    cos: Math.cos(p.bank),
    sin: Math.sin(p.bank),
    k: p.curvature,
    slope: Math.atan(p.grade),
    vertical: p.vertical,
  }
}

/** What's left of an axle's grip for driving or braking once the corner takes its share. */
const ellipse = (capacity: number, use: number) =>
  capacity * Math.sqrt(Math.max(0, 1 - Math.min(1, use) ** 2))

/** A tire pair's grip, N, outside and inside the turn. */
export interface Pair {
  outside: number
  inside: number
}

/** How an axle's wheels can brake without ABS; see `wheelBraking`. */
export interface WheelBraking {
  /** The weaker tire's grip along the road: the most either wheel brakes before it locks. */
  weaker: number
  stronger: number
  /** The most each wheel brakes with both tires turning. */
  held: number
  /** The most the stronger wheel brakes with the weaker locked, the stronger turning alone; -1 where it can't. */
  locked: number
}

/**
 * How hard each wheel of an axle can brake without ABS, both braked alike,
 * with each tire's grip `along` the road and `across` it, and `use` of the
 * axle's cornering grip taken. Both tires run at one slip angle, so as
 * braking takes one's grip the other takes over its share of the turn.
 */
export function wheelBraking(along: Pair, across: Pair, use: number): WheelBraking {
  const insideWeaker = along.inside <= along.outside
  const turn = use * (across.inside + across.outside)
  const weakAcross = insideWeaker ? across.inside : across.outside
  const strongAcross = insideWeaker ? across.outside : across.inside
  const weaker = insideWeaker ? along.inside : along.outside
  const stronger = insideWeaker ? along.outside : along.inside
  let held = weaker
  // Braked by b, the weaker keeps s = sqrt(1 - (b / weaker)^2) of its
  // cornering grip and the other sqrt(1 - r2 (1 - s^2)). The turn the two
  // hold rises with s and bends upward, so Newton from equal shares, which
  // hold it, closes in from above.
  const r2 = (weaker / stronger) ** 2
  if (weaker > 0 && strongAcross * Math.sqrt(1 - r2) < turn) {
    let s = use
    for (let j = 0; j < 50; j++) {
      const other = Math.sqrt(1 - r2 + r2 * s * s)
      const gap = weakAcross * s + strongAcross * other - turn
      if (gap <= 1e-9 * turn) break
      s -= gap / (weakAcross + (strongAcross * r2 * s) / other)
    }
    held = weaker * Math.sqrt(1 - s * s)
  }
  const alone = strongAcross > 0 ? turn / strongAcross : Number.POSITIVE_INFINITY
  return { weaker, stronger, held, locked: alone <= 1 ? ellipse(stronger, alone) : -1 }
}

/**
 * An axle braked by b a wheel, given how its wheels can brake: its brake
 * force and how many of its wheels still turn with the road, or undefined
 * where it can't hold its turn. Past the weaker tire's grip, that tire locks
 * and slides at `falloff` of it, where the other can turn the axle alone. A
 * wheel at its tire's grip doesn't turn with the road: its brake, not the
 * tire, slows it.
 */
export function braked(w: WheelBraking, falloff: number, b: number) {
  if (b <= w.held)
    return {
      force: 2 * b,
      // At the limit: both tires at their grip where the turn sets it, else the weaker.
      turning: b < w.held ? 2 : w.held < w.weaker ? 0 : b < w.stronger ? 1 : 0,
    }
  if (b > w.weaker && b <= w.locked)
    return { force: falloff * w.weaker + b, turning: b < w.locked ? 1 : 0 }
  return undefined
}

/** The forces on a car in a setup, shared by a lap and by a calibration against real ones. */
export function forces(car: Car, setup: Setup, o: SimOptions = {}) {
  if (setup.gears.length === 0) throw new Error("a setup needs at least one gear")
  const m = car.mass + (o.fuel ?? car.fuel.liters) * FUEL_KG_PER_L + (o.ballast ?? 0)
  const power = o.power ?? 1
  const dragScale = (o.drag ?? 1) * (1 - (o.tow ?? 0))
  const grip = o.grip ?? 1
  const driven =
    car.drive === "FWD"
      ? [car.tires.front]
      : car.drive === "RWD"
        ? [car.tires.rear]
        : [car.tires.front, car.tires.rear]
  const radius = driven.reduce((r, t) => r + t.radius, 0) / driven.length
  const rearZ = -car.wheelbase * car.frontWeight

  // Wings at their static angles and heights; per unit of dynamic pressure.
  let cla = 0
  let cda = 0
  let claFront = 0
  for (const w of car.wings) {
    const angle = (w.setting && setup.wingAngles?.[w.setting.setting]) ?? w.angle
    const height = Math.max(0, car.cgHeight + w.position[1])
    const area = w.chord * w.span
    const cl = (w.cl ? lut(w.cl, angle) : 0) * w.clGain * (w.clHeight ? lut(w.clHeight, height) : 1)
    const cd = (w.cd ? lut(w.cd, angle) : 0) * w.cdGain * (w.cdHeight ? lut(w.cdHeight, height) : 1)
    cla += cl * area
    cda += cd * area
    // A wing behind the rear axle lifts the front, as one ahead of the front lifts the rear.
    claFront += (cl * area * (w.position[2] - rearZ)) / car.wheelbase
  }
  const q = (v: number) => 0.5 * AIR_DENSITY * v * v
  const drag = (v: number) => q(v) * cda * dragScale
  const rolling = (v: number) => 2 * (rr(car.tires.front, v) + rr(car.tires.rear, v))

  /** Load on each tire of the front and rear axles, given longitudinal acceleration a and normal acceleration n. */
  const loads = (v: number, n: number, a: number): [number, number] => {
    const transfer = (m * a * car.cgHeight) / car.wheelbase
    // With one axle lifted, the other carries everything.
    const total = Math.max(0, m * n + q(v) * cla)
    const front = Math.min(total, Math.max(0, m * n * car.frontWeight + q(v) * claFront - transfer))
    return [front / 2, (total - front) / 2]
  }
  const mu = (t: Tire, fz: number, lateral: boolean) => {
    const [ref, exp, table] = lateral
      ? [t.dyRef, t.lsExpY, t.dyCurve]
      : [t.dxRef, t.lsExpX, t.dxCurve]
    if (!(fz > 0)) return 0
    return grip * (table ? lut(table, fz) : ref * (fz / t.fz0) ** (exp - 1))
  }

  // Lateral load transfer. The hubs' mass rolls with the wheels, its moment
  // straight onto the tires. The body's moment about its roll axis splits
  // between the axles by their roll stiffness; what lies below the axis goes
  // through the arms, to each axle by its share of the body's weight.
  const { front: sf, rear: sr } = car.suspension
  const hubs = { front: 2 * sf.hubMass, rear: 2 * sr.hubMass }
  const sprung = m - hubs.front - hubs.rear
  // A center of gravity set below the hubs leaves no body above them to roll.
  const sprungHeight = Math.max(
    0,
    (m * car.cgHeight - hubs.front * car.tires.front.radius - hubs.rear * car.tires.rear.radius) /
      sprung,
  )
  const bodyFront = (m * car.frontWeight - hubs.front) / sprung
  const axis = bodyFront * sf.rollCenter + (1 - bodyFront) * sr.rollCenter
  /** N m a radian: springs and bar together, in series with the tires. */
  const stiffness = (s: Suspension, t: Tire) => {
    const body = (s.spring / 2 + s.arb) * s.track ** 2
    const tires = (t.rate / 2) * s.track ** 2
    return (body * tires) / (body + tires)
  }
  const kf = stiffness(sf, car.tires.front)
  const kr = stiffness(sr, car.tires.rear)
  /**
   * Load each axle's outside tire gains, and its inside loses (or the other way when negative), turning at
   * `lateral` with `front` and `rear` on each tire. An axle with a tire
   * lifted takes no more: the rest of the roll goes to the other. With the
   * roll axis above the body's weight, the tire that lifts is the outside.
   */
  const transfer = (front: number, rear: number, lateral: number) => {
    const a = Math.abs(lateral)
    const roll = sprung * a * (sprungHeight - axis)
    let f =
      (roll * (kf / (kf + kr)) +
        sprung * a * bodyFront * sf.rollCenter +
        hubs.front * a * car.tires.front.radius) /
      sf.track
    let r =
      (roll * (kr / (kf + kr)) +
        sprung * a * (1 - bodyFront) * sr.rollCenter +
        hubs.rear * a * car.tires.rear.radius) /
      sr.track
    const lift = (x: number, load: number) => Math.max(-load, Math.min(load, x))
    // What one axle can't carry goes to the other, and what that one then
    // can't goes back: the moment is kept whenever the two together can.
    let spill = f - lift(f, front)
    f = lift(f, front)
    r += (spill * sf.track) / sr.track
    spill = r - lift(r, rear)
    r = lift(r, rear)
    f = lift(f + (spill * sr.track) / sf.track, front)
    return { front: f, rear: r }
  }
  /**
   * A tire's grip force by its load, sideways or along: `mu` x load, with
   * the curve's constant worked out once, as a lap asks for it most of all.
   */
  const holding = (t: Tire, sideways: boolean) => {
    const [ref, exp, table] = sideways
      ? [t.dyRef, t.lsExpY, t.dyCurve]
      : [t.dxRef, t.lsExpX, t.dxCurve]
    if (table) return (fz: number) => (fz > 0 ? grip * lut(table, fz) * fz : 0)
    const k = grip * ref * t.fz0 ** (1 - exp)
    if (exp === 1) return (fz: number) => (fz > 0 ? k * fz : 0)
    return (fz: number) => (fz > 0 ? k * fz ** exp : 0)
  }
  const holds = {
    sideways: { front: holding(car.tires.front, true), rear: holding(car.tires.rear, true) },
    along: { front: holding(car.tires.front, false), rear: holding(car.tires.rear, false) },
  }
  // The braking solve asks for both ways at once: the load moved is the same.
  let last = {
    front: Number.NaN,
    rear: Number.NaN,
    lateral: Number.NaN,
    moved: { front: 0, rear: 0 },
  }
  /** Each tire's grip, turning at `lateral` with `front` and `rear` on each tire. */
  const tireGrip = (front: number, rear: number, lateral: number, sideways: boolean) => {
    if (front !== last.front || rear !== last.rear || lateral !== last.lateral)
      last = { front, rear, lateral, moved: transfer(front, rear, lateral) }
    const { moved } = last
    const hold = sideways ? holds.sideways : holds.along
    return {
      front: { outside: hold.front(front + moved.front), inside: hold.front(front - moved.front) },
      rear: { outside: hold.rear(rear + moved.rear), inside: hold.rear(rear - moved.rear) },
    }
  }
  /** Each axle's grip, its two tires' together. */
  const axleGrip = (front: number, rear: number, lateral: number, sideways: boolean) => {
    const g = tireGrip(front, rear, lateral, sideways)
    return { front: g.front.outside + g.front.inside, rear: g.rear.outside + g.rear.inside }
  }
  /**
   * The share of each axle's cornering grip, at the calibrated grip of a
   * corner taken at `cornerSpeed`, that a lateral acceleration takes. Each
   * axle turns the mass over it, by where the center of gravity is: aero
   * adds load, not turn. Infinite on an axle with no grip that must turn.
   */
  const axleUse = (front: number, rear: number, lateral: number, cornerSpeed: number) => {
    const scale = o.cornerGrip ? lut(o.cornerGrip, cornerSpeed) : 1
    const capacity = axleGrip(front, rear, lateral, true)
    const of = (held: number, share: number) => {
      const need = m * Math.abs(lateral) * share
      return held > 0 ? need / (held * scale) : need > 0 ? Number.POSITIVE_INFINITY : 0
    }
    return {
      front: of(capacity.front, car.frontWeight),
      rear: of(capacity.rear, 1 - car.frontWeight),
    }
  }
  /** The most the driven axles can pull, each with what its own share of the turn leaves. */
  const traction = (
    f: number,
    r: number,
    lateral: number,
    use: { front: number; rear: number },
  ) => {
    const capacity = axleGrip(f, r, lateral, false)
    return (
      (car.drive !== "RWD" ? ellipse(capacity.front, use.front) : 0) +
      (car.drive !== "FWD" ? ellipse(capacity.rear, use.rear) : 0)
    )
  }
  /** Drag from the tires' slip angle: each axle's lateral force tilted back by the angle the grip in use there needs. */
  const cornering = (lateral: number, use: { front: number; rear: number }) => {
    const tilt = (t: Tire, share: number, u: number) =>
      m *
      Math.abs(lateral) *
      share *
      Math.sin(Math.min(1, u) * t.frictionLimitAngle * (Math.PI / 180))
    return (
      tilt(car.tires.front, car.frontWeight, use.front) +
      tilt(car.tires.rear, 1 - car.frontWeight, use.rear)
    )
  }

  /** Acceleration toward the line's left the tires must supply at v, and the surface's normal acceleration. */
  const need = (p: Shape, v: number) => {
    const centripetal = v * v * p.k
    // Through a dip the road pushes up harder, as if gravity grew; over a crest, less.
    const gravity = G * Math.cos(p.slope) + v * v * p.vertical
    return {
      lateral: centripetal * p.cos - gravity * p.sin,
      normal: gravity * p.cos + centripetal * p.sin,
    }
  }
  const overall = setup.gears.map((g) => g * setup.final)
  const rpmAt = (v: number, gear: number) => (v / radius) * overall[gear]! * (60 / (2 * Math.PI))
  // Below idle the clutch slips and holds the engine there, as pulling away does.
  const torque = (engineRpm: number) => {
    const rpm = Math.max(engineRpm, car.engine.idle)
    const boost = car.engine.turbos.reduce(
      (b, t) =>
        b + Math.min(t.wastegate, t.maxBoost * Math.min(1, (rpm / t.referenceRpm) ** t.gamma)),
      0,
    )
    return lut(car.engine.torque, rpm) * (1 + boost) * power
  }
  /** Drive force at the wheels in a gear, up to the limiter. */
  const force = (v: number, gear: number) =>
    (torque(Math.min(rpmAt(v, gear), car.engine.limiter)) * overall[gear]!) / radius
  /** The tires' slip drag at v, holding speed. */
  const slip = (p: Shape, v: number) => {
    const { lateral, normal } = need(p, v)
    const [f, r] = loads(v, normal, 0)
    return cornering(lateral, axleUse(f, r, lateral, v))
  }
  const climb = (p: Shape) => m * G * Math.sin(p.slope)
  const wheel = (t: Tire) => t.angularInertia / t.radius ** 2
  /**
   * The mass a change of speed moves: the car's, the turning of the wheels
   * that roll with the road (`turning` counts them on each axle), and the
   * engine's and gearbox's through gearing of `k` radians a meter (0 with the
   * clutch out). A wheel whose tire is at its grip doesn't count: it spins up
   * or locks on the torque past what the road takes, and so does an engine
   * driving it.
   */
  const inertial = (k: number, turning = { front: 2, rear: 2 }) =>
    m +
    wheel(car.tires.front) * turning.front +
    wheel(car.tires.rear) * turning.rear +
    (car.engine.inertia + car.gearboxInertia) * k * k
  /** The engine's radians a meter in a gear. */
  const gearing = (gear: number) => (rpmAt(1, gear) * 2 * Math.PI) / 60
  return {
    m,
    radius,
    inertial,
    gearing,
    overall,
    rpmAt,
    torque,
    force,
    drag,
    rolling,
    loads,
    mu,
    transfer,
    axleUse,
    axleGrip,
    tireGrip,
    traction,
    cornering,
    need,
    slip,
    climb,
  }
}

/** Each track's shapes, as forces take them. */
const shapes = new WeakMap<LapTrack, Shape[]>()
/**
 * Each point's corner limit by car and track, for the inputs it depends on:
 * mass, aero and grip. A search runs thousands of laps that differ only in
 * gearing or brake balance, and bisecting every point's limit again was most
 * of each lap's cost. A Car or LapTrack is never changed once made, so the
 * objects themselves key it.
 */
const limits = new WeakMap<Car, WeakMap<LapTrack, Map<string, number[]>>>()

export function simulate(car: Car, setup: Setup, track: LapTrack, o: SimOptions = {}): Lap {
  const model = forces(car, setup, o)
  const {
    m,
    overall,
    rpmAt,
    force,
    drag,
    rolling,
    loads,
    axleUse,
    axleGrip,
    tireGrip,
    traction,
    cornering,
  } = model
  const { points, step: ds } = track
  const n = points.length
  let geometry = shapes.get(track)
  if (!geometry) {
    geometry = points.map(shape)
    shapes.set(track, geometry)
  }
  const need = (i: number, v: number) => model.need(geometry[i]!, v)
  /** Share of the more used axle's lateral grip in use at v, at zero longitudinal acceleration. */
  const lateralUse = (i: number, v: number) => {
    const { lateral, normal } = need(i, v)
    // Unloaded over a crest, a car that needs next to no turn flies on: at
    // DRIFT it strays centimeters in its second or so off the ground.
    if (Math.abs(lateral) < DRIFT) return 0
    const [f, r] = loads(v, normal, 0)
    const use = axleUse(f, r, lateral, v)
    return Math.max(use.front, use.rear)
  }

  // The fastest each point can be taken, bisected up from a speed that holds:
  // on banking, the speed the banking alone turns the car at, which needs no
  // grip; elsewhere, a crawl. On banking steeper than the tires grip, a car
  // too slow slides down, so a speed below that one may not hold.
  const scan: number[] = []
  if (o.cornerGrip) {
    for (let v = TOP_SPEED_CAP * SCAN; v > 1; v *= SCAN) scan.push(v)
    scan.push(...o.cornerGrip.x.filter((x) => x > 0 && x < TOP_SPEED_CAP))
    scan.sort((a, b) => b - a)
  }
  const byTrack = limits.get(car) ?? new WeakMap<LapTrack, Map<string, number[]>>()
  limits.set(car, byTrack)
  const byInputs = byTrack.get(track) ?? new Map<string, number[]>()
  byTrack.set(track, byInputs)
  const inputs = JSON.stringify([o.fuel, o.ballast, o.grip, o.cornerGrip, setup.wingAngles])
  const corner =
    byInputs.get(inputs) ??
    points.map((_, i) => {
      if (lateralUse(i, TOP_SPEED_CAP) <= 1) return TOP_SPEED_CAP
      const p = geometry[i]!
      const still = (G * p.sin * Math.cos(p.slope)) / (p.k * p.cos - p.vertical * p.sin)
      const neutral = p.k * p.sin > 0 && still > 0 && Number.isFinite(still) ? Math.sqrt(still) : 0
      let lo = Math.min(neutral, TOP_SPEED_CAP)
      if (lateralUse(i, lo) > 1)
        throw new Error(`no speed holds the car ${points[i]!.s.toFixed(0)} m round the lap`)
      let hi = TOP_SPEED_CAP
      // Grip calibrated to rise with corner speed can hold a band of speeds
      // above one that doesn't: the corner's limit is the top of the highest.
      // A band's edges lie on the curve's points or between steps of the scan.
      if (o.cornerGrip)
        for (const v of scan.filter((v) => v > lo)) {
          if (lateralUse(i, v) <= 1) {
            lo = v
            break
          }
          hi = v
        }
      for (let k = 0; k < 50; k++) {
        const mid = (lo + hi) / 2
        if (lateralUse(i, mid) <= 1) lo = mid
        else hi = mid
      }
      return lo
    })
  byInputs.set(inputs, corner)

  /** The same, but none from a gear already on its limiter, so the choice moves up. */
  const drive = (v: number, gear: number) =>
    rpmAt(v, gear) >= car.engine.limiter * (1 - 1e-9) ? 0 : force(v, gear)
  const bestGear = (v: number) => {
    let best = 0
    for (let g = 1; g < overall.length; g++) if (drive(v, g) > drive(v, best)) best = g
    // On the limiter in every gear, stay in the tallest.
    return drive(v, best) > 0 ? best : overall.length - 1
  }

  /**
   * Each axle's share of its cornering grip in use at a point, with the load
   * as it is at a steady speed, as each corner's limit is found. Driving out
   * of a corner, the load the last step's acceleration moved would turn
   * what's left for traction steeply near an axle's limit; fed back step to
   * step, a lap can swing between two ends and never settle.
   */
  const steadyUse = (i: number, v: number, normal: number, lateral: number) => {
    const [f, r] = loads(v, normal, 0)
    return axleUse(f, r, lateral, corner[i]!)
  }

  // Forward: as hard as the engine and the driven tires allow, round until a
  // lap ends as the last did. From the slowest corner's limit, or from rest
  // when no corner limits the car.
  const slowest = Math.min(...corner)
  const start = corner.indexOf(slowest)
  const forward = new Array<number>(n).fill(0)
  const gearAt = new Array<number>(n).fill(0)
  let v = slowest < TOP_SPEED_CAP ? slowest : 0
  let gear = bestGear(v)
  let shifting = 0
  let a = 0
  for (let k = 0, settled = [Number.NaN, 0, 0]; ; k++) {
    const i = (start + k) % n
    if (i === start) {
      // Settled when a lap ends as the last did, mid-shift and gear included.
      const state = [v, gear, shifting]
      if (state.every((x, j) => Math.abs(x - settled[j]!) < 1e-9)) break
      if (k >= MAX_LAPS * n) throw new Error(`the lap didn't settle in ${MAX_LAPS} laps`)
      settled = state
    }
    const capped = v > corner[i]!
    v = Math.min(v, corner[i]!)
    forward[i] = v
    // Accelerating, only ever up a gear, once a shift is done: losing drive
    // mid-shift would otherwise call for a lower gear and another shift. A
    // corner that sets the speed is where a driver goes down.
    const wanted = bestGear(v)
    if (capped && wanted < gear) gear = wanted
    else if (wanted > gear && shifting === 0) {
      shifting = car.shiftUpMs / 1000
      gear = wanted
    }
    gearAt[i] = gear
    const { lateral, normal } = need(i, v)
    const [f, r] = loads(v, normal, a)
    const use = steadyUse(i, v, normal, lateral)
    const grip = traction(f, r, lateral, use)
    const limitSpeed = car.engine.limiter / rpmAt(1, gear)
    const over = v > limitSpeed * (1 + 1e-9)
    const slipping = force(v, gear) > grip
    const push = shifting > 0 || over ? 0 : Math.min(force(v, gear), grip)
    const resist =
      drag(v) + rolling(v) + cornering(lateral, use) + m * G * Math.sin(geometry[i]!.slope)
    const spinning = !shifting && !over && slipping
    a =
      (push - resist) /
      model.inertial(shifting > 0 || spinning ? 0 : model.gearing(gear), {
        front: spinning && car.drive !== "RWD" ? 0 : 2,
        rear: spinning && car.drive !== "FWD" ? 0 : 2,
      })
    const dt = ds / Math.max(v, 0.1)
    shifting = Math.max(0, shifting - dt)
    const next = Math.sqrt(Math.max(0, v * v + 2 * a * ds))
    v = push > 0 && next > limitSpeed ? limitSpeed : next
  }

  // Backward: as late as the brakes and tires allow, round twice, as a braking
  // zone can run back past the start when drag through a long corner has left
  // the car slower than the corner's limit.
  const speed = forward.slice()
  const share = setup.frontShare ?? car.brakes.frontShare
  const frontBrake = (2 * car.brakes.maxTorque * share) / car.tires.front.radius
  const rearBrake = (2 * car.brakes.maxTorque * (1 - share)) / car.tires.rear.radius
  for (let k = 0; k <= 2 * n; k++) {
    const i = (((start - k) % n) + n) % n
    const vi = speed[(i + 1) % n]!
    const { lateral, normal } = need(i, vi)
    /** The deceleration the brakes and tires give with load moved forward by `d`. */
    const braking = (d: number) => {
      const [f, r] = loads(vi, normal, -d)
      const use = axleUse(f, r, lateral, corner[i]!)
      // Braking harder takes load from the rear: past where it holds its share
      // of the turn the car spins, so no deceleration there is open to it.
      if (use.front > 1 || use.rear > 1) return 0
      const resist =
        drag(vi) + rolling(vi) + cornering(lateral, use) + m * G * Math.sin(geometry[i]!.slope)
      // A wheel held at its grip doesn't slow its own spin through the tire:
      // the brake does. Braking, the engine's spinning down isn't counted: its
      // own drag is left out too.
      if (car.abs) {
        const capacity = axleGrip(f, r, lateral, false)
        const frontGrip = ellipse(capacity.front, use.front)
        const rearGrip = ellipse(capacity.rear, use.rear)
        return (
          (Math.min(frontBrake, frontGrip) + Math.min(rearBrake, rearGrip) + resist) /
          model.inertial(0, {
            front: frontBrake < frontGrip ? 2 : 0,
            rear: rearBrake < rearGrip ? 2 : 0,
          })
        )
      }
      // Without, the driver presses as far as gives the most: up to where a
      // tire reaches its grip, or past where the weaker on an axle locks.
      const along = tireGrip(f, r, lateral, false)
      const across = tireGrip(f, r, lateral, true)
      const fw = wheelBraking(along.front, across.front, use.front)
      const rw = wheelBraking(along.rear, across.rear, use.rear)
      const fb = frontBrake / 2
      const rb = rearBrake / 2
      let most = Number.NEGATIVE_INFINITY
      // Each wheel's brake force at a pedal, set exactly where an axle's tire
      // reaches its grip: a pedal multiplied back can land past it.
      const at = (fp: number, rp: number) => {
        if (!(fp >= 0 && fp <= fb && rp >= 0 && rp <= rb)) return
        const fa = braked(fw, car.tires.front.falloff, fp)
        const ra = braked(rw, car.tires.rear.falloff, rp)
        if (!fa || !ra) return
        const wheels = { front: fa.turning, rear: ra.turning }
        most = Math.max(most, (fa.force + ra.force + resist) / model.inertial(0, wheels))
      }
      at(fb, rb)
      at(fw.held, (fw.held / fb) * rb)
      at(fw.locked, (fw.locked / fb) * rb)
      at((rw.held / rb) * fb, rw.held)
      at((rw.locked / rb) * fb, rw.locked)
      return most
    }
    // Skip the solve where even no braking at all leaves the car fast enough:
    // drag, rolling and the climb alone, on the mass that makes them least.
    // It's a lower bound because brake and slip forces are never negative; no
    // test can show a looser one, as any working brake dwarfs the difference.
    const unbraked = drag(vi) + rolling(vi) + m * G * Math.sin(geometry[i]!.slope)
    const bare = model.inertial(0, { front: 0, rear: 0 })
    const whole = model.inertial(0)
    const least = Math.min(unbraked / bare, unbraked / whole)
    if (speed[i]! <= Math.sqrt(Math.max(0, vi * vi + 2 * least * ds))) continue
    // The deceleration that moves just the load that allows it. Taken from
    // the step before, it can swing step to step without ABS: as load leaves
    // the rear, its grip falls, and with it everything the bias allows.
    // Between the least it could be and the most: every brake force whole and
    // the slip drag at its largest.
    let lo = least
    const top = frontBrake + rearBrake + unbraked + m * Math.abs(lateral)
    let hi = Math.max(top / bare, top / whole)
    // Finely: where an axle's share of the turn sets it, the deceleration
    // drops to nothing just past the answer, and a coarse one moves with
    // where the lap starts.
    for (let j = 0; j < 60 && hi - lo > 1e-6; j++) {
      const mid = (lo + hi) / 2
      if (braking(mid) > mid) lo = mid
      else hi = mid
    }
    const allowed = Math.sqrt(Math.max(0, vi * vi + 2 * lo * ds))
    speed[i] = Math.min(speed[i]!, allowed)
    // Braking, the driver goes down to the gear that pulls hardest at this speed.
    if (speed[i]! < forward[i]!) gearAt[i] = Math.min(gearAt[i]!, bestGear(speed[i]!))
  }

  let time = 0
  let limited = 0
  let fuel = 0
  const gas: number[] = []
  const pulls: boolean[] = []
  const held: boolean[] = []
  const tractions: number[] = []
  const rpm = speed.map((s, i) => rpmAt(s, gearAt[i]!))
  for (let i = 0; i < n; i++) {
    const v = speed[i]!
    const next = speed[(i + 1) % n]!
    const dt = ds / Math.max((v + next) / 2, 0.1)
    time += dt
    if (rpm[i]! >= car.engine.limiter * 0.995) limited++
    // The throttle: flat out on the limiter and where the driven tires, not
    // the engine, set the pull; elsewhere what gives this step's speed change
    // against what holds the car back, as a share of the engine's pull.
    const gear = gearAt[i]!
    const a = (next * next - v * v) / (2 * ds)
    const { lateral, normal } = need(i, v)
    const [f, r] = loads(v, normal, a)
    const use = steadyUse(i, v, normal, lateral)
    const pull = traction(f, r, lateral, use)
    const pulling = a > -1e-9
    const onLimiter = pulling && rpm[i]! >= car.engine.limiter * 0.995
    const spinning = a > 1e-9 && force(v, gear) > pull
    const wanted =
      model.inertial(model.gearing(gear)) * a +
      drag(v) +
      rolling(v) +
      cornering(lateral, use) +
      m * G * Math.sin(geometry[i]!.slope)
    const throttle =
      onLimiter || spinning ? 1 : Math.min(1, Math.max(0, wanted / Math.max(1e-9, force(v, gear))))
    gas.push(throttle)
    pulls.push(a > 1e-9 && !onLimiter && throttle >= 0.99)
    held.push(onLimiter || v >= corner[i]! * (1 - 1e-9) || v < forward[i]! - 1e-9)
    tractions.push(pull)
    // Below idle the clutch slips and the engine turns at idle, as forces take it.
    const engine = Math.min(Math.max(rpm[i]!, car.engine.idle), car.engine.limiter)
    fuel += (engine * throttle * (car.fuel.consumption ?? 0) * dt) / 1000
  }
  return {
    time,
    speed,
    gear: gearAt.map((g) => g + 1),
    rpm,
    limiter: limited / n,
    gas,
    pulling: pulls,
    held,
    traction: tractions,
    ...(car.fuel.consumption === undefined ? {} : { fuel }),
  }
}

function rr(t: Tire, v: number): number {
  return t.rollingResistance0 + t.rollingResistance1 * v * v
}
