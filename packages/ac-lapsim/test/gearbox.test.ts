import { describe, expect, it } from "vitest"

import { bestGearbox, type Exposure, gearboxWorth } from "../src/gearbox.js"
import { ownSetup } from "../src/sim.js"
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
