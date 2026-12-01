/**
 * The setup that laps fastest, from what the car's setup offers: each gear
 * the lap uses and the final drive, then the brake balance and the wings
 * with that gearing, then the gearing again with those, until a round
 * changes nothing. A gear the lap never reaches stays where it is, as
 * nothing here can tell what it's worth, unless one below it must pass it.
 */

import { type Car, type Lut, lut, type Range, type RatioSetting } from "./car.js"
import { type Lap, type Setup, type SimOptions, simulate } from "./sim.js"
import { bestGearbox, exposure } from "./gearbox.js"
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

/** Within this share of the quickest wing angle at the gearing's final, an angle is tried with the finals near it. */
const NEAR_BEST = 0.005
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
  // pulls best. From the car's own wings; the best round wins, as a later
  // one's search starts afresh and may settle somewhere slower.
  const adjustable = car.wings.flatMap((w) => (w.setting ? [{ wing: w, range: w.setting }] : []))
  for (const { wing, range } of adjustable)
    if (!offers(range, wing.angle))
      assumptions.push(
        `the car's own ${range.setting} angle, ${wing.angle}, isn't one the setup offers; compared with as it is`,
      )
  let extras: Extras = adjustable.length
    ? {
        wingAngles: Object.fromEntries(
          adjustable.map(({ wing, range }) => [range.setting, wing.angle]),
        ),
      }
    : {}
  let best:
    | {
        score: number
        run: ReturnType<typeof laps>
        setup: Setup
        values: Record<string, number>
        gearSet?: number
      }
    | undefined
  for (let round = 0; round < OUTER_ROUNDS; round++) {
    const geared = gearing(extras)
    const rest = others(geared.setup, extras)
    const setup = { ...geared.setup, ...rest.extras }
    const run = laps(setup)
    const score = run.score
    if (!best || score < best.score)
      best = {
        score,
        run,
        setup,
        values: { ...geared.values, ...rest.values },
        ...(geared.gearSet === undefined ? {} : { gearSet: geared.gearSet }),
      }
    if (same(rest.extras, extras)) break
    extras = rest.extras
  }
  const { score: found, setup, values } = best!

  // What each choice gains over the car's own, the rest as found.
  const worth: Record<string, number> = {}
  // As the car's own is, whether or not its gears fall: it's what the car runs.
  const against = (key: string, own: Setup) => {
    worth[key] = laps(own).score - found
  }
  if (car.gears.kind === "each")
    for (const [i, g] of car.gears.gears.entries())
      if (g.setting && g.setting in values)
        against(g.setting, { ...setup, gears: setup.gears.map((r, j) => (j === i ? g.own : r)) })
  if (car.gears.kind === "sets") against("gearSet", { ...setup, gears: car.gears.own })
  if (car.final.setting && car.final.setting in values)
    against(car.final.setting, { ...setup, final: car.final.own })
  if (car.ranges.frontBias)
    against(car.ranges.frontBias.setting, { ...setup, frontShare: car.brakes.frontShare })
  for (const { wing, range } of adjustable)
    against(range.setting, {
      ...setup,
      wingAngles: { ...setup.wingAngles, [range.setting]: wing.angle },
    })

  const { alone, towed } = best!.run
  return {
    setup,
    values,
    ...(best!.gearSet === undefined ? {} : { gearSet: best!.gearSet }),
    lap: alone,
    towLap: towed,
    baseline,
    worth,
    assumptions: [...new Set(assumptions)],
  }

  /** The fastest gearing with these extras, and its values. */
  function gearing(extras: Extras): {
    setup: Setup
    values: Record<string, number>
    gearSet?: number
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
      return {
        setup,
        values: final.setting ? { [final.setting]: best.final } : {},
        gearSet: best.set,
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

    // Two starts, the faster kept: the car's own gearing, and what dynamic
    // programming proposes. For each final, the proposal is the gearbox that
    // gives the most drive where the current lap shows it's worth most, each
    // run in full, the fastest kept and measured again until nothing proposed
    // is faster. It weighs every combination of choices, where the rounds
    // below move only from where they stand, so it can reach another basin;
    // its picture of a lap is rough, so it doesn't replace the car's own.
    const ratios = gears.map((g) => g.choices.map((c) => c.ratio))
    let seed = current
    let seedFastest = score(seed)
    for (let round = 0; round < MAX_ROUNDS; round++) {
      const now = laps(setupOf(seed))
      const e = exposure(car, setupOf(seed), o, track.step, [
        { lap: now.alone, weight: 1 - weight },
        ...(now.towed ? [{ lap: now.towed, weight }] : []),
      ])
      const own = seed.slice(0, gears.length)
      const proposals = (final.setting ? [...final.choices.keys()] : [seed[gears.length]!])
        .flatMap((f) => {
          const box = bestGearbox(car, setupOf(seed), o, e, ratios, own, final.choices[f]!.ratio)
          return box ? [[...box, f]] : []
        })
        .filter(legal)
      const candidates: Candidate<number[]>[] = [seed, ...proposals].map((at) => ({
        at,
        score: score(at),
        distance: distance(at),
      }))
      seedFastest = Math.min(seedFastest, ...candidates.map((c) => c.score))
      const chosen = pick(candidates, seedFastest).at
      if (chosen.join() === seed.join()) break
      seed = chosen
    }
    const fromOwn = rounds(current)
    const fromSeed = seed.join() === current.join() ? fromOwn : rounds(seed)
    // As fast as each other, the one nearer the car's own.
    const won = pick(
      [fromOwn, fromSeed].map((r) => ({ at: r, score: score(r.at), distance: distance(r.at) })),
      Math.min(score(fromOwn.at), score(fromSeed.at)),
    ).at
    current = won.at
    // Every gear the search moved, used or not: a proposal can move one the
    // lap never reaches, to keep the gears falling.
    const searched = new Set(won.searched)
    for (const [i, g] of gears.entries()) if (g.setting && current[i] !== g.default) searched.add(i)

    /**
     * Each gear the lap uses together with the final, every pair of choices,
     * until a round changes nothing: it's their product that sets the speed in
     * that gear, so one at a time can stall short of it. Which gears a lap
     * uses can change as the gearing does.
     */
    function rounds(from: number[]): { at: number[]; searched: Set<number> } {
      let at = from
      let fastest = score(at)
      const searched = new Set<number>()
      const fi = gears.length
      const finals = final.setting ? [...final.choices.keys()] : [at[fi]!]
      for (let round = 0; round < MAX_ROUNDS; round++) {
        const now = laps(setupOf(at))
        const used = new Set([...now.alone.gear, ...(now.towed?.gear ?? [])].map((g) => g - 1))
        let changed = false
        for (const i of [...used].sort()) {
          const own = gears[i]!.setting ? [...gears[i]!.choices.keys()] : [at[i]!]
          if (gears[i]!.setting) searched.add(i)
          if (final.setting) searched.add(fi)
          const candidates: Candidate<number[]>[] = [
            { at, score: score(at), distance: distance(at) },
          ]
          for (const c of own)
            for (const f of finals) {
              const next = at.map((x, j) => (j === i ? c : j === fi ? f : x))
              if (legal(next))
                candidates.push({ at: next, score: score(next), distance: distance(next) })
            }
          fastest = Math.min(fastest, ...candidates.map((c) => c.score))
          const chosen = pick(candidates, fastest).at
          if (chosen.join() !== at.join()) {
            at = chosen
            changed = true
          }
        }
        if (!changed) break
      }
      return { at, searched }
    }

    const values: Record<string, number> = {}
    for (const i of searched) values[settings[i]!.setting!] = current[i]!
    const { wingAngles: _, frontShare: __, ...plain } = setupOf(current)
    return { setup: plain, values }
  }

  /**
   * The wing angles, then the brake balance, that lap fastest with this
   * gearing, from the extras the last round found. Each wing in turn, until
   * a pass changes none: every combination of a car's wings runs to millions.
   * Each angle with the final drive near the gearing's that suits it best:
   * gearing chosen for more wing holds the car on the limiter, where less
   * wing's lower drag gains nothing. The balance with the wings found, as it
   * decides only how hard the car can brake.
   */
  function others(
    gearing: Setup,
    last: Extras,
  ): { extras: Extras; values: Record<string, number> } {
    const values: Record<string, number> = {}
    const extras: Extras = {}
    if (adjustable.length) {
      const at = car.final.choices.findIndex((c) => c.ratio === gearing.final)
      const finals = car.final.setting
        ? car.final.choices.slice(Math.max(0, at - 2), at + 3).map((c) => c.ratio)
        : [gearing.final]
      const scores = new Map<string, number>()
      const score = (angles: Record<string, number>, final: number) => {
        const key = `${final} ${JSON.stringify(angles)}`
        let s = scores.get(key)
        if (s === undefined) {
          s = laps({
            ...gearing,
            final,
            ...(last.frontShare === undefined ? {} : { frontShare: last.frontShare }),
            wingAngles: angles,
          }).score
          scores.set(key, s)
        }
        return s
      }
      let angles = { ...last.wingAngles }
      for (let pass = 0; pass < MAX_ROUNDS; pass++) {
        let changed = false
        for (const { wing, range } of adjustable) {
          const tried = stepsOf(range).map((a) => {
            const with_ = { ...angles, [range.setting]: a }
            return { at: a, with_, quick: score(with_, gearing.final) }
          })
          // Only angles near the best with this final can gain from another.
          const quickest = Math.min(...tried.map((t) => t.quick))
          const candidates = tried.map((t) => ({
            at: t.at,
            score:
              t.quick <= quickest * (1 + NEAR_BEST)
                ? Math.min(...finals.map((f) => score(t.with_, f)))
                : t.quick,
            distance: Math.abs(t.at - wing.angle) / range.step,
          }))
          const a = pick(candidates, Math.min(...candidates.map((c) => c.score))).at
          if (a !== angles[range.setting]) {
            angles = { ...angles, [range.setting]: a }
            changed = true
          }
        }
        if (!changed) break
      }
      extras.wingAngles = angles
      Object.assign(values, angles)
      assumptions.push(
        "wings for the grip, drag and load on each axle they give, not how they balance the car's handling, which the sim can't judge yet",
      )
    }
    const bias = car.ranges.frontBias
    if (bias) {
      const own = car.brakes.frontShare * 100
      const candidates = stepsOf(bias).map((percent) => ({
        at: percent,
        score: laps({ ...gearing, ...extras, frontShare: percent / 100 }).score,
        distance: Math.abs(percent - own),
      }))
      const percent = pick(candidates, Math.min(...candidates.map((c) => c.score))).at
      extras.frontShare = percent / 100
      values[bias.setting] = percent
    }
    return { extras, values }
  }
}

/**
 * A range's settings from MIN to MAX in steps of STEP: by index, as adding a
 * step at a time drifts, and to twelve figures, which keeps any the files
 * give and drops the drift.
 */
function stepsOf(range: Range): number[] {
  const count = Math.floor((range.max - range.min) / range.step + 1e-9)
  return Array.from({ length: count + 1 }, (_, k) =>
    Math.min(range.max, Number((range.min + k * range.step).toPrecision(12))),
  )
}

/** The same setting, to the twelve figures stepsOf keeps. */
function offers(range: Range, value: number): boolean {
  return stepsOf(range).some((a) => Math.abs(a - value) <= 1e-9 * Math.max(1, Math.abs(a)))
}

function same(a: Extras, b: Extras): boolean {
  return JSON.stringify(a.wingAngles ?? {}) === JSON.stringify(b.wingAngles ?? {})
}

/** A gearbox's ratios fall from first to top. */
function falls(ratios: readonly number[]): boolean {
  return ratios.every((x, i) => i === 0 || x < ratios[i - 1]!)
}
