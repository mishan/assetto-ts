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
    const n = Number(raw)
    if (!Number.isFinite(n) || n < 0) {
      io.err(`--${name} needs a number of zero or more, not ${raw}\n${USAGE}`)
      return 2
    }
    numbers[name] = n
  }

  try {
    const car = await loadCar(values.car)
    const track = await loadTrack(values.track)
    const calibration = values.calibration
      ? (JSON.parse(await readFile(values.calibration, "utf8")) as Partial<Calibration>)
      : undefined
    const o: SearchOptions = {
      ...(calibration?.power === undefined ? {} : { power: calibration.power }),
      ...(calibration?.drag === undefined ? {} : { drag: calibration.drag }),
      ...(calibration?.tow ? { towCurve: calibration.tow } : {}),
      ...(numbers["tow-gap"] === undefined ? {} : { towGap: numbers["tow-gap"] }),
      ...(numbers["tow-weight"] === undefined ? {} : { towWeight: numbers["tow-weight"] }),
      ...(numbers.fuel === undefined ? {} : { fuel: numbers.fuel }),
      ...(numbers.ballast === undefined ? {} : { ballast: numbers.ballast }),
    }
    const found = optimize(car, track, o)
    const assumptions = [
      ...found.assumptions,
      ...(calibration ? [] : ["uncalibrated: power, drag and grip as the car's files state them"]),
      // Calibration fits grip only where corners, not the engine, set the speed; not yet.
      ...(calibration ? ["grip as the car's files state it"] : []),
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
