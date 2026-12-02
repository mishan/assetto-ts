/**
 * Scales that bring a car's simulated forces to what real laps show, from the
 * moments a driver had the throttle flat: there the measured acceleration is
 * the engine's drive less drag, rolling, slip and climb. The drive is the
 * engine's torque at the sample's own rpm times the engine's turning speed
 * over the car's, so it needs no gearing, which real laps tell only in the
 * gears held at a steady speed. Drive and drag enter as `power x drive - drag
 * x aero drag`, linear in the two scales, so they're fitted by least squares
 * on samples where the car was alone; behind another car, the drag that's
 * missing is the tow.
 *
 * Cornering grip shows where a corner, not the engine, sets the speed: at
 * each apex, the share of the tires' grip the turn there takes. The best
 * attempts at a corner, not the typical one, find its limit, and corners
 * of like speed share a scale, as the grip real laps reach falls away from
 * the files' in slow corners more than fast ones.
 */

import type { Car, Lut } from "./car.js"
import type { LapSample } from "./laps.js"
import { forces, type SimOptions, shape } from "./sim.js"
import { median, quantile } from "./stats.js"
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
  /** Cornering grip's multiplier by corner speed, m/s. */
  cornerGrip: Lut | undefined
  /** Runs that agreed on power and drag, the samples alone and in a tow they drew on, and the corners whose apexes set the grip. */
  used: { runs: number; alone: number; towed: number; corners: number }
  /** How far the fitted acceleration misses, root mean square, m/s^2; NaN with no samples. */
  residual: number
  /** What the samples couldn't tell: "power", "drag", "tow", "corner grip". */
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
/** Seconds either side an apex is the slowest point of. */
const APEX_S = 1.5
/** Turning at least this hard, m/s^2, the slowest point is a corner's apex, not a lift on a straight. */
const TURNING = 3
/** At least this much faster either side of its slowest point, a dip in speed is a corner. */
const DIP = 0.05
/** Within this share of a corner's slowest speed, the car is still at its apex. */
const NEAR_SLOWEST = 0.02
/**
 * Curving at least this much, 1/m, the racing line is in a corner: a corner
 * is a stretch of it turning one way, so an apex anywhere in it, from any
 * driver, is that corner's, and esses are one corner a turn.
 */
const CURVING = 1 / 2500
/** Apexes a corner needs before its grip counts. */
const APEXES = 5
/**
 * The share of a corner's apexes taken at or under the grip it's given: the
 * best attempts find the limit, where the very best may be a line the racing
 * line doesn't show.
 */
const BEST = 0.9
/**
 * A corner taken with more than this of the grip the files give is one where
 * the racing line turns far harder than the cars do: a kink in the line, not
 * grip.
 */
const MOST_GRIP = 1.5
/** Corners, at the least, before a curve is drawn through them. */
const CORNERS = 3
/** Meters a second past the fastest corner measured, the curve is back to the files' grip. */
const BEYOND = 5
/** Corner speed bins, m/s, each a point of the curve. */
const SPEED_BINS = [0, 15, 20, 25, 30, 40, 55, Number.POSITIVE_INFINITY]

export function calibrate(
  car: Car,
  track: LapTrack,
  runs: readonly Run[],
  o: SimOptions = {},
): Calibration {
  // Any gearing does: drive comes from the engine's own rpm.
  const { cornerGrip: _, ...plain } = o
  const f = forces(car, { gears: [1], final: 1 }, { ...plain, power: 1, drag: 1, tow: 0 })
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
      // As the sim pulls: each axle's share of the turn at steady load, the
      // grip it leaves at the load the acceleration moves.
      const { lateral, normal } = f.need(p, x.speed)
      const [steadyFront, steadyRear] = f.loads(x.speed, normal, 0)
      const use = f.axleUse(steadyFront, steadyRear, lateral, x.speed)
      const [front, rear] = f.loads(x.speed, normal, accel)
      const grip = f.traction(front, rear, lateral, use)
      if (x1 > TRACTION * grip) continue
      const mass = f.inertial(turning)
      const y = mass * accel + f.rolling(x.speed) + f.slip(p, x.speed) + f.climb(p)
      const row = { x1, x2: f.drag(x.speed), y, mass, speed: x.speed }
      if (gaps[i]! > ALONE_M) alone.push(row)
      else towed.push({ ...row, gap: gaps[i]! })
    }
    return { alone, towed }
  }

  const corner = corners(track)
  /**
   * The share of the tires' cornering grip the turn at `s` takes at this
   * speed, and which corner it's in; 0 where it isn't a corner. The lesser
   * of the points either side: between a straight and a corner, the speed is
   * still the straight's.
   */
  function use(s: number, speed: number): { use: number; corner: number } {
    const below = ((Math.floor(s / track.step) % n) + n) % n
    const above = (below + 1) % n
    const [a, b] = [useAt(below, speed), useAt(above, speed)]
    const at = a <= b ? below : above
    return corner[at]! < 0 ? { use: 0, corner: -1 } : { use: Math.min(a, b), corner: corner[at]! }
  }
  function useAt(point: number, speed: number): number {
    const p = shape(track.points[((point % n) + n) % n]!)
    const { lateral, normal } = f.need(p, speed)
    if (Math.abs(lateral) < TURNING) return 0
    const [front, rear] = f.loads(speed, normal, 0)
    const used = f.axleUse(front, rear, lateral, speed)
    const use = Math.max(used.front, used.rear)
    // An axle the model leaves no grip, as a wing lifting it can, says nothing
    // of how much the real car's turn took there.
    return Number.isFinite(use) ? use : 0
  }

  /** Each slowest point of a turn, and the most of the tires' cornering grip the turn took near it. */
  function apexes(samples: readonly LapSample[]): { corner: number; speed: number; use: number }[] {
    const out: { corner: number; speed: number; use: number }[] = []
    let from = 0
    let to = 0
    for (let i = 0; i < samples.length; i++) {
      const x = samples[i]!
      while (samples[from]!.t < x.t - APEX_S) from++
      while (to + 1 < samples.length && samples[to + 1]!.t <= x.t + APEX_S) to++
      // Seen the whole window either side, and slower than none of it.
      if (x.t - samples[from]!.t < APEX_S * 0.9 || samples[to]!.t - x.t < APEX_S * 0.9) continue
      if (!Number.isFinite(x.speed) || x.speed < 5 || Math.abs(x.lateral ?? 0) > ON_LINE) continue
      // Slower than all of the window, and the first of any as slow: one apex a pass.
      let slowest = true
      for (let j = from; j <= to && slowest; j++) {
        const w = samples[j]!
        if (w.speed < x.speed || (j < i && w.speed === x.speed)) slowest = false
        if (j > from && w.t - samples[j - 1]!.t > 0.5) slowest = false
      }
      if (!slowest) continue
      // The stretch near the slowest speed. The corner's grip shows where it
      // was most used there: where the engine can't hold a long corner's
      // limit, speed sags below it after the entry, and the driver's slowest
      // point and the racing line's tightest part by a few meters.
      const near = (j: number, toward: number) =>
        j >= 0 &&
        j < samples.length &&
        samples[j]!.speed <= x.speed * (1 + NEAR_SLOWEST) &&
        Math.abs(samples[j]!.t - samples[toward]!.t) <= 0.5
      let first = i
      let last = i
      while (near(first - 1, first)) first--
      while (near(last + 1, last)) last++
      // A corner the car slows for and speeds up from, not a lift or a kink in the line.
      /** The fastest within APEX_S of sample `j` going `way`, seen without a gap. */
      const fastest = (j: number, way: -1 | 1) => {
        let v = 0
        for (let k = j + way; k >= 0 && k < samples.length; k += way) {
          const w = samples[k]!
          if (Math.abs(w.t - samples[j]!.t) > APEX_S) break
          if (Math.abs(w.t - samples[k - way]!.t) > 0.5) break
          v = Math.max(v, w.speed)
        }
        return v
      }
      if (fastest(first, -1) < x.speed * (1 + DIP) || fastest(last, 1) < x.speed * (1 + DIP))
        continue
      let most = { use: 0, corner: -1 }
      for (let j = first; j <= last; j++) {
        const w = samples[j]!
        if (Math.abs(w.lateral ?? 0) > ON_LINE) continue
        const here = use(w.s, w.speed)
        if (here.use > most.use) most = here
      }
      if (most.use > 0) out.push({ corner: most.corner, speed: x.speed, use: most.use })
    }
    return out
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

  const graded = cornerGrips(runs.flatMap((run) => apexes(run.samples)))
  const bins = SPEED_BINS.slice(1).flatMap((top, k) => {
    const inBin = graded.filter((c) => c.speed >= SPEED_BINS[k]! && c.speed < top)
    return inBin.length
      ? [{ speed: median(inBin.map((c) => c.speed)), grip: median(inBin.map((c) => c.grip)) }]
      : []
  })
  // Faster than any corner the laps slowed for, they show nothing: the files' grip.
  let cornerGrip: Lut | undefined
  if (graded.length >= CORNERS)
    cornerGrip = {
      x: [...bins.map((b) => b.speed), bins.at(-1)!.speed + BEYOND],
      y: [...bins.map((b) => b.grip), 1],
    }
  else unidentified.push("corner grip")

  return {
    power,
    drag,
    tow,
    cornerGrip,
    used: { runs: fits.length, alone: alone.length, towed: towed.length, corners: graded.length },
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

/**
 * Each point's corner: stretches of the line curving one way at least
 * CURVING, numbered from 0, with one across the start line counted once; -1
 * between them.
 */
function corners(track: LapTrack): Int32Array {
  const n = track.points.length
  const way = (i: number) => {
    const k = track.points[i]!.curvature
    return Math.abs(k) < CURVING ? 0 : Math.sign(k)
  }
  const label = new Int32Array(n).fill(-1)
  let next = 0
  for (let i = 0; i < n; i++)
    if (way(i) !== 0) label[i] = i > 0 && way(i - 1) === way(i) ? label[i - 1]! : next++
  if (way(0) !== 0 && way(n - 1) === way(0)) {
    const last = label[n - 1]!
    for (let i = n - 1; i >= 0 && label[i] === last; i--) label[i] = label[0]!
  }
  return label
}

/** Apexes grouped by corner, each corner's grip and speed as its best attempts reached them. */
function cornerGrips(all: readonly { corner: number; speed: number; use: number }[]) {
  const by = new Map<number, (typeof all)[number][]>()
  for (const a of all) {
    const list = by.get(a.corner) ?? []
    list.push(a)
    by.set(a.corner, list)
  }
  const groups = [...by.values()]
  return groups
    .filter((g) => g.length >= APEXES)
    .map((g) => ({
      speed: quantile(
        g.map((a) => a.speed),
        BEST,
      ),
      grip: quantile(
        g.map((a) => a.use),
        BEST,
      ),
    }))
    .filter((c) => c.grip <= MOST_GRIP)
}
