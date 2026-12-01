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
import { median } from "./stats.js"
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
  /** Runs that agreed on power and drag, and the samples alone and in a tow they drew on. */
  used: { runs: number; alone: number; towed: number }
  /** How far the fitted acceleration misses, root mean square, m/s^2; NaN with no samples. */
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
/** Runs whose fits agree, at the least, before a scale counts as found. */
const RUNS = 3
/** A run agrees when both its scales sit within this share of their medians. */
const AGREE = 0.1
/** A run's middle 80% of speeds must span this much, m/s, to tell drive from drag. */
const SPREAD = 10
/** Fewer samples than this, and nothing is fitted. */
const ENOUGH = 50
/**
 * Asking more of the driven tires than this share of their grip, they slip
 * enough to turn the engine measurably faster than the car goes, so its speed
 * no longer gives the drive: a front-driven car pulling out of the pits in
 * first. Slip grows with the share; half is a judgment, not a measurement.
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
  // Any gearing does: drive comes from the engine's own rpm.
  const f = forces(car, { gears: [1], final: 1 }, { ...o, power: 1, drag: 1, tow: 0 })
  const n = track.points.length
  /** A run's flat-out samples, each as y = power x x1 - drag x x2, with its speed and mass. */
  const rows = (run: Run) => {
    const { samples, gaps } = run
    if (gaps.length !== samples.length)
      throw new Error(
        `a run has ${samples.length} samples and ${gaps.length} gaps; they go one for one`,
      )
    const alone: Row[] = []
    const towed: (Row & { gap: number })[] = []
    for (let i = 0; i < samples.length; i++) {
      if (i > 0 && !(samples[i]!.t >= samples[i - 1]!.t))
        throw new Error("a run's samples must be in time order")
      if (i < SPAN || i >= samples.length - SPAN) continue
      const window = samples.slice(i - SPAN, i + SPAN + 1)
      const x = samples[i]!
      const a = window[0]!
      const b = window.at(-1)!
      // Flat out in one gear throughout, seen closely, off the limiter, every number a number.
      if (!window.every((w) => (w.gas ?? 0) >= FLAT && w.gear === x.gear)) continue
      if (!window.every((w) => Number.isFinite(w.speed) && Number.isFinite(w.rpm))) continue
      if (
        x.gear < 1 ||
        !(b.t > a.t) ||
        b.t - a.t > 0.5 ||
        x.speed < 10 ||
        Math.abs(x.lateral ?? 0) > ON_LINE
      )
        continue
      if (window.some((w) => w.rpm >= car.engine.limiter * 0.98)) continue
      const accel = (b.speed - a.speed) / (b.t - a.t)
      const p = shape(track.points[((Math.round(x.s / track.step) % n) + n) % n]!)
      const turning = (x.rpm * 2 * Math.PI) / 60 / x.speed
      const x1 = f.torque(x.rpm) * turning
      const [front, rear] = f.loads(x.speed, f.need(p, x.speed).normal, accel)
      const grip =
        (car.drive !== "RWD" ? 2 * f.mu(car.tires.front, front, false) * front : 0) +
        (car.drive !== "FWD" ? 2 * f.mu(car.tires.rear, rear, false) * rear : 0)
      if (x1 > TRACTION * grip) continue
      const mass = f.inertial(turning)
      const y = mass * accel + f.rolling(x.speed) + f.slip(p, x.speed) + f.climb(p)
      const row = { x1, x2: f.drag(x.speed), y, mass, speed: x.speed }
      if (gaps[i]! > ALONE_M) alone.push(row)
      else towed.push({ ...row, gap: gaps[i]! })
    }
    return { alone, towed }
  }

  // Each run fitted on its own, and only runs whose speeds spread enough to
  // tell drive from drag: samples overlap and their misses are the model's,
  // not noise, so one pooled fit's errors would claim far more certainty than
  // it has. Runs that agree are the evidence.
  const read = runs.map(rows)
  const fits: { power: number; drag: number }[] = []
  for (const { alone } of read) {
    if (alone.length < ENOUGH) continue
    const speeds = alone.map((r) => r.speed).sort((a, b) => a - b)
    const spread =
      speeds[Math.floor(speeds.length * 0.9)]! - speeds[Math.floor(speeds.length * 0.1)]!
    if (spread < SPREAD) continue
    const fit = leastSquares(alone)
    if (fit.power > 0 && fit.drag > 0) fits.push(fit)
  }
  const unidentified: string[] = []
  let power = 1
  let drag = 1
  // Agreeing means the same runs sit near the median on both scales: at least
  // three, and at least half of those fitted.
  const mid = { power: median(fits.map((r) => r.power)), drag: median(fits.map((r) => r.drag)) }
  const near = fits.filter(
    (r) =>
      Math.abs(r.power - mid.power) <= AGREE * mid.power &&
      Math.abs(r.drag - mid.drag) <= AGREE * mid.drag,
  )
  if (near.length >= RUNS && near.length * 2 >= fits.length) {
    power = mid.power
    drag = mid.drag
  } else unidentified.push("power", "drag")

  const alone = read.flatMap((r) => r.alone)
  const towed = read.flatMap((r) => r.towed)
  const residual =
    alone.length > 0
      ? Math.sqrt(
          alone.reduce((sum, r) => sum + ((r.y - (power * r.x1 - drag * r.x2)) / r.mass) ** 2, 0) /
            alone.length,
        )
      : Number.NaN

  // The tow: what share of the fitted drag is missing, binned by gap.
  const gapAt: number[] = []
  const share: number[] = []
  if (!unidentified.includes("drag")) {
    for (let k = 0; k < TOW_BINS.length - 1; k++) {
      const inBin = towed.filter((t) => t.gap >= TOW_BINS[k]! && t.gap < TOW_BINS[k + 1]!)
      if (inBin.length < ENOUGH) continue
      gapAt.push(median(inBin.map((t) => t.gap)))
      share.push(median(inBin.map((t) => 1 - (power * t.x1 - t.y) / (drag * t.x2))))
    }
  }
  let tow: Lut | undefined
  if (gapAt.length > 0)
    tow = { x: [...gapAt, ALONE_M], y: [...share.map((v) => Math.min(1, Math.max(0, v))), 0] }
  else unidentified.push("tow")

  return {
    power,
    drag,
    tow,
    used: { runs: fits.length, alone: alone.length, towed: towed.length },
    residual,
    unidentified,
  }
}

interface Row {
  x1: number
  x2: number
  y: number
  mass: number
  speed: number
}

/** Least squares for y = power x x1 - drag x x2. */
function leastSquares(rows: readonly Row[]): { power: number; drag: number } {
  let s11 = 0
  let s12 = 0
  let s22 = 0
  let s1y = 0
  let s2y = 0
  for (const { x1, x2, y } of rows) {
    s11 += x1 * x1
    s12 += x1 * x2
    s22 += x2 * x2
    s1y += x1 * y
    s2y += x2 * y
  }
  const det = s11 * s22 - s12 * s12
  return { power: (s1y * s22 - s2y * s12) / det, drag: (s1y * s12 - s2y * s11) / det }
}
