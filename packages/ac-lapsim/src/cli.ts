/**
 * `ac-lapsim --car <car folder> --track <layout folder>`: the gearing that
 * laps fastest, as JSON on stdout, for a tool that writes the setup file.
 * Exits 2 on a usage mistake and 1 when the car or track can't be read.
 */

import { readFile } from "node:fs/promises"
import { basename } from "node:path"
import { parseArgs } from "node:util"
import type { Calibration } from "./calibrate.js"
import { type Car, loadCar } from "./car.js"
import { optimize, type SearchOptions } from "./search.js"
import type { Lap } from "./sim.js"
import { loadTrack } from "./track.js"

const USAGE = `usage: ac-lapsim --car <car folder> --track <track layout folder>
  [--calibration <file.json>] [--tow-gap <m>] [--tow-weight <0-1>] [--fuel <l>] [--ballast <kg>]
  [--race-laps <n> | --race-minutes <min>] [--fuel-rate <percent>]`

/** Fuel carried over what the sim burns: against six rounds of real laps it read 2.5% under to 7% over. */
const FUEL_MARGIN = 1.1

export interface Io {
  out: (text: string) => void
  err: (text: string) => void
}

export async function main(argv: string[], io: Io): Promise<number> {
  let values: Record<string, string | undefined>
  try {
    ;({ values } = parseArgs({
      args: argv,
      options: {
        car: { type: "string" },
        track: { type: "string" },
        calibration: { type: "string" },
        "tow-gap": { type: "string" },
        "tow-weight": { type: "string" },
        fuel: { type: "string" },
        ballast: { type: "string" },
        "race-laps": { type: "string" },
        "race-minutes": { type: "string" },
        "fuel-rate": { type: "string" },
      },
      strict: true,
    }))
  } catch (e) {
    io.err(`${e instanceof Error ? e.message : String(e)}\n${USAGE}`)
    return 2
  }
  if (!values.car || !values.track) {
    io.err(USAGE)
    return 2
  }
  const numbers: Record<string, number> = {}
  for (const name of [
    "tow-gap",
    "tow-weight",
    "fuel",
    "ballast",
    "race-laps",
    "race-minutes",
    "fuel-rate",
  ]) {
    const raw = values[name]
    if (raw === undefined) continue
    const n = raw.trim() === "" ? Number.NaN : Number(raw)
    const most = name === "tow-weight" ? 1 : Number.POSITIVE_INFINITY
    if (!Number.isFinite(n) || n < 0 || n > most) {
      io.err(
        `--${name} needs a number from 0${most === 1 ? " to 1" : " up"}, not "${raw}"\n${USAGE}`,
      )
      return 2
    }
    numbers[name] = n
  }
  const raceLaps = numbers["race-laps"]
  if (raceLaps !== undefined && !(Number.isInteger(raceLaps) && raceLaps >= 1)) {
    io.err(`--race-laps needs a whole number of laps, not "${values["race-laps"]}"\n${USAGE}`)
    return 2
  }
  if (numbers["race-minutes"] === 0) {
    io.err(`--race-minutes needs a race longer than none\n${USAGE}`)
    return 2
  }
  if (numbers["race-laps"] !== undefined && numbers["race-minutes"] !== undefined) {
    io.err(`a race is laps or minutes, not both\n${USAGE}`)
    return 2
  }

  try {
    const car = await loadCar(values.car)
    const track = await loadTrack(values.track)
    const calibration = values.calibration
      ? checked(JSON.parse(await readFile(values.calibration, "utf8")), values.calibration)
      : undefined
    const o: SearchOptions = {
      ...(calibration?.power === undefined ? {} : { power: calibration.power }),
      ...(calibration?.drag === undefined ? {} : { drag: calibration.drag }),
      ...(calibration?.tow ? { towCurve: calibration.tow } : {}),
      ...(calibration?.cornerGrip ? { cornerGrip: calibration.cornerGrip } : {}),
      ...(numbers["tow-gap"] === undefined ? {} : { towGap: numbers["tow-gap"] }),
      ...(numbers["tow-weight"] === undefined ? {} : { towWeight: numbers["tow-weight"] }),
      ...(numbers.fuel === undefined ? {} : { fuel: numbers.fuel }),
      ...(numbers.ballast === undefined ? {} : { ballast: numbers.ballast }),
    }
    const found = optimize(car, track, o)
    const race = fuelFor(car, found.lap, found.towLap, numbers)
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
    io.out(
      `${JSON.stringify(
        {
          car: car.name,
          track: basename(values.track),
          values: { ...found.values, ...race?.values },
          ...(found.gearSet === undefined ? {} : { gearSet: found.gearSet }),
          ratios: found.setup,
          lapTime: found.lap.time,
          ...(found.towLap ? { towLapTime: found.towLap.time } : {}),
          baselineLapTime: found.baseline.time,
          worth: found.worth,
          ...(race?.fuel ? { fuel: race.fuel } : {}),
          assumptions,
        },
        null,
        2,
      )}\n`,
    )
    return 0
  } catch (e) {
    // A car or track that can't be read, or a calibration that isn't JSON.
    io.err(e instanceof Error ? e.message : String(e))
    return 1
  }
}

/** A calibration as `calibrate` writes one, or an error naming the file and what's wrong. */
function checked(read: unknown, file: string): Partial<Calibration> {
  const c = (read ?? {}) as Record<string, unknown>
  const wrong = (what: string) => new Error(`${file}: ${what}`)
  if (typeof read !== "object" || read === null) throw wrong("isn't a calibration")
  for (const key of ["power", "drag"] as const)
    if (
      c[key] !== undefined &&
      !(typeof c[key] === "number" && Number.isFinite(c[key]) && c[key] > 0)
    )
      throw wrong(`${key} isn't a positive number`)
  const numbers = (v: unknown) =>
    Array.isArray(v) && v.length > 0 && v.every((n) => typeof n === "number" && Number.isFinite(n))
  for (const [key, what] of [
    ["tow", "gaps and shares"],
    ["cornerGrip", "speeds and grips"],
  ] as const) {
    const curve = c[key] as { x?: unknown; y?: unknown } | null | undefined
    if (curve === undefined) continue
    if (typeof curve !== "object" || curve === null) throw wrong(`${key} isn't a curve`)
    if (
      !numbers(curve.x) ||
      !numbers(curve.y) ||
      (curve.x as number[]).length !== (curve.y as number[]).length
    )
      throw wrong(`${key} isn't two lists of numbers, ${what}, of one length`)
    const xs = curve.x as number[]
    if (xs.some((x, i) => i > 0 && !(x > xs[i - 1]!)))
      throw wrong(`${key}'s ${what.split(" ")[0]} don't rise one to the next`)
    if (key === "cornerGrip" && (curve.y as number[]).some((y) => !(y > 0)))
      throw wrong("cornerGrip has a grip of none or less")
  }
  return c as Partial<Calibration>
}

/**
 * The fuel a race of so many laps or minutes needs, at the server's fuel rate,
 * with FUEL_MARGIN over the sim's burn and a lap in reserve; the setup's FUEL
 * set to it where the car offers one. A timed race runs through the lap the
 * clock ends in. Nothing without a race length.
 */
function fuelFor(car: Car, lap: Lap, towLap: Lap | undefined, numbers: Record<string, number>) {
  const minutes = numbers["race-minutes"]
  // Run in a tow, a timed race fits more laps in.
  const fastest = Math.min(lap.time, towLap?.time ?? Number.POSITIVE_INFINITY)
  const laps =
    numbers["race-laps"] ??
    (minutes === undefined ? undefined : Math.ceil((minutes * 60) / fastest))
  if (laps === undefined) return undefined
  if (lap.fuel === undefined)
    return { values: {}, assumptions: ["no fuel: the car's files give no consumption"] }
  const perLap = lap.fuel * ((numbers["fuel-rate"] ?? 100) / 100)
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
