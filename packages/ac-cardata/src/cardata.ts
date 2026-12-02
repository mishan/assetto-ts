/**
 * What a car's own data says about it: the files in its `data/` folder, or
 * packed into `data.acd`, and the few numbers in them that place things on the
 * car. Read-only and in memory; nothing here writes an archive or keeps what
 * it read.
 */

import { readFile } from "node:fs/promises"
import { basename, join } from "node:path"

import {
  type AcdFiles,
  driverEyes,
  readAcd as readAcdBytes,
  type Vec3,
  type WheelOffsets,
  wheelsFromSuspension,
} from "./core.js"

export * from "./core.js"

/** The files inside a car's data archive, by name. */
export type CarFiles = Map<string, Buffer>

/** `readAcd` from ./core, each file as a Buffer on the same memory. */
export function readAcd(buf: Uint8Array, folder: string): CarFiles {
  const files: AcdFiles = readAcdBytes(buf, folder)
  return new Map([...files].map(([n, d]) => [n, Buffer.from(d.buffer, d.byteOffset, d.byteLength)]))
}

/**
 * One file of a car's data, from `<carDir>/data/` when the car is unpacked and
 * from its `data.acd` otherwise; undefined when it has neither or the file is
 * not in them. The archive's key is the folder's name, so `carDir` has to be
 * the car's own folder, named as the game names it.
 */
export async function readCarFile(carDir: string, name: string): Promise<Buffer | undefined> {
  const unpacked = await readFile(join(carDir, "data", name)).catch(() => undefined)
  if (unpacked !== undefined) return unpacked
  const acd = await readFile(join(carDir, "data.acd")).catch(() => undefined)
  return acd ? readAcd(acd, basename(carDir)).get(name) : undefined
}

/**
 * A car's wheel offsets from `<cars>/<model>`, unpacked `data/` first, then
 * `data.acd`; undefined when the car has neither or they can't be read.
 */
export async function carWheels(carsDir: string, model: string): Promise<WheelOffsets | undefined> {
  const ini = await readCarFile(join(carsDir, model), "suspensions.ini")
  return ini ? wheelsFromSuspension(ini.toString("latin1")) : undefined
}

/** A car's driver's eyes from `<cars>/<model>`; undefined when its data can't be read. */
export async function carDriverEyes(carsDir: string, model: string): Promise<Vec3 | undefined> {
  const ini = await readCarFile(join(carsDir, model), "car.ini")
  return ini ? driverEyes(ini.toString("latin1")) : undefined
}
