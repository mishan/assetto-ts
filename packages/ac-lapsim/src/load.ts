/**
 * Cars and tracks from the disk, for Node. Everything else in this package
 * reads bytes it is handed, so it runs in a browser as well (./core).
 */

import { readdir, readFile, stat } from "node:fs/promises"
import { basename, join } from "node:path"
import { latin1, readAcd } from "ac-cardata/core"
import { type Car, CarDataError, carFromFiles } from "./car.js"
import { type LapTrack, trackFromLine } from "./track.js"

const reason = (e: unknown) => (e instanceof Error ? e.message : String(e))

/**
 * A car from its `data.acd`, or from `<carDir>/data/` when it has no archive:
 * the game reads the archive when there is one, which is why unpacking a car
 * to edit it means deleting the archive.
 */
export async function loadCar(carDir: string): Promise<Car> {
  const name = basename(carDir)
  const refuse = (message: string, e?: unknown): never => {
    throw new CarDataError(`${name}: ${message}${e === undefined ? "" : `: ${reason(e)}`}`)
  }
  // Only a missing archive means read data/: one that can't be read is still
  // the one the game would use.
  const absent = (e: unknown) => (e as NodeJS.ErrnoException).code === "ENOENT"
  const acd = await readFile(join(carDir, "data.acd")).catch((e) =>
    absent(e) ? undefined : refuse("data.acd can't be read", e),
  )
  if (acd) {
    let files: Map<string, Uint8Array> = new Map()
    try {
      files = readAcd(acd, name)
    } catch (e) {
      refuse("data.acd", e)
    }
    // The archive's key is the folder's name; under another name every byte
    // decodes, wrongly, so check the result reads as an ini at all.
    const carIni = [...files].find(([n]) => n.toLowerCase() === "car.ini")?.[1]
    if (!carIni || !latin1(carIni).includes("[BASIC]"))
      refuse(
        "data.acd has no car.ini, or doesn't open with this folder's name; the folder must be named as the game names the car",
      )
    return carFromFiles(name, files)
  }
  const dataDir = join(carDir, "data")
  const names = await readdir(dataDir).catch((e) =>
    absent(e) ? [] : refuse("data/ can't be read", e),
  )
  const files = new Map<string, Buffer>()
  for (const n of names) {
    const path = join(dataDir, n)
    try {
      if ((await stat(path)).isFile()) files.set(n, await readFile(path))
    } catch (e) {
      refuse(`data/${n} can't be read`, e)
    }
  }
  if (files.size === 0) refuse("no data.acd, and no files in data/")
  return carFromFiles(name, files)
}

export async function loadTrack(layoutDir: string, step = 2): Promise<LapTrack> {
  const file = join(layoutDir, "ai", "fast_lane.ai")
  const buf = await readFile(file).catch((e: Error) => {
    throw new Error(`${file} can't be read: ${e.message}`)
  })
  return trackFromLine(buf, step)
}
