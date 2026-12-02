import { describe, expect, it } from "vitest"

import { bestGearbox, type Exposure, exposure, gearboxWorth } from "../src/gearbox.js"
import { type Lap, ownSetup } from "../src/sim.js"
import { car } from "./support/car.js"

/** A small deterministic generator, so a failing seed can be run again. */
function random(seed: number) {
  let s = seed
  return () => {
    s = (s * 1103515245 + 12345) % 2147483648
    return s / 2147483648
  }
}

/** What drive is worth at random speeds, with random grip, and random shift costs. */
function randomExposure(r: () => number): Exposure {
  const bins = 400
  const points = Array.from({ length: bins }, () =>
    r() < 0.3 ? [{ worth: r() * 1e-6, traction: 2000 + r() * 8000 }] : [],
  )
  const shift = Float64Array.from({ length: bins }, () => (r() < 0.5 ? r() * 0.2 : 0))
  return { points, shift }
}

describe("what more drive is worth on a lap", () => {
  it("reads a lap of 200,000 points, as a fine step on a long track gives", () => {
    const n = 200_000
    const lap: Lap = {
      time: 0,
      speed: Array.from({ length: n }, (_, i) => 10 + (i % 100) / 10),
      gear: Array(n).fill(1),
      rpm: Array(n).fill(0),
      limiter: 0,
      gas: Array(n).fill(1),
      pulling: Array.from({ length: n }, (_, i) => i % 100 !== 99),
      traction: Array(n).fill(5000),
      held: Array.from({ length: n }, (_, i) => i % 100 === 99),
    }
    const c = car({})
    const e = exposure(c, ownSetup(c), {}, 0.05, [{ lap, weight: 1 }])
    expect(e.points.flat()).toHaveLength(n - n / 100)
  })

  it("is ds^2 / m x the sum of 1 / v^3 on to where the speed is next held, through shifts and across the start", () => {
    // Held at point 2; pulling at 3, 4, 0 and 1; shifting at 5, still on the way up.
    const speed = [30, 35, 25, 10, 15, 20]
    const lap: Lap = {
      time: 0,
      speed,
      gear: speed.map(() => 1),
      rpm: speed.map(() => 0),
      limiter: 0,
      gas: speed.map(() => 1),
      pulling: [true, true, false, true, true, false],
      traction: speed.map((_, i) => 1000 + i),
      held: [false, false, true, false, false, false],
    }
    const c = car({})
    const e = exposure(c, ownSetup(c), {}, 2, [{ lap, weight: 1 }])
    const after = (from: number[]) => from.reduce((t, i) => t + 2 / speed[i]! ** 3, 0)
    const expected = new Map([
      [3, after([3, 4, 5, 0, 1])],
      [4, after([4, 5, 0, 1])],
      [0, after([0, 1])],
      [1, after([1])],
    ])
    const found = e.points.flat()
    expect(found).toHaveLength(4)
    for (const [i, sum] of expected) {
      const p = found.find((x) => x.traction === 1000 + i)!
      expect(p.worth).toBeCloseTo((2 * sum) / 1000, 15)
    }
  })
})

describe("the gearbox dynamic programming proposes", () => {
  const seeds = Array.from({ length: 60 }, (_, i) => i + 1)

  it.each(seeds)("seed %d: is worth as much as the best of every legal gearbox", (seed) => {
    const r = random(seed)
    const c = car({
      shiftUpMs: 50 + r() * 150,
      engine: {
        torque: { x: [0, 3000, 6000, 9000], y: [150, 300 + r() * 100, 350, 250] },
        limiter: 8000,
        idle: 1000,
        inertia: 0,
        turbos: [],
      },
    })
    const e = randomExposure(r)
    const gears = 2 + Math.floor(r() * 3)
    const choices = Array.from({ length: gears }, (_, i) =>
      Array.from({ length: 4 }, () => 3.2 / (i + 1) + (r() - 0.5) * 1.2),
    )
    const final = 3 + r() * 2
    const worth = (picks: number[]) => gearboxWorth(c, ownSetup(c), {}, e, choices, picks, final)

    let best = Number.NEGATIVE_INFINITY
    const every = (i: number, picks: number[]): void => {
      if (i === gears) {
        best = Math.max(best, worth(picks))
        return
      }
      for (let k = 0; k < 4; k++) {
        const ratio = choices[i]![k]!
        if (i > 0 && !(ratio < choices[i - 1]![picks[i - 1]!]!)) continue
        every(i + 1, [...picks, k])
      }
    }
    every(0, [])

    const own = choices.map(() => 0)
    const picked = bestGearbox(c, ownSetup(c), {}, e, choices, own, final)
    if (best === Number.NEGATIVE_INFINITY) {
      expect(picked).toBeUndefined()
      return
    }
    expect(picked).toBeDefined()
    expect(worth(picked!)).toBeCloseTo(best, 9)
  })
})
