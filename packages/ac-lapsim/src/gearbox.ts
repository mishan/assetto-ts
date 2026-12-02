/**
 * Gearboxes proposed by dynamic programming, for the search to try with
 * full laps. With the final fixed, gearing changes a lap mostly through the
 * drive the engine gives at each speed while it pulls the car up: the
 * driver is in whichever gear pulls hardest, so each gear covers the speeds
 * between where the gear below stops pulling harder and where the gear above
 * starts, and those depend only on the gears either side. A lap's worth of
 * drive then sums gear by gear over neighbors, which dynamic programming
 * maximizes over every combination of choices, not only those near where a
 * search happens to stand. The worth of drive at each speed is measured on
 * a real lap and holds near it, so the search simulates what this proposes
 * and measures again.
 */

import type { Car } from "./car.js"
import { forces, type Lap, type Setup, type SimOptions } from "./sim.js"

/** Speed bins, m/s wide. */
const BIN = 0.25

/** What more drive is worth at each speed on a lap, binned by speed. */
export interface Exposure {
  /** Each bin's points: seconds saved per newton more drive, up to the grip the driven tires had there. */
  points: { worth: number; traction: number }[][]
  /** Seconds lost per second of no drive, where a shift would fall in each bin. */
  shift: Float64Array
}

/**
 * Where the car pulls up flat out, a newton more at a point raises v^2 by
 * 2 ds / m until the speed is next held to a limit (a corner's, the brakes'
 * or the limiter's), through shifts on the way, so each point until then is
 * taken ds / (m v) faster and saves ds / v^2 of that: ds^2 / m x the sum of
 * 1 / v^3 to there, where the driven tires can take it. Weights add over the
 * laps given, so a lap alone and
 * one in a tow count by their share.
 */
export function exposure(
  car: Car,
  setup: Setup,
  o: SimOptions,
  step: number,
  laps: readonly { lap: Lap; weight: number }[],
): Exposure {
  const model = forces(car, setup, o)
  // A loop, not a spread: a fine step on a long track gives more points than a call takes.
  let top = 0
  for (const { lap } of laps) for (const v of lap.speed) if (v > top) top = v
  const bins = Math.ceil((top * 1.5) / BIN) + 1
  const points: { worth: number; traction: number }[][] = Array.from({ length: bins }, () => [])
  const shift = new Float64Array(bins)
  for (const { lap, weight } of laps) {
    if (weight <= 0) continue
    const n = lap.speed.length
    // Back round the lap twice from a held point, so every stretch runs to its
    // end through shifts and across the start; the second time round counts.
    // A lap held nowhere is one stretch a lap.
    const anyHeld = lap.held.includes(true)
    const start = anyHeld ? lap.held.indexOf(true) : 0
    let ahead = 0
    /** The stretch's speed bins, each at its first point going forward. */
    let firsts = new Map<number, { w: number; v: number }>()
    const flush = () => {
      for (const [b, { w, v }] of firsts) shift[b]! += (w / step) * v
      firsts = new Map()
    }
    for (let k = 0; k < 2 * n; k++) {
      const j = (((start - k) % n) + n) % n
      if (lap.held[j] || (!anyHeld && j === start)) {
        if (k >= n) flush()
        ahead = 0
        firsts = new Map()
        if (lap.held[j]) continue
      }
      const v = Math.max(1, lap.speed[j]!)
      ahead += step / v ** 3
      if (k < n || !lap.pulling[j]) continue
      const mass = model.inertial(model.gearing(lap.gear[j]! - 1))
      const w = (weight * step * ahead) / mass
      const b = Math.min(bins - 1, Math.floor(lap.speed[j]! / BIN))
      points[b]!.push({ worth: w, traction: lap.traction[j]! })
      firsts.set(b, { w, v: lap.speed[j]! })
    }
    flush()
  }
  return { points, shift }
}

/** Each choice's drive by speed with a final, and the running sums of its worth on a lap. */
function prepare(
  car: Car,
  setup: Setup,
  o: SimOptions,
  e: Exposure,
  choices: readonly (readonly number[])[],
  final: number,
) {
  const model = forces(car, setup, o)
  const bins = e.shift.length
  /** Drive at each bin's middle speed with this overall ratio; none at or past the limiter. */
  const drive = (overall: number) => {
    const out = new Float64Array(bins)
    for (let b = 0; b < bins; b++) {
      const v = (b + 0.5) * BIN
      const rpm = (v / model.radius) * overall * (60 / (2 * Math.PI))
      out[b] = rpm >= car.engine.limiter ? 0 : (model.torque(rpm) * overall) / model.radius
    }
    return out
  }
  const F = choices.map((list) => list.map((r) => drive(r * final)))
  // Running sums of worth x drive, the drive no more than the tires took at
  // each point: a band's total is one subtraction.
  const sums = F.map((list) =>
    list.map((f) => {
      const out = new Float64Array(bins + 1)
      for (let b = 0; b < bins; b++) {
        let here = 0
        for (const p of e.points[b]!) here += p.worth * Math.min(f[b]!, p.traction)
        out[b + 1] = out[b]! + here
      }
      return out
    }),
  )
  /**
   * The first bin from which gear i + 1 at choice b pulls at least as hard as
   * gear i at choice a; once a pair, as the search asks for each over and over.
   */
  const crossings = new Map<string, number>()
  const crossing = (i: number, a: number, b: number) => {
    const key = `${i} ${a} ${b}`
    let x = crossings.get(key)
    if (x === undefined) {
      const lower = F[i]![a]!
      const upper = F[i + 1]![b]!
      x = bins
      for (let k = 0; k < bins; k++)
        if (upper[k]! >= lower[k]! && upper[k]! > 0) {
          x = k
          break
        }
      crossings.set(key, x)
    }
    return x
  }
  const shiftTime = car.shiftUpMs / 1000
  /**
   * What a shift up to gear i + 1 at choice c costs where it falls, bin x:
   * the drive that gear would give, lost for the shift's time. Not the gear
   * left behind's, which is none where it runs out at the limiter.
   */
  const shift = (i: number, c: number, x: number) => {
    const at = Math.min(x, bins - 1)
    return shiftTime * e.shift[at]! * F[i + 1]![c]![at]!
  }
  /** Gear i at choice c's worth from bin lo up to hi. */
  const band = (i: number, c: number, lo: number, hi: number) =>
    hi > lo ? sums[i]![c]![hi]! - sums[i]![c]![lo]! : 0
  return { bins, F, crossing, shift, band }
}

/**
 * One gearbox's worth on a lap, worked through gear by gear: what the
 * dynamic programming below maximizes.
 */
export function gearboxWorth(
  car: Car,
  setup: Setup,
  o: SimOptions,
  e: Exposure,
  choices: readonly (readonly number[])[],
  picks: readonly number[],
  final: number,
): number {
  const { bins, crossing, shift, band } = prepare(car, setup, o, e, choices, final)
  const n = picks.length
  let worth = 0
  let lo = 0
  for (let i = 0; i < n; i++) {
    const hi = i < n - 1 ? crossing(i, picks[i]!, picks[i + 1]!) : bins
    // A gear the one above takes over from before it takes over itself is
    // never in use: its band would count twice.
    if (hi < lo) return Number.NEGATIVE_INFINITY
    worth += band(i, picks[i]!, lo, hi)
    if (i < n - 1) worth -= shift(i, picks[i + 1]!, hi)
    lo = hi
  }
  return worth
}

/**
 * The gearbox, one choice a gear, that gives the most drive where it's worth
 * most with this final: ratios falling from first to top, a shift's time
 * charged where it falls, every gear in use somewhere. `choices` lists each
 * gear's ratios; `own` each gear's current choice, kept where nothing tells
 * choices apart. Undefined when no such gearbox falls gear to gear.
 */
export function bestGearbox(
  car: Car,
  setup: Setup,
  o: SimOptions,
  e: Exposure,
  choices: readonly (readonly number[])[],
  own: readonly number[],
  final: number,
): number[] | undefined {
  const { bins, crossing, shift, band } = prepare(car, setup, o, e, choices, final)
  const n = choices.length
  // A whisker against each step from the current choice, so a gear nothing
  // tells apart stays where it is.
  const stay = (i: number, c: number) => 1e-12 * Math.abs(c - own[i]!)

  if (n === 1) {
    let best: number | undefined
    for (let c = 0; c < choices[0]!.length; c++) {
      const value = band(0, c, 0, bins) - stay(0, c)
      if (best === undefined || value > band(0, best, 0, bins) - stay(0, best)) best = c
    }
    return best === undefined ? undefined : [best]
  }

  // State after gear i: the choices of gears i and i + 1, holding the best
  // worth of gears 0..i and the way there.
  type Cell = { value: number; from: number }
  let layer: Map<string, Cell> = new Map()
  const key = (a: number, b: number) => `${a} ${b}`
  for (const [a, ra] of choices[0]!.entries())
    for (const [b, rb] of choices[1]!.entries()) {
      if (!(rb < ra)) continue
      const x = crossing(0, a, b)
      const value = band(0, a, 0, x) - shift(0, b, x) - stay(0, a)
      layer.set(key(a, b), { value, from: -1 })
    }
  const trail: Map<string, Cell>[] = [layer]
  for (let i = 1; i < n - 1; i++) {
    const next: Map<string, Cell> = new Map()
    for (const [p] of choices[i - 1]!.entries())
      for (const [a, ra] of choices[i]!.entries()) {
        const here = layer.get(key(p, a))
        if (!here) continue
        const lo = crossing(i - 1, p, a)
        for (const [b, rb] of choices[i + 1]!.entries()) {
          if (!(rb < ra)) continue
          const hi = crossing(i, a, b)
          if (hi < lo) continue
          const value = here.value + band(i, a, lo, hi) - shift(i, b, hi) - stay(i, a)
          const was = next.get(key(a, b))
          if (!was || value > was.value) next.set(key(a, b), { value, from: p })
        }
      }
    layer = next
    trail.push(layer)
  }
  // The top gear runs from where it takes over to the end.
  let best: { value: number; a: number; b: number } | undefined
  for (const [k, cell] of layer) {
    const [a, b] = k.split(" ").map(Number) as [number, number]
    const lo = crossing(n - 2, a, b)
    const value = cell.value + band(n - 1, b, lo, bins) - stay(n - 1, b)
    if (!best || value > best.value) best = { value, a, b }
  }
  if (!best) return undefined
  // Back along the trail: each layer holds the choice of the gear before.
  const out = new Array<number>(n)
  out[n - 1] = best.b
  out[n - 2] = best.a
  for (let i = n - 2; i >= 1; i--) out[i - 1] = trail[i]!.get(key(out[i]!, out[i + 1]!))!.from
  return out
}
