/**
 * `ac-lapsim --car <car folder> --track <layout folder>`: the gearing that
 * laps fastest, as JSON on stdout, for a tool that writes the setup file.
 * Exits 2 on a usage mistake and 1 when the car or track can't be read.
 */

import { readFile } from "node:fs/promises"
import { basename } from "node:path"
import { parseArgs } from "node:util"
import type { Calibration } from "./calibrate.js"
import { loadCar } from "./car.js"
import { optimize, type SearchOptions } from "./search.js"
import { loadTrack } from "./track.js"

const USAGE = `usage: ac-lapsim --car <car folder> --track <track layout folder>
  [--calibration <file.json>] [--tow-gap <m>] [--tow-weight <0-1>] [--fuel <l>] [--ballast <kg>]`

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
  for (const name of ["tow-gap", "tow-weight", "fuel", "ballast"]) {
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
      ...car.warnings,
    ]
    io.out(
      `${JSON.stringify(
        {
          car: car.name,
          track: basename(values.track),
          values: found.values,
          ...(found.gearSet === undefined ? {} : { gearSet: found.gearSet }),
          ratios: found.setup,
          lapTime: found.lap.time,
          ...(found.towLap ? { towLapTime: found.towLap.time } : {}),
          baselineLapTime: found.baseline.time,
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
