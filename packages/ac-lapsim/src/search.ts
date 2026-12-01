/**
 * The setup that laps fastest, from what the car's setup offers: each gear
 * the lap uses and the final drive, then the brake balance and the wings
 * with that gearing, then the gearing again with those, until a round
 * changes nothing. A gear the lap never reaches stays where it is, as
 * nothing here can tell what it's worth.
 */

import { type Car, type Lut, lut, type Range, type RatioSetting } from "./car.js"
import { type Lap, type Setup, type SimOptions, simulate } from "./sim.js"
import { type Candidate, pick } from "./pick.js"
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
  /** setup.ini sections searched, changed or not: for a ratio, the index of its choice; for a range, its value. */
  values: Record<string, number>
  /** For a car choosing whole gearboxes: which one, by its place in the list. */
  gearSet?: number
  lap: Lap
  towLap: Lap | undefined
  /** The car's own gearing, with no setup loaded. */
  baseline: Lap
  /** Seconds each searched setting's choice gains over the car's own, the rest as found. */
  worth: Record<string, number>
  assumptions: string[]
}

const MAX_ROUNDS = 20
/** Rounds of gearing, then the rest, before the search settles for what it has. */
const OUTER_ROUNDS = 4

/** What a setup sets besides the gearing. */
type Extras = Pick<Setup, "frontShare" | "wingAngles">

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

  // Gearing, then the rest with it, until the wings come out as they went in:
  // the brake balance changes only how hard the car brakes, not which gearing
  // pulls best.
  let extras: Extras = {}
  let geared = gearing(extras)
  let rest = others(geared.setup)
  for (let round = 1; round < OUTER_ROUNDS && !same(rest.extras, extras); round++) {
    extras = rest.extras
    geared = gearing(extras)
    rest = others(geared.setup)
  }
  const setup = { ...geared.setup, ...rest.extras }
  const values = { ...geared.values, ...rest.values }
  const { alone, towed } = laps(setup)
  return {
    setup,
    values,
    ...(geared.gearSet === undefined ? {} : { gearSet: geared.gearSet }),
    lap: alone,
    towLap: towed,
    baseline,
    worth: { ...geared.worth, ...rest.worth },
    assumptions: [...new Set(assumptions)],
  }

  /** The fastest gearing with these extras, its values and each gear setting's worth. */
  function gearing(extras: Extras): {
    setup: Setup
    values: Record<string, number>
    gearSet?: number
    worth: Record<string, number>
  } {
    const final = car.final
    if (car.gears.kind === "sets") {
      const { sets } = car.gears
      const candidates: Candidate<{ set: number; final: number }>[] = []
      for (const [set, box] of sets.entries()) {
        if (!falls(box.ratios)) continue
        for (const [fi, choice] of final.choices.entries()) {
          const { score } = laps({ gears: box.ratios, final: choice.ratio, ...extras })
          const distance = (set === car.gears.default ? 0 : 1) + Math.abs(fi - final.default)
          candidates.push({ at: { set, final: fi }, score, distance })
        }
      }
      if (candidates.length === 0)
        throw new Error(`${car.name}: none of its gear sets falls from first to top`)
      const best = pick(candidates, Math.min(...candidates.map((c) => c.score))).at
      const setup = {
        gears: car.gears.sets[best.set]!.ratios,
        final: final.choices[best.final]!.ratio,
      }
      const scoreAt = (set: number, fi: number) =>
        candidates.find((c) => c.at.set === set && c.at.final === fi)?.score
      const found = scoreAt(best.set, best.final)!
      const worth: Record<string, number> = {}
      const ownSet = scoreAt(car.gears.default, best.final)
      if (ownSet !== undefined) worth.gearSet = ownSet - found
      const ownFinal = scoreAt(best.set, final.default)
      if (final.setting && ownFinal !== undefined) worth[final.setting] = ownFinal - found
      return {
        setup,
        values: final.setting ? { [final.setting]: best.final } : {},
        gearSet: best.set,
        worth,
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
      ...extras,
    })
    const legal = (at: number[]) => falls(setupOf(at).gears)
    if (!legal(current)) {
      // The choices nearest the car's own may not fall gear to gear: start from
      // the gearbox that does and moves fewest steps from them, found gear by
      // gear, as each gear's best depends only on the one before it.
      const steps = (i: number, k: number) => Math.abs(k - gears[i]!.default)
      let best = gears[0]!.choices.map((_, k) => ({ cost: steps(0, k), path: [k] }))
      for (let i = 1; i < gears.length; i++) {
        best = gears[i]!.choices.map((c, k) => {
          const from = best
            .filter((b) => gears[i - 1]!.choices[b.path.at(-1)!]!.ratio > c.ratio)
            .sort((x, y) => x.cost - y.cost)[0]
          return from
            ? { cost: from.cost + steps(i, k), path: [...from.path, k] }
            : { cost: Number.POSITIVE_INFINITY, path: [] }
        })
      }
      const found = best.filter((b) => Number.isFinite(b.cost)).sort((x, y) => x.cost - y.cost)[0]
      if (!found) throw new Error(`${car.name}: no choice of its gears falls from first to top`)
      current = [...found.path, current[gears.length]!]
      assumptions.push(
        "the choices nearest the car's own gearing don't fall gear to gear; started from ones that do",
      )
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
    let fastest = score(current)
    const searched = new Set<number>()
    const fi = gears.length
    const finals = final.setting ? [...final.choices.keys()] : [current[fi]!]
    for (let round = 0; round < MAX_ROUNDS; round++) {
      const now = laps(setupOf(current))
      const used = new Set([...now.alone.gear, ...(now.towed?.gear ?? [])].map((g) => g - 1))
      let changed = false
      for (const i of [...used].sort()) {
        const own = gears[i]!.setting ? [...gears[i]!.choices.keys()] : [current[i]!]
        if (gears[i]!.setting) searched.add(i)
        if (final.setting) searched.add(fi)
        const candidates: Candidate<number[]>[] = [
          { at: current, score: score(current), distance: distance(current) },
        ]
        for (const c of own)
          for (const f of finals) {
            const at = current.map((x, j) => (j === i ? c : j === fi ? f : x))
            if (legal(at)) candidates.push({ at, score: score(at), distance: distance(at) })
          }
        fastest = Math.min(fastest, ...candidates.map((c) => c.score))
        const chosen = pick(candidates, fastest).at
        if (chosen.join() !== current.join()) {
          current = chosen
          changed = true
        }
      }
      if (!changed) break
    }

    const values: Record<string, number> = {}
    const worth: Record<string, number> = {}
    for (const i of searched) {
      values[settings[i]!.setting!] = current[i]!
      // Against the car's own choice where the gearbox still falls with it.
      const ownAt = current.map((x, j) => (j === i ? settings[i]!.default : x))
      if (legal(ownAt)) worth[settings[i]!.setting!] = score(ownAt) - score(current)
    }
    const { wingAngles: _, frontShare: __, ...plain } = setupOf(current)
    return { setup: plain, values, worth }
  }

  /**
   * The brake balance and the wing angles that lap fastest with this
   * gearing: the balance alone, as it decides only how hard the car can
   * brake; the wings together, as each trades the same drag for grip.
   */
  function others(gearing: Setup): {
    extras: Extras
    values: Record<string, number>
    worth: Record<string, number>
  } {
    const values: Record<string, number> = {}
    const worth: Record<string, number> = {}
    const extras: Extras = {}
    const bias = car.ranges.frontBias
    if (bias) {
      const own = car.brakes.frontShare * 100
      const candidates = stepsOf(bias).map((percent) => ({
        at: percent,
        score: laps({ ...gearing, frontShare: percent / 100 }).score,
        distance: Math.abs(percent - own),
      }))
      const chosen = pick(candidates, Math.min(...candidates.map((c) => c.score)))
      extras.frontShare = chosen.at / 100
      values[bias.setting] = chosen.at
      worth[bias.setting] = nearestOwn(candidates).score - chosen.score
    }
    const wings = car.wings.flatMap((w) => (w.setting ? [{ wing: w, range: w.setting }] : []))
    if (wings.length) {
      // Every combination of the adjustable wings' angles, a few at most on a car.
      let combos: number[][] = [[]]
      for (const { range } of wings)
        combos = combos.flatMap((c) => stepsOf(range).map((a) => [...c, a]))
      const anglesOf = (c: number[]) =>
        Object.fromEntries(wings.map(({ range }, i) => [range.setting, c[i]!]))
      // Each with the final drive that suits it: less drag runs taller, and
      // gearing chosen for more would hold the car on the limiter, where less
      // drag gains nothing.
      const finals = car.final.setting ? car.final.choices.map((c) => c.ratio) : [gearing.final]
      const withFinal = (c: number[]) =>
        Math.min(
          ...finals.map(
            (final) => laps({ ...gearing, final, ...extras, wingAngles: anglesOf(c) }).score,
          ),
        )
      const candidates = combos.map((c) => ({
        at: c,
        score: withFinal(c),
        distance: c.reduce(
          (d, a, i) => d + Math.abs(a - wings[i]!.wing.angle) / wings[i]!.range.step,
          0,
        ),
      }))
      const chosen = pick(candidates, Math.min(...candidates.map((c) => c.score)))
      const best = chosen.at
      extras.wingAngles = anglesOf(best)
      Object.assign(values, extras.wingAngles)
      for (const [i, { wing, range }] of wings.entries()) {
        // This wing alone moved back to the step nearest its own angle.
        const alone = candidates
          .filter((c) => c.at.every((a, j) => j === i || a === best[j]))
          .map((c) => ({ ...c, distance: Math.abs(c.at[i]! - wing.angle) }))
        worth[range.setting] = nearestOwn(alone).score - chosen.score
      }
      assumptions.push(
        "wings for the grip and drag they give, not the balance between front and rear, which the sim can't judge yet",
      )
    }
    return { extras, values, worth }
  }
}

/** A range's settings from MIN to MAX in steps of STEP, rounded clear of drift. */
function stepsOf(range: Range): number[] {
  const out: number[] = []
  for (let at = range.min; at <= range.max + 1e-9; at += range.step)
    out.push(Math.round(at * 1e6) / 1e6)
  return out
}

/** The candidate nearest the car's own: the first of the least distance. */
function nearestOwn<T extends { distance: number }>(candidates: readonly T[]): T {
  return candidates.reduce((a, b) => (b.distance < a.distance ? b : a))
}

function same(a: Extras, b: Extras): boolean {
  return JSON.stringify(a.wingAngles ?? {}) === JSON.stringify(b.wingAngles ?? {})
}

/** A gearbox's ratios fall from first to top. */
function falls(ratios: readonly number[]): boolean {
  return ratios.every((x, i) => i === 0 || x < ratios[i - 1]!)
}
