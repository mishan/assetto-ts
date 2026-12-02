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
    ...(found.gearSet === undefined ? {} : { gearSet: found.gearSet }),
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
    values[range.setting] = Math.min(set, most)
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
 * Every line not changed is kept as it is.
 */
export function mergeSetup(base: string, values: Record<string, number>): string {
  const eol = base.includes("\r\n") ? "\r\n" : "\n"
  const lines = base.split(/\r?\n/)
  const left = new Map(Object.entries(values))
  let section: string | undefined
  let valued = false
  let headAt = -1
  const out: string[] = []
  // A section the base names without a VALUE gets one under its header.
  const close = () => {
    if (section !== undefined && !valued && left.has(section)) {
      out.splice(headAt + 1, 0, `VALUE=${left.get(section)}`)
      left.delete(section)
    }
  }
  for (const line of lines) {
    const head = /^\s*\[([^\]]+)\]\s*$/.exec(line)
    if (head) {
      close()
      section = head[1]!.trim()
      valued = false
      headAt = out.length
    } else if (section !== undefined && /^\s*VALUE\s*=/i.test(line)) {
      valued = true
      if (left.has(section)) {
        out.push(`VALUE=${left.get(section)}`)
        left.delete(section)
        continue
      }
    }
    out.push(line)
  }
  close()
  let text = out.join(eol)
  if (left.size > 0 && !text.endsWith(eol) && text !== "") text += eol
  for (const [key, value] of left) text += `[${key}]${eol}VALUE=${value}${eol}`
  return text
}
