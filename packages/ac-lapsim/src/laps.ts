/**
 * Real laps, from a car's positions over time: split at the start line, put
 * on the track's distance, and the gearing each car ran worked out from its
 * rpm and speed. Laps are what a simulation is checked against, and each has
 * to be simulated with the gearing its driver actually ran.
 */

import type { Track, Vec3 } from "ac-ai-line"
import type { Car } from "./car.js"
import type { Setup } from "./sim.js"

export interface Sample {
  /** Seconds. */
  t: number
  pos: Vec3
  /** m/s. */
  vel: Vec3
  rpm: number
  /** Forward gear, 1 for first; 0 for neutral, -1 for reverse. AC reports each one higher. */
  gear: number
  /** Throttle, 0 to 1, when the source reports it. */
  gas?: number
}

export interface LapSample extends Sample {
  /** Meters along the lap. */
  s: number
  speed: number
  /** Meters off the racing line, positive to the left; on it when absent. */
  lateral?: number
}

export interface RealLap {
  /** When the car crossed the start line, seconds. */
  start: number
  time: number
  samples: LapSample[]
  /** Every stretch of the lap was seen: no gap between samples longer than `maxGap`. */
  complete: boolean
  /** The furthest the car went past a track edge, meters. */
  offTrack: number
}

/** Longest a lap may go unseen and still count as complete, seconds. */
const MAX_GAP_S = 0.5

/**
 * The car's complete trips round, start line to start line; the stretch
 * before its first crossing and after its last isn't a lap.
 */
export function splitLaps(line: Track, samples: readonly Sample[]): RealLap[] {
  const placed = place(line, samples)
  const laps: RealLap[] = []
  let current: (typeof placed)[number][] | undefined
  let start = 0
  let seenAtStart = true
  for (let i = 1; i < placed.length; i++) {
    const a = placed[i - 1]!
    const b = placed[i]!
    // Back over the line, the lap under way isn't one.
    if (a.s < line.length * 0.1 && b.s > line.length * 0.9) {
      current = undefined
      continue
    }
    // Forward over the line: from the lap's last tenth into its first.
    if (a.s > line.length * 0.9 && b.s < line.length * 0.1) {
      const before = line.length - a.s
      const crossed = a.t + ((b.t - a.t) * before) / (before + b.s)
      // Unseen across the line, the crossing's time is a guess for both laps.
      const seen = b.t - a.t <= MAX_GAP_S
      if (current) {
        const lap = current
        laps.push({
          start,
          time: crossed - start,
          samples: lap.map(({ off: _, ...x }) => x),
          complete:
            seenAtStart && seen && lap.every((x, j) => j === 0 || x.t - lap[j - 1]!.t <= MAX_GAP_S),
          offTrack: Math.max(...lap.map((x) => x.off)),
        })
      }
      current = []
      start = crossed
      seenAtStart = seen
    }
    current?.push(b)
  }
  return laps
}

/**
 * One car's samples, in time order, put on the track: each searched for near
 * the last, so where the track passes close to itself a car stays on its own
 * stretch; after a gap, anywhere. `off` is meters past the edge.
 */
export function place(line: Track, samples: readonly Sample[]): (LapSample & { off: number })[] {
  let near: number | undefined
  return samples.map((x, i) => {
    const seen = i > 0 && x.t - samples[i - 1]!.t <= MAX_GAP_S
    const p = line.project(x.pos, seen ? near : undefined)
    near = p.index
    return { ...x, s: p.s, speed: Math.hypot(...x.vel), lateral: p.lateral, off: p.offTrack }
  })
}

/** The lap's speed at each distance in `at` (meters along, ascending), between the nearest samples. */
export function speedAlong(lap: RealLap, at: readonly number[]): number[] {
  const { samples } = lap
  let j = 0
  return at.map((s) => {
    while (j < samples.length - 2 && samples[j + 1]!.s < s) j++
    const a = samples[j]!
    const b = samples[j + 1] ?? a
    if (b.s <= a.s) return a.speed
    const w = Math.min(1, Math.max(0, (s - a.s) / (b.s - a.s)))
    return a.speed + (b.speed - a.speed) * w
  })
}

/** A group missing every legal gearing by more than this share counts no further against a tire size. */
const OUTLIER = 0.01

/** Steadier than this, m/s^2, and a driven tire isn't slipping enough to read. */
const STEADY = 0.3

/**
 * Each forward gear's engine turns per meter traveled, as one car's samples
 * (in time order) show it: radians per meter. Only where the car holds its
 * speed: accelerating, a driven tire slips and turns faster than the car
 * goes, by 1 to 5% on a front-driven car out of the pits.
 */
export function turnsPerMeter(samples: readonly Sample[]): Map<number, number> {
  const byGear = new Map<number, number[]>()
  for (let i = 1; i < samples.length - 1; i++) {
    const [a, x, b] = [samples[i - 1]!, samples[i]!, samples[i + 1]!]
    const v = Math.hypot(...x.vel)
    // Slow, the clutch may be slipping; neutral and reverse don't count.
    if (x.gear < 1 || v < 10 || x.rpm <= 0) continue
    const accel = (Math.hypot(...b.vel) - Math.hypot(...a.vel)) / (b.t - a.t)
    if (!(Math.abs(accel) <= STEADY)) continue
    const list = byGear.get(x.gear) ?? []
    list.push((x.rpm * 2 * Math.PI) / 60 / v)
    byGear.set(x.gear, list)
  }
  // The median, as a sample mid-shift reads the old gear's rpm against the new one.
  return new Map([...byGear].map(([g, k]) => [g, median(k)]))
}

export interface Matched {
  setup: Setup
  /** The largest relative difference between a seen gear and the matched one; Infinity when no gear was seen. */
  error: number
}

/**
 * The legal gearing each group of samples ran (one group a car between setup
 * changes), from each gear's turns per meter. A tire rolls a little smaller
 * than its stated radius, by the same share for every car on that tire, so
 * that share is found once for all groups: what it is decides which choices
 * fit, especially for a group seen in one gear only.
 */
export function matchGearing(
  car: Car,
  groups: readonly Map<number, number>[],
): { radiusFactor: number; matched: Matched[] } {
  // The driven tires' radius, as the simulation turns the engine with it.
  const driven =
    car.drive === "FWD"
      ? [car.tires.front]
      : car.drive === "RWD"
        ? [car.tires.rear]
        : [car.tires.front, car.tires.rear]
  const radius = driven.reduce((r, t) => r + t.radius, 0) / driven.length
  // Each gearbox the setup allows: per gear, its choices and the one a gear never seen keeps.
  const boxes =
    car.gears.kind === "each"
      ? [
          car.gears.gears.map((g) => ({
            choices: g.choices.map((c) => c.ratio),
            unseen: g.choices[g.default]!.ratio,
          })),
        ]
      : car.gears.sets.map((s) => s.ratios.map((r) => ({ choices: [r], unseen: r })))
  const finals = car.final.choices.map((c) => c.ratio)
  const fit = (seen: Map<number, number>, factor: number): Matched => {
    let best: Matched | undefined
    if (seen.size === 0)
      return {
        setup: {
          gears: boxes[0]!.map((g) => g.unseen),
          final: car.final.choices[car.final.default]!.ratio,
        },
        error: Number.POSITIVE_INFINITY,
      }
    for (const box of boxes)
      for (const final of finals) {
        let error = 0
        const gears = box.map(({ choices, unseen }, i) => {
          const k = seen.get(i + 1)
          const pick = k === undefined ? unseen : nearest(choices, (k * radius * factor) / final)
          if (k !== undefined)
            error = Math.max(error, Math.abs((pick * final) / (radius * factor) / k - 1))
          return pick
        })
        if (!best || error < best.error) best = { setup: { gears, final }, error }
      }
    return best!
  }
  let bestFactor = 1
  let bestTotal = Number.POSITIVE_INFINITY
  // Tires roll up to a few percent small under load, never larger than stated.
  // From the stated size down, so a tie goes to the smaller correction: seen in
  // one setup alone, a final drive 5% lower on a tire 5% smaller turns the
  // engine exactly the same.
  for (let step = 0; step <= 500; step++) {
    const factor = 1 - step * 0.0001
    // Each group's miss counts up to a point, so a few that fit nothing (a
    // pit lane's low gears, a slipping clutch) can't outvote the rest.
    const total = groups.reduce(
      (sum, g) => (g.size ? sum + Math.min(fit(g, factor).error, OUTLIER) ** 2 : sum),
      0,
    )
    if (total < bestTotal) {
      bestTotal = total
      bestFactor = factor
    }
  }
  return { radiusFactor: bestFactor, matched: groups.map((g) => fit(g, bestFactor)) }
}

/**
 * Meters forward along the track to the next car at each of a car's samples,
 * from the other cars' positions at that moment; Infinity when no other car
 * is seen. A car exactly alongside isn't ahead.
 */
export function gapsAhead(cars: readonly (readonly LapSample[])[], length: number): number[][] {
  const at = (samples: readonly LapSample[], t: number): number | undefined => {
    let lo = 0
    let hi = samples.length - 1
    if (hi < 0 || t < samples[0]!.t || t > samples[hi]!.t) return undefined
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1
      if (samples[mid]!.t <= t) lo = mid
      else hi = mid
    }
    const a = samples[lo]!
    const b = samples[hi]!
    if (t === a.t) return a.s
    if (t === b.t) return b.s
    // Between samples too far apart, the car could have been anywhere.
    if (b.t - a.t > MAX_GAP_S) return undefined
    // The short way between them, forward or back over the line.
    let ds = b.s - a.s
    if (ds < -length / 2) ds += length
    if (ds > length / 2) ds -= length
    const w = b.t > a.t ? (t - a.t) / (b.t - a.t) : 0
    return (a.s + ds * w + length) % length
  }
  return cars.map((own, i) =>
    own.map((x) => {
      let gap = Number.POSITIVE_INFINITY
      for (const [j, other] of cars.entries()) {
        if (j === i) continue
        const s = at(other, x.t)
        if (s === undefined) continue
        const ahead = (s - x.s + length) % length
        if (ahead > 0 && ahead < gap) gap = ahead
      }
      return gap
    }),
  )
}

function nearest(values: readonly number[], target: number): number {
  return values.reduce((best, v) => (Math.abs(v - target) < Math.abs(best - target) ? v : best))
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = sorted.length >> 1
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2
}
