/**
 * Scales that bring a car's simulated forces to what real laps show, from the
 * moments a driver had the throttle flat: there the measured acceleration is
 * the engine's drive less drag, rolling, slip and climb. The drive is the
 * engine's torque at the sample's own rpm times the engine's turning speed
 * over the car's, so it needs no gearing, which real laps tell only in the
 * gears held at a steady speed. Drive and drag enter as `power x drive - drag
 * x aero drag`, linear in the two scales, so they're fitted by least squares
 * on samples where the car was alone; behind another car, the drag that's
 * missing is the tow. Grip isn't fitted here: it shows only where a corner,
 * not the engine, sets the speed.
 */

import type { Car, Lut } from "./car.js"
import type { LapSample } from "./laps.js"
import { forces, type SimOptions, shape } from "./sim.js"
import type { LapTrack } from "./track.js"

export interface Run {
  /** One car's samples in time order, placed on the track. */
  samples: readonly LapSample[]
  /** Meters to the car ahead at each sample. */
  gaps: readonly number[]
}

export interface Calibration {
  power: number
  drag: number
  /** Share of the aero drag the car ahead takes away, by the gap to it in meters. */
  tow: Lut | undefined
  /** Samples each fit used. */
  used: { alone: number; towed: number }
  /** How far the fitted acceleration misses, root mean square, m/s^2. */
  residual: number
  /** What the samples couldn't tell: "power", "drag", "tow". */
  unidentified: string[]
}

/** Further behind than this, the car ahead takes no drag away. */
export const ALONE_M = 150
/** Samples either side a speed change is measured across. */
const SPAN = 2
/** Throttle at or above this counts as flat. */
const FLAT = 0.99
/** A scale known to within this share counts as found. */
const KNOWN = 0.05
/** Fewer samples than this, and nothing is fitted. */
const ENOUGH = 50
/**
 * Asking more of the driven tires than this share of their grip, they slip,
 * turning the engine faster than the car goes, so the engine's speed no longer
 * gives the drive: a front-driven car pulling out of the pits in first.
 */
const TRACTION = 0.5
/**
 * Further off the racing line than this, meters, the line's banking and turn
 * aren't the car's: a pit exit on a flat apron beside a banked line.
 */
const ON_LINE = 4
/** Gap bins for the tow, meters. */
const TOW_BINS = [0, 10, 20, 35, 55, 80, 110, ALONE_M]

export function calibrate(
  car: Car,
  track: LapTrack,
  runs: readonly Run[],
  o: SimOptions = {},
): Calibration {
  // Per flat-out sample: y = power x x1 - drag x x2.
  const alone: { x1: number; x2: number; y: number; m: number }[] = []
  const towed: { x1: number; x2: number; y: number; gap: number }[] = []
  // Any gearing does: drive comes from the engine's own rpm.
  const f = forces(car, { gears: [1], final: 1 }, { ...o, power: 1, drag: 1, tow: 0 })
  for (const run of runs) {
    const { samples } = run
    for (let i = SPAN; i < samples.length - SPAN; i++) {
      const window = samples.slice(i - SPAN, i + SPAN + 1)
      const x = samples[i]!
      const a = window[0]!
      const b = window.at(-1)!
      // Flat out in one gear throughout, seen closely, off the limiter.
      if (!window.every((w) => (w.gas ?? 0) >= FLAT && w.gear === x.gear)) continue
      if (x.gear < 1 || b.t - a.t > 0.5 || x.speed < 10 || Math.abs(x.lateral ?? 0) > ON_LINE)
        continue
      if (window.some((w) => w.rpm >= car.engine.limiter * 0.98)) continue
      const accel = (b.speed - a.speed) / (b.t - a.t)
      const at = track.points[Math.round(x.s / track.step) % track.points.length]!
      const p = shape(at)
      const turning = (x.rpm * 2 * Math.PI) / 60 / x.speed
      const y = f.inertial(turning) * accel + f.rolling(x.speed) + f.slip(p, x.speed) + f.climb(p)
      const x1 = f.torque(x.rpm) * turning
      const [front, rear] = f.loads(x.speed, f.need(p, x.speed).normal, accel)
      const grip =
        (car.drive !== "RWD" ? 2 * f.mu(car.tires.front, front, false) * front : 0) +
        (car.drive !== "FWD" ? 2 * f.mu(car.tires.rear, rear, false) * rear : 0)
      if (x1 > TRACTION * grip) continue
      const x2 = f.drag(x.speed)
      const gap = run.gaps[i] ?? Number.POSITIVE_INFINITY
      if (gap > ALONE_M) alone.push({ x1, x2, y, m: f.inertial(turning) })
      else towed.push({ x1, x2, y, gap })
    }
  }

  const unidentified: string[] = []
  let power = 1
  let drag = 1
  let residual = Number.NaN
  if (alone.length < ENOUGH) unidentified.push("power", "drag")
  else {
    // Normal equations for y = power x x1 - drag x x2.
    let s11 = 0
    let s12 = 0
    let s22 = 0
    let s1y = 0
    let s2y = 0
    for (const { x1, x2, y } of alone) {
      s11 += x1 * x1
      s12 += x1 * x2
      s22 += x2 * x2
      s1y += x1 * y
      s2y += x2 * y
    }
    const det = s11 * s22 - s12 * s12
    power = (s1y * s22 - s2y * s12) / det
    drag = (s1y * s12 - s2y * s11) / det
    let rss = 0
    let accelSq = 0
    for (const { x1, x2, y, m } of alone) {
      const miss = y - (power * x1 - drag * x2)
      rss += miss * miss
      accelSq += (miss / m) ** 2
    }
    residual = Math.sqrt(accelSq / alone.length)
    // Each scale's standard error from the fit's covariance: samples all at
    // one speed can't tell drive from drag, and say so here.
    const variance = rss / (alone.length - 2)
    const sePower = Math.sqrt((variance * s22) / det)
    const seDrag = Math.sqrt((variance * s11) / det)
    if (!(sePower <= KNOWN * Math.abs(power)) || !(power > 0)) unidentified.push("power")
    if (!(seDrag <= KNOWN * Math.abs(drag)) || !(drag > 0)) unidentified.push("drag")
    if (unidentified.length > 0) {
      power = 1
      drag = 1
    }
  }

  // The tow: what share of the fitted drag is missing, binned by gap.
  const x: number[] = []
  const share: number[] = []
  if (!unidentified.includes("drag")) {
    for (let k = 0; k < TOW_BINS.length - 1; k++) {
      const inBin = towed.filter((t) => t.gap >= TOW_BINS[k]! && t.gap < TOW_BINS[k + 1]!)
      if (inBin.length < ENOUGH) continue
      x.push(median(inBin.map((t) => t.gap)))
      share.push(median(inBin.map((t) => 1 - (power * t.x1 - t.y) / (drag * t.x2))))
    }
  }
  let tow: Lut | undefined
  if (x.length > 0)
    tow = { x: [...x, ALONE_M], y: [...share.map((v) => Math.min(1, Math.max(0, v))), 0] }
  else unidentified.push("tow")

  return {
    power,
    drag,
    tow,
    used: { alone: alone.length, towed: towed.length },
    residual,
    unidentified,
  }
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = sorted.length >> 1
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2
}
