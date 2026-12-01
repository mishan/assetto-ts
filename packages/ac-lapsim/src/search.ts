/**
 * The gearing that laps fastest: each gear the lap uses, and the final drive,
 * chosen from what the car's setup offers. A gear the lap never reaches stays
 * where it is, as nothing here can tell what it's worth.
 */

import { type Car, type Lut, lut, type RatioSetting } from "./car.js"
import { type Lap, type Setup, type SimOptions, simulate } from "./sim.js"
import type { LapTrack } from "./track.js"

export interface SearchOptions extends SimOptions {
  /** Share of the drag a car ahead takes away, by the gap to it: a calibration's tow. */
  towCurve?: Lut
  /** Meters behind the car ahead for the lap in a tow; 15 when absent. */
  towGap?: number
  /** Share of the choice the lap in a tow decides, 0 to 1; a half when absent. */
  towWeight?: number
}

export interface Found {
  setup: Setup
  /** setup.ini sections searched, and the index of the choice in each, changed or not. */
  values: Record<string, number>
  /** For a car choosing whole gearboxes: which one, by its place in the list. */
  gearSet?: number
  lap: Lap
  towLap: Lap | undefined
  /** The car's own gearing, with no setup loaded. */
  baseline: Lap
  assumptions: string[]
}

/** Laps closer than this, seconds, are as fast; the choice nearer the car's own wins. */
const TIE = 0.01
const MAX_ROUNDS = 20

export function optimize(car: Car, track: LapTrack, o: SearchOptions = {}): Found {
  const tow = o.towCurve ? lut(o.towCurve, o.towGap ?? 15) : 0
  const weight = o.towCurve ? (o.towWeight ?? 0.5) : 0
  const assumptions: string[] = []
  const laps = (setup: Setup) => {
    const alone = simulate(car, setup, track, o)
    const towed = weight > 0 ? simulate(car, setup, track, { ...o, tow }) : undefined
    return { alone, towed, score: (1 - weight) * alone.time + weight * (towed?.time ?? 0) }
  }
  const own: Setup =
    car.gears.kind === "each"
      ? { gears: car.gears.gears.map((g) => g.own), final: car.final.own }
      : { gears: car.gears.own, final: car.final.own }
  const baseline = simulate(car, own, track, o)

  const final = car.final
  if (car.gears.kind === "sets") {
    let best: { set: number; final: number; score: number; distance: number } | undefined
    for (const [set, box] of car.gears.sets.entries())
      for (const [fi, choice] of final.choices.entries()) {
        const { score } = laps({ gears: box.ratios, final: choice.ratio })
        const distance = (set === car.gears.default ? 0 : 1) + Math.abs(fi - final.default)
        if (better(score, distance, best)) best = { set, final: fi, score, distance }
      }
    const setup = {
      gears: car.gears.sets[best!.set]!.ratios,
      final: final.choices[best!.final]!.ratio,
    }
    const { alone, towed } = laps(setup)
    return {
      setup,
      values: final.setting ? { [final.setting]: best!.final } : {},
      gearSet: best!.set,
      lap: alone,
      towLap: towed,
      baseline,
      assumptions,
    }
  }

  const gears = car.gears.gears
  if (gears.some((g) => g.snapped) || final.snapped)
    assumptions.push(
      "the car's own gearing isn't among its setup's choices; started from the nearest",
    )
  // Indices into each setting's choices: every gear, then the final.
  const settings: RatioSetting[] = [...gears, final]
  let current = settings.map((s) => s.default)
  const setupOf = (at: number[]): Setup => ({
    gears: gears.map((g, i) => g.choices[at[i]!]!.ratio),
    final: final.choices[at[gears.length]!]!.ratio,
  })
  // A gearbox's ratios fall from first to top.
  const legal = (at: number[]) => {
    const { gears: r } = setupOf(at)
    return r.every((x, i) => i === 0 || x < r[i - 1]!)
  }
  const distance = (at: number[]) =>
    at.reduce((d, x, i) => d + Math.abs(x - settings[i]!.default), 0)
  const scores = new Map<string, number>()
  const score = (at: number[]) => {
    const key = at.join()
    let s = scores.get(key)
    if (s === undefined) {
      s = laps(setupOf(at)).score
      scores.set(key, s)
    }
    return s
  }

  // Each gear the lap uses together with the final, every pair of choices,
  // until a round changes nothing: it's their product that sets the speed in
  // that gear, so one at a time can stall short of it. Which gears a lap uses
  // can change as the gearing does.
  let bestScore = score(current)
  const searched = new Set<number>()
  const fi = gears.length
  const finals = final.setting ? [...final.choices.keys()] : [current[fi]!]
  for (let round = 0; round < MAX_ROUNDS; round++) {
    const used = new Set(laps(setupOf(current)).alone.gear.map((g) => g - 1))
    let changed = false
    for (const i of [...used].sort()) {
      const own = gears[i]!.setting ? [...gears[i]!.choices.keys()] : [current[i]!]
      if (gears[i]!.setting) searched.add(i)
      if (final.setting) searched.add(fi)
      let best = { at: current, score: bestScore, distance: distance(current) }
      for (const c of own)
        for (const f of finals) {
          const at = current.map((x, j) => (j === i ? c : j === fi ? f : x))
          if (!legal(at)) continue
          const s = score(at)
          if (better(s, distance(at), best)) best = { at, score: s, distance: distance(at) }
        }
      if (best.at !== current) {
        current = best.at
        bestScore = best.score
        changed = true
      }
    }
    if (!changed) break
  }

  const setup = setupOf(current)
  const { alone, towed } = laps(setup)
  const values: Record<string, number> = {}
  for (const i of searched) values[settings[i]!.setting!] = current[i]!
  return { setup, values, lap: alone, towLap: towed, baseline, assumptions }
}

/** Faster by more than a tie, or as fast and nearer the car's own. */
function better(
  score: number,
  distance: number,
  than: { score: number; distance: number } | undefined,
): boolean {
  if (!than) return true
  if (score < than.score - TIE) return true
  return score <= than.score + TIE && distance < than.distance
}
