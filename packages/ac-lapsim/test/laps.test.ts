import { parseFastLane, Track } from "ac-ai-line"
import { describe, expect, it } from "vitest"

import type { Car, RatioSetting } from "../src/car.js"
import {
  gapsAhead,
  matchGearing,
  type Sample,
  speedAlong,
  splitLaps,
  turnsPerMeter,
} from "../src/laps.js"
import { circle } from "./support/fast-lane.js"

const R = 100
const line = new Track(parseFastLane(circle(R, "left")))
const lapLength = line.length

/** A car going round the circle at a steady speed, sampled `hz` times a second from `t0`. */
function drive(o: {
  v: number
  seconds: number
  hz?: number
  t0?: number
  s0?: number
  out?: number
}): Sample[] {
  const hz = o.hz ?? 20
  const out: Sample[] = []
  for (let k = 0; k <= o.seconds * hz; k++) {
    const t = (o.t0 ?? 0) + k / hz
    const s = ((o.s0 ?? 0) + o.v * (t - (o.t0 ?? 0))) % lapLength
    const a = s / R
    // The circle's line, moved `out` meters outward (to the right of a left-hander).
    const r = R + (o.out ?? 0)
    const pos: [number, number, number] = [R - r * Math.cos(a), 0, r * Math.sin(a)]
    out.push({ t, pos, vel: [o.v * Math.sin(a), 0, o.v * Math.cos(a)], rpm: 0, gear: 3 })
  }
  return out
}

describe("laps from a car's samples", () => {
  it("times each complete trip round from where it crossed the start line, between samples", () => {
    const laps = splitLaps(line, drive({ v: 50, seconds: 40, s0: 30 }))
    // 40 s at 50 m/s is 2000 m: three crossings of a 628 m lap, so two whole laps.
    expect(laps.map((l) => l.time.toFixed(3))).toEqual(Array(2).fill((lapLength / 50).toFixed(3)))
    expect(laps[0]!.start).toBeCloseTo((lapLength - 30) / 50, 3)
    expect(laps.every((l) => l.complete && l.offTrack === 0)).toBe(true)
  })

  it("marks a lap with a stretch unseen as incomplete", () => {
    const samples = drive({ v: 50, seconds: 40 }).filter((x) => x.t < 20 || x.t > 20.8)
    expect(splitLaps(line, samples).map((l) => l.complete)).toEqual([false, true])
  })

  it("says how far past the edge a car went", () => {
    // The synthetic line's edges are 6 m either side.
    const laps = splitLaps(line, drive({ v: 50, seconds: 30, out: 8 }))
    expect(laps[0]!.offTrack).toBeCloseTo(2, 0)
  })

  it("gives the lap's speed along the track", () => {
    const [lap] = splitLaps(line, drive({ v: 42, seconds: 40 }))
    expect(speedAlong(lap!, [10, 300, 600])).toEqual([42, 42, 42].map((v) => expect.closeTo(v, 6)))
  })
})

describe("the gearing a car ran", () => {
  const setting = (ratios: number[], own: number): RatioSetting => ({
    choices: ratios.map((ratio) => ({ label: "", ratio })),
    own,
    default: ratios.indexOf(own),
    snapped: false,
    setting: "x",
  })
  const car = {
    gears: {
      kind: "each",
      gears: [setting([3, 2.9], 2.9), setting([2, 1.9], 2), setting([1.25, 1.2, 1.15], 1.2)],
    },
    final: setting([4, 3.8, 3.6], 4),
    tires: { front: { radius: 0.3 }, rear: { radius: 0.3 } },
  } as unknown as Car
  /** Samples in each gear of a setup, on a tire rolling `factor` of its stated radius. */
  /** A sample a twentieth of a second after the last, at speed v in gear g turning `rpm`. */
  const at = (t: number, v: number, gear: number, rpm: number): Sample => ({
    t,
    pos: [0, 0, 0],
    vel: [0, 0, v],
    rpm,
    gear,
  })
  const rpmOf = (v: number, ratio: number, factor: number) =>
    ((v / (0.3 * factor)) * ratio * 60) / (2 * Math.PI)
  /** Holding 30 m/s in each gear of a setup for a second, on a tire rolling `factor` of its stated radius. */
  const run = (gears: number[], final: number, factor: number, only?: number[]): Sample[] =>
    gears.flatMap((g, i) =>
      only && !only.includes(i + 1)
        ? []
        : Array.from({ length: 20 }, (_, k) =>
            at(i * 10 + k / 20, 30, i + 1, rpmOf(30, g * final, factor)),
          ),
    )

  it("finds each group's legal gearing and the tire's rolling radius they share", () => {
    // Seen in top gear only, 1.15 x 3.8 on this tire is exactly 1.2 x 3.6 on one
    // rolling 1.2% smaller; the group seen in every gear says which tire it is.
    const factor = (0.984 * (1.15 * 3.8)) / (1.2 * 3.6)
    const topOnly = turnsPerMeter(run([2.9, 2, 1.15], 3.8, factor, [3]))
    const full = turnsPerMeter(run([3, 1.9, 1.15], 3.6, factor))
    const { radiusFactor, matched } = matchGearing(car, [topOnly, full])
    expect(radiusFactor).toBeCloseTo(factor, 3)
    expect(matched.map((m) => m.setup)).toEqual([
      { gears: [2.9, 2, 1.15], final: 3.8 },
      { gears: [3, 1.9, 1.15], final: 3.6 },
    ])
    expect(Math.max(...matched.map((m) => m.error))).toBeLessThan(1e-3)
  })

  it("reads only where the car holds its speed in gear, above a crawl, and takes each gear's median", () => {
    const steady = run([3, 2, 1.2], 4, 1)
    // Accelerating hard in first, the driven tires slip and the engine turns 5% faster.
    const spinning = Array.from({ length: 20 }, (_, k) =>
      at(100 + k / 20, 15 + k, 1, rpmOf(15 + k, 12 * 1.05, 1)),
    )
    const crawling = Array.from({ length: 30 }, (_, k) => at(200 + k / 20, 5, 1, 3000))
    const neutral = Array.from({ length: 5 }, (_, k) => at(300 + k / 20, 30, 0, 3000))
    const k = turnsPerMeter(
      [...steady, ...spinning, ...crawling, ...neutral].sort((a, b) => a.t - b.t),
    )
    expect([...k.keys()].sort()).toEqual([1, 2, 3])
    expect([k.get(1), k.get(2)]).toEqual([
      expect.closeTo((3 * 4) / 0.3, 6),
      expect.closeTo((2 * 4) / 0.3, 6),
    ])
  })
})

describe("the gap to the car ahead", () => {
  it("measures it along the track at each moment, the short way round", () => {
    // Sampled half a sample apart, so one car's place at the other's moment is between its samples.
    const at = (s0: number, t0 = 0) =>
      splitLaps(line, drive({ v: 50, seconds: 40, s0, t0 })).flatMap((l) => l.samples)
    const [behind, ahead] = gapsAhead([at(0), at(50, 0.025)], lapLength)
    // Every moment, across the start line too; at the ends of the run the other car may be unseen.
    const seen = (gaps: number[]) => gaps.filter(Number.isFinite)
    for (const gaps of [behind!, ahead!])
      expect(seen(gaps).length).toBeGreaterThan(gaps.length * 0.9)
    for (const g of seen(behind!)) expect(g).toBeCloseTo(50 - 50 * 0.025, 1)
    for (const g of seen(ahead!)) expect(g).toBeCloseTo(lapLength - 50 + 50 * 0.025, 1)
    // While the car ahead goes unseen it could be anywhere, so there's no gap to give.
    const blind = at(50, 0.025).filter((x) => x.t < 20 || x.t > 25)
    const during = gapsAhead([at(0), blind], lapLength)[0]!.filter((_, i) => {
      const t = at(0)[i]!.t
      return t > 21 && t < 24
    })
    expect(during.length).toBeGreaterThan(0)
    expect(during.every((g) => g === Number.POSITIVE_INFINITY)).toBe(true)
    expect(gapsAhead([at(0)], lapLength)[0]!.every((g) => g === Number.POSITIVE_INFINITY)).toBe(
      true,
    )
  })
})
