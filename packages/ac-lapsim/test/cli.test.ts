import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { main } from "../src/cli.js"
import { CAR } from "./support/car-files.js"
import { circle } from "./support/fast-lane.js"

let dir: string
let carDir: string
let layout: string

beforeAll(async () => {
  dir = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), "ac-lapsim-cli-"))
  carDir = join(dir, "touring")
  await mkdir(join(carDir, "data"), { recursive: true })
  for (const [name, body] of Object.entries(CAR))
    await writeFile(join(carDir, "data", name), body, "latin1")
  layout = join(dir, "ring", "oval")
  await mkdir(join(layout, "ai"), { recursive: true })
  await writeFile(join(layout, "ai", "fast_lane.ai"), circle(300, "left"))
})
afterAll(() => rm(dir, { recursive: true, force: true }))

async function run(...argv: string[]) {
  let out = ""
  let err = ""
  const code = await main(argv, { out: (t) => (out += t), err: (t) => (err += t) })
  return { code, out, err }
}

describe("the command line", () => {
  it("prints the gearing that laps fastest, named by setup.ini section", async () => {
    const { code, out } = await run("--car", carDir, "--track", layout)
    expect(code).toBe(0)
    const result = JSON.parse(out)
    expect(result).toMatchObject({ car: "touring", track: "oval", values: expect.any(Object) })
    expect(result.lapTime).toBeLessThanOrEqual(result.baselineLapTime)
    expect(result.assumptions).toContain(
      "uncalibrated: power, drag and grip as the car's files state them",
    )
  })

  it("applies a calibration, and lists what it couldn't calibrate", async () => {
    const file = join(dir, "calibration.json")
    await writeFile(file, JSON.stringify({ power: 1.5, drag: 1, unidentified: ["tow"] }))
    const plain = JSON.parse((await run("--car", carDir, "--track", layout)).out)
    const { code, out } = await run("--car", carDir, "--track", layout, "--calibration", file)
    expect(code).toBe(0)
    const calibrated = JSON.parse(out)
    expect(calibrated.lapTime).toBeLessThan(plain.lapTime)
    expect(calibrated.assumptions).toEqual(
      expect.arrayContaining(["tow wasn't calibrated", "grip as the car's files state it"]),
    )
  })

  it("takes corners with the calibration's grip by corner speed", async () => {
    const file = join(dir, "grip.json")
    await writeFile(
      file,
      JSON.stringify({ power: 1, drag: 1, cornerGrip: { x: [10, 40], y: [0.5, 0.5] } }),
    )
    const plain = JSON.parse((await run("--car", carDir, "--track", layout)).out)
    const { code, out } = await run("--car", carDir, "--track", layout, "--calibration", file)
    expect(code).toBe(0)
    const gripped = JSON.parse(out)
    expect(gripped.lapTime).toBeGreaterThan(plain.lapTime)
    expect(gripped.assumptions).toContain("braking and traction grip as the car's files state them")
  })

  it("fuels a race of so many laps, 15% over the sim's burn and a lap in reserve", async () => {
    const plain = JSON.parse(
      (await run("--car", carDir, "--track", layout, "--race-laps", "10")).out,
    )
    expect(plain.fuel.laps).toBe(10)
    expect(plain.fuel.liters).toBeCloseTo(plain.fuel.perLap * 1.15 * 11, 6)
    expect(plain.values.FUEL).toBe(Math.ceil(plain.fuel.liters))
    const doubled = JSON.parse(
      (await run("--car", carDir, "--track", layout, "--race-laps", "10", "--fuel-rate", "200"))
        .out,
    )
    expect(doubled.fuel.perLap).toBeCloseTo(2 * plain.fuel.perLap, 6)
  })

  it("counts a timed race's laps from the lap time, and the lap the clock ends in", async () => {
    const { lapTime, fuel } = JSON.parse(
      (await run("--car", carDir, "--track", layout, "--race-minutes", "20")).out,
    )
    expect(fuel.laps).toBe(Math.ceil((20 * 60) / lapTime) + 1)
  })

  it("fills the tank, and says a stop is needed, when the race needs more", async () => {
    const { values, assumptions } = JSON.parse(
      (await run("--car", carDir, "--track", layout, "--race-laps", "500")).out,
    )
    expect(values.FUEL).toBe(60)
    expect(assumptions.join("\n")).toMatch(/more than the car takes: a stop/)
  })

  it.each([
    [["--track", "x"], /usage: ac-lapsim/],
    [["--car", "x", "--track", "y", "--fuel", "lots"], /--fuel needs a number/],
    [["--car", "x", "--track", "y", "--wing", "3"], /Unknown option '--wing'/],
    [["--car", "x", "--track", "y", "--fuel", " "], /--fuel needs a number/],
    [
      ["--car", "x", "--track", "y", "--tow-weight", "1.5"],
      /--tow-weight needs a number from 0 to 1/,
    ],
    [
      ["--car", "x", "--track", "y", "--race-laps", "0"],
      /--race-laps needs a whole number of laps/,
    ],
    [
      ["--car", "x", "--track", "y", "--race-laps", "2.5"],
      /--race-laps needs a whole number of laps/,
    ],
    [
      ["--car", "x", "--track", "y", "--race-laps", "10", "--race-minutes", "20"],
      /a race is laps or minutes, not both/,
    ],
  ])("refuses %j as a usage mistake, with exit code 2", async (argv, message) => {
    const { code, err } = await run(...argv)
    expect(code).toBe(2)
    expect(err).toMatch(message)
  })

  it.each([
    [{ power: "fast" }, /power isn't a positive number/],
    [{ drag: -1 }, /drag isn't a positive number/],
    [{ tow: { x: [5, 15], y: [0.2] } }, /tow isn't two lists of numbers/],
    [{ tow: null }, /tow isn't a curve/],
    [{ cornerGrip: { x: [10], y: ["x"] } }, /cornerGrip isn't two lists of numbers/],
    [{ cornerGrip: { x: [20, 10], y: [1, 1] } }, /cornerGrip's speeds don't rise one to the next/],
    [{ cornerGrip: { x: [10, 20], y: [1, 0] } }, /cornerGrip has a grip of none or less/],
    [null, /isn't a calibration/],
  ])(
    "exits 1 on a calibration %j that isn't one, naming the file",
    async (calibration, message) => {
      const file = join(dir, "broken.json")
      await writeFile(file, JSON.stringify(calibration))
      const { code, err } = await run("--car", carDir, "--track", layout, "--calibration", file)
      expect(code).toBe(1)
      expect(err).toMatch(new RegExp(`broken\\.json: ${message.source}`))
    },
  )

  it("exits 1 naming the car when its data can't be read", async () => {
    const { code, err } = await run("--car", join(dir, "nowhere"), "--track", layout)
    expect(code).toBe(1)
    expect(err).toMatch(/^nowhere: no data\.acd/)
  })
})
