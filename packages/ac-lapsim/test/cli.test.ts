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

/** The test car's folder under `name`, with some of its files changed. */
async function carFolder(name: string, over: Record<string, string> = {}) {
  const folder = join(dir, name)
  await mkdir(join(folder, "data"), { recursive: true })
  for (const [file, body] of Object.entries({ ...CAR, ...over }))
    await writeFile(join(folder, "data", file), body, "latin1")
  return folder
}

beforeAll(async () => {
  dir = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), "ac-lapsim-cli-"))
  carDir = await carFolder("touring")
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
    expect(Object.keys(result.worth).sort()).toEqual(Object.keys(result.values).sort())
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

  it("fuels a race of so many laps, 10% over the sim's burn and a lap in reserve", async () => {
    const plain = JSON.parse(
      (await run("--car", carDir, "--track", layout, "--race-laps", "10")).out,
    )
    expect(plain.fuel.laps).toBe(10)
    expect(plain.fuel.liters).toBeCloseTo(plain.fuel.perLap * 1.1 * 11, 6)
    expect(plain.values.FUEL).toBe(Math.ceil(plain.fuel.liters))
    const doubled = JSON.parse(
      (await run("--car", carDir, "--track", layout, "--race-laps", "10", "--fuel-rate", "200"))
        .out,
    )
    expect(doubled.fuel.perLap).toBeCloseTo(2 * plain.fuel.perLap, 6)
  })

  it("sets fuel in tenths as tenths, without a sum of steps' float noise", async () => {
    const tenths = await carFolder("tenths", {
      "setup.ini": CAR["setup.ini"]!.replace(
        "[FUEL]\nMIN=1\nMAX=60\nSTEP=1",
        "[FUEL]\nMIN=1\nMAX=60\nSTEP=0.1",
      ),
    })
    // Three laps' fuel came to 1 + 23 steps of 0.1, printed as 3.3000000000000003.
    const out = await run("--car", tenths, "--track", layout, "--race-laps", "3")
    expect(out.out).toMatch(/"FUEL": \d+(\.\d)?,?\n/)
  })

  it("counts a timed race's laps through the one the clock ends in, at its faster lap, in a tow", async () => {
    const file = join(dir, "tow.json")
    await writeFile(file, JSON.stringify({ power: 1, drag: 1, tow: { x: [0, 150], y: [0.4, 0] } }))
    const { lapTime, towLapTime, fuel } = JSON.parse(
      (await run("--car", carDir, "--track", layout, "--calibration", file, "--race-minutes", "60"))
        .out,
    )
    expect(Math.ceil(3600 / towLapTime)).toBeGreaterThan(Math.ceil(3600 / lapTime))
    expect(fuel.laps).toBe(Math.ceil(3600 / towLapTime))
  })

  it.each([
    ["its setup's most", "[FUEL]\nFUEL=30\nMAX_FUEL=90", 60],
    ["its tank", "[FUEL]\nFUEL=30\nMAX_FUEL=50", 50],
  ])(
    "fills the car to %s, and says a stop is needed, when the race needs more",
    async (_, fuel, most) => {
      const folder = await carFolder(`tank-${most}`, {
        "car.ini": CAR["car.ini"]!.replace("[FUEL]\nFUEL=30\nMAX_FUEL=60", fuel),
      })
      const { values, assumptions } = JSON.parse(
        (await run("--car", folder, "--track", layout, "--race-laps", "500")).out,
      )
      expect(values.FUEL).toBe(most)
      expect(assumptions.join("\n")).toMatch(/more than the car takes: a stop/)
    },
  )

  it("fills the car to its most without a stop when the race fits, though the setup's next step doesn't", async () => {
    // Steps of 7 from 1 run 57, then 64, past the 60 the car takes; the race needs 59.
    const folder = await carFolder("sevens", {
      "setup.ini": CAR["setup.ini"]!.replace(
        "[FUEL]\nMIN=1\nMAX=60\nSTEP=1",
        "[FUEL]\nMIN=1\nMAX=60\nSTEP=7",
      ),
    })
    const plain = JSON.parse(
      (await run("--car", folder, "--track", layout, "--race-laps", "10")).out,
    )
    const rate = (59 / plain.fuel.liters) * 100
    const { fuel, values, assumptions } = JSON.parse(
      (await run("--car", folder, "--track", layout, "--race-laps", "10", "--fuel-rate", `${rate}`))
        .out,
    )
    expect(fuel.liters).toBeCloseTo(59, 6)
    expect(values.FUEL).toBe(60)
    expect(assumptions.join("\n")).not.toMatch(/a stop/)
  })

  it.each([
    ["the last step under it, and says a stop is needed", "MAX_FUEL=60", 59, true],
    ["a step the tank holds, with no stop", "MAX_FUEL=61", 61, false],
  ])(
    "fills a car whose tank caps it short of the setup's most to %s",
    async (_, tank, fuel, stop) => {
      // Steps of 2 from 1 to 99; the race needs 59.5.
      const folder = await carFolder(`odds-${fuel}`, {
        "car.ini": CAR["car.ini"]!.replace("MAX_FUEL=60", tank),
        "setup.ini": CAR["setup.ini"]!.replace(
          "[FUEL]\nMIN=1\nMAX=60\nSTEP=1",
          "[FUEL]\nMIN=1\nMAX=99\nSTEP=2",
        ),
      })
      const plain = JSON.parse(
        (await run("--car", folder, "--track", layout, "--race-laps", "10")).out,
      )
      const rate = (59.5 / plain.fuel.liters) * 100
      const { values, assumptions } = JSON.parse(
        (
          await run(
            "--car",
            folder,
            "--track",
            layout,
            "--race-laps",
            "10",
            "--fuel-rate",
            `${rate}`,
          )
        ).out,
      )
      expect(values.FUEL).toBe(fuel)
      expect(/a stop/.test(assumptions.join("\n"))).toBe(stop)
    },
  )

  it("sets no fuel, and says why, for a tank smaller than the setup's least", async () => {
    const folder = await carFolder("thimble", {
      "setup.ini": CAR["setup.ini"]!.replace(
        "[FUEL]\nMIN=1\nMAX=60\nSTEP=1",
        "[FUEL]\nMIN=70\nMAX=99\nSTEP=1",
      ),
    })
    const { values, assumptions } = JSON.parse(
      (await run("--car", folder, "--track", layout, "--race-laps", "10")).out,
    )
    expect(values.FUEL).toBeUndefined()
    expect(assumptions).toContain("no fuel: the tank holds less than the setup's least")
  })

  it("says it can't fuel a car whose files give no consumption", async () => {
    const folder = await carFolder("thirstless", {
      "car.ini": CAR["car.ini"]!.replace("CONSUMPTION=0.0031\n", ""),
    })
    const { code, out } = await run("--car", folder, "--track", layout, "--race-laps", "10")
    expect(code).toBe(0)
    const result = JSON.parse(out)
    expect([result.fuel, result.values.FUEL]).toEqual([undefined, undefined])
    expect(result.assumptions).toContain("no fuel: the car's files give no consumption")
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
      ["--car", "x", "--track", "y", "--race-minutes", "0"],
      /--race-minutes needs a race longer than none/,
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
