/**
 * What the lap sim tells a driver: the setup that laps fastest, the fuel for
 * a race, and every assumption behind them, as the command line prints it and
 * the web app shows it. Bytes in, an answer out: no files, no Node APIs.
 */

import type { Calibration } from "./calibrate.js"
import type { Car } from "./car.js"
import { optimize, type SearchOptions } from "./search.js"
import type { Lap, Setup } from "./sim.js"
import type { LapTrack } from "./track.js"

/** Fuel carried over what the sim burns: against six rounds of real laps it read 2.5% under to 7% over. */
const FUEL_MARGIN = 1.1

export interface PlanOptions {
  calibration?: Partial<Calibration>
  /** Meters behind another car for the lap in a tow; 15 when absent. */
  towGap?: number
  /** Share of the choice the lap in a tow decides, 0 to 1; a half when absent. */
  towWeight?: number
  /** Liters aboard; the car's default when absent. */
  fuel?: number
  ballast?: number
  /** A race of so many laps, or minutes: the setup's FUEL is set for it. */
  raceLaps?: number
  raceMinutes?: number
  /** The server's fuel rate, percent; 100 when absent. */
  fuelRate?: number
}

export interface Plan {
  car: string
  track: string
  /** setup.ini sections searched, as `Found.values`, plus FUEL for a race. */
  values: Record<string, number>
  /** The gear set chosen, as setup.ini numbers it: GEAR_SET_n's n. */
  gearSet?: number
  ratios: Setup
  lapTime: number
  towLapTime?: number
  baselineLapTime: number
  worth: Record<string, number>
  fuel?: { perLap: number; laps: number; liters: number }
  assumptions: string[]
}

export function plan(car: Car, track: LapTrack, trackName: string, o: PlanOptions = {}): Plan {
  const { calibration } = o
  const search: SearchOptions = {
    ...(calibration?.power === undefined ? {} : { power: calibration.power }),
    ...(calibration?.drag === undefined ? {} : { drag: calibration.drag }),
    ...(calibration?.tow ? { towCurve: calibration.tow } : {}),
    ...(calibration?.cornerGrip ? { cornerGrip: calibration.cornerGrip } : {}),
    ...(o.towGap === undefined ? {} : { towGap: o.towGap }),
    ...(o.towWeight === undefined ? {} : { towWeight: o.towWeight }),
    ...(o.fuel === undefined ? {} : { fuel: o.fuel }),
    ...(o.ballast === undefined ? {} : { ballast: o.ballast }),
  }
  const found = optimize(car, track, search)
  const race = fuelFor(car, found.lap, found.towLap, o)
  const assumptions = [
    ...found.assumptions,
    ...(calibration ? [] : ["uncalibrated: power, drag and grip as the car's files state them"]),
    ...(calibration
      ? [
          calibration.cornerGrip
            ? "braking and traction grip as the car's files state them"
            : "grip as the car's files state it",
        ]
      : []),
    ...(calibration?.unidentified ?? []).map((what) => `${what} wasn't calibrated`),
    ...(race?.assumptions ?? []),
    ...(found.values.FRONT_BIAS === undefined
      ? []
      : [
          "brake balance for the hardest braking in a straight line; turning in may want it further back",
        ]),
    ...car.warnings,
  ]
  return {
    car: car.name,
    track: trackName,
    values: { ...found.values, ...race?.values },
    ...(found.gearSet === undefined || car.gears.kind !== "sets"
      ? {}
      : { gearSet: car.gears.sets[found.gearSet]!.setting }),
    ratios: found.setup,
    lapTime: found.lap.time,
    ...(found.towLap ? { towLapTime: found.towLap.time } : {}),
    baselineLapTime: found.baseline.time,
    worth: found.worth,
    ...(race?.fuel ? { fuel: race.fuel } : {}),
    assumptions,
  }
}

/**
 * The fuel a race of so many laps or minutes needs, at the server's fuel rate,
 * with FUEL_MARGIN over the sim's burn and a lap in reserve; the setup's FUEL
 * set to it where the car offers one. A timed race runs through the lap the
 * clock ends in. Nothing without a race length.
 */
function fuelFor(car: Car, lap: Lap, towLap: Lap | undefined, o: PlanOptions) {
  const minutes = o.raceMinutes
  // Run in a tow, a timed race fits more laps in.
  const fastest = Math.min(lap.time, towLap?.time ?? Number.POSITIVE_INFINITY)
  const laps =
    o.raceLaps ?? (minutes === undefined ? undefined : Math.ceil((minutes * 60) / fastest))
  if (laps === undefined) return undefined
  if (lap.fuel === undefined)
    return { values: {}, assumptions: ["no fuel: the car's files give no consumption"] }
  const perLap = lap.fuel * ((o.fuelRate ?? 100) / 100)
  const liters = perLap * FUEL_MARGIN * (laps + 1)
  const assumptions = [
    `fuel for ${laps} laps and one in reserve, ${Math.round((FUEL_MARGIN - 1) * 100)}% over the sim's burn of ${perLap.toFixed(2)} l a lap`,
  ]
  const range = car.ranges.fuel
  // The most the car takes that the setup offers: its MAX where the tank holds
  // it, else the last step under the tank.
  const most = !range
    ? car.fuel.max
    : range.max <= car.fuel.max
      ? range.max
      : range.min + Math.floor((car.fuel.max - range.min) / range.step + 1e-9) * range.step
  if (liters > most)
    assumptions.push(`the race needs ${liters.toFixed(1)} l, more than the car takes: a stop`)
  const values: Record<string, number> = {}
  if (range && most >= range.min) {
    const set = Math.max(
      range.min,
      range.min + Math.ceil((liters - range.min) / range.step - 1e-9) * range.step,
    )
    // 12 digits: past them a sum of steps is float noise, 3.3000000000000003.
    values[range.setting] = Number(Math.min(set, most).toPrecision(12))
  } else if (range) assumptions.push("no fuel: the tank holds less than the setup's least")
  return { fuel: { perLap, laps, liters }, values, assumptions }
}

/**
 * A plan's values under the keys setup files use: a setup file counts gears
 * from reverse, so setup.ini's GEAR_1 is its INTERNAL_GEAR_2, and calls the
 * final drive FINAL_RATIO and the gear set GEARSET. Ratios are indexes into
 * their .rto, in its order.
 */
export function fileValues(p: Pick<Plan, "values" | "gearSet">): Record<string, number> {
  const out: Record<string, number> = {}
  for (const [section, value] of Object.entries(p.values)) {
    const gear = /^GEAR_(\d+)$/.exec(section)
    const key = gear
      ? `INTERNAL_GEAR_${Number(gear[1]) + 1}`
      : section === "FINAL_GEAR_RATIO"
        ? "FINAL_RATIO"
        : section
    out[key] = value
  }
  if (p.gearSet !== undefined) out.GEARSET = p.gearSet
  return out
}

/**
 * A setup file: the driver's own `base`, with `values` (file keys) over it.
 * The game keeps whatever was loaded for any setting a file leaves out, so a
 * setup is only the same car every time it lists them all; the base does.
 * Read as the game's ini reader does: names in any case, comments after `;`
 * or `//`, the last of a repeated value counting. Every line not changed is
 * kept as it is, line endings included.
 */
export function mergeSetup(base: string, values: Record<string, number>): string {
  const given = new Map<string, string>()
  for (const [key, value] of Object.entries(values)) {
    if (!Number.isFinite(value)) throw new Error(`a setup can't hold ${key} = ${value}`)
    // 12 digits: past them a sum of steps is float noise, 3.3000000000000003.
    given.set(key.toUpperCase(), String(Number(value.toPrecision(12))))
  }
  const parts = base.split(/(\r\n|\n|\r)/)
  const lines = parts.filter((_, i) => i % 2 === 0)
  const ends = parts.filter((_, i) => i % 2 === 1)
  const eol = ends[0] ?? "\n"
  const code = (line: string) => {
    let cut = line
    for (const marker of [";", "//"]) {
      const at = cut.indexOf(marker)
      if (at >= 0) cut = cut.slice(0, at)
    }
    return cut.trim()
  }
  let section: string | undefined
  const lastHead = new Map<string, number>()
  const valued = new Set<string>()
  for (const [i, line] of lines.entries()) {
    const head = /^\[(.+)\]$/.exec(code(line))
    if (head) {
      section = head[1]!.trim().toUpperCase()
      lastHead.set(section, i)
      continue
    }
    if (section === undefined || !given.has(section)) continue
    const set = valueLine(line)
    if (!set) continue
    lines[i] = `${set.before}${given.get(section)}${set.after}`
    valued.add(section)
  }
  if (!lastHead.has("CAR"))
    throw new Error("the base has no [CAR] section, so it isn't a setup the game saved")
  // A section named without a VALUE gets one under its last header; one the
  // base lacks goes at the end.
  const add = [...given].filter(([key]) => !valued.has(key))
  for (const [key, value] of add
    .filter(([key]) => lastHead.has(key))
    .sort(([a], [b]) => lastHead.get(b)! - lastHead.get(a)!)) {
    const at = lastHead.get(key)! + 1
    lines.splice(at, 0, `VALUE=${value}`)
    ends.splice(at - 1, 0, eol)
  }
  let text = lines.map((line, i) => line + (ends[i] ?? "")).join("")
  const missing = add.filter(([key]) => !lastHead.has(key))
  if (missing.length > 0 && text !== "" && !/[\r\n]$/.test(text)) text += eol
  for (const [key, value] of missing) text += `[${key}]${eol}VALUE=${value}${eol}`
  return text
}

/**
 * A `VALUE=` line split around its value, keeping the spacing and any comment
 * on either side. Read by position: a regex for it backtracks quadratically on
 * a long run of spaces inside the value.
 */
function valueLine(line: string): { before: string; after: string } | undefined {
  const eq = line.indexOf("=")
  if (eq < 0 || line.slice(0, eq).trim().toUpperCase() !== "VALUE") return undefined
  let end = line.length
  for (const marker of [";", "//"]) {
    const at = line.indexOf(marker, eq + 1)
    if (at >= 0 && at < end) end = at
  }
  const value = line.slice(eq + 1, end)
  const lead = value.length - value.trimStart().length
  const trail = value.trim() === "" ? 0 : value.length - value.trimEnd().length
  return { before: line.slice(0, eq + 1 + lead), after: line.slice(end - trail) }
}
