import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { loadTrack } from "../src/load.js"
import { type TrackPoint, trackFromLine } from "../src/track.js"
import { circle, fastLane, type Pt, walk } from "./support/fast-lane.js"

const away = (points: readonly TrackPoint[], skip: number) =>
  points.filter((_, i) => i >= skip && i < points.length - skip)

describe("a track from its racing line", () => {
  it.each([
    ["left", 1 / 100],
    ["right", -1 / 100],
  ] as const)("reads a circle turned %s as curvature %s, positive to the left", (turn, k) => {
    const t = trackFromLine(circle(100, turn))
    for (const p of t.points) expect(p.curvature).toBeCloseTo(k, 4)
  })

  it("resamples the lap to the step asked, closing on itself", () => {
    const t = trackFromLine(circle(100, "left"), 2)
    expect(t.length).toBeCloseTo(2 * Math.PI * 100, 0)
    expect(t.step * t.points.length).toBeCloseTo(t.length, 6)
    expect(t.points[1]!.s - t.points[0]!.s).toBeCloseTo(t.step, 6)
    expect(Math.abs(t.step - 2)).toBeLessThan(0.01)
  })

  it.each([0.4, -0.3])("reads a surface leaning %s radians to the left as that bank", (bank) => {
    for (const p of trackFromLine(circle(150, "left", bank)).points)
      expect(p.bank).toBeCloseTo(bank, 3)
  })

  it("keeps the sign of a hairpin that turns more than half a turn within the smoothing", () => {
    const t = trackFromLine(
      walk([{ straight: 100 }, { turn: "left", degrees: 300, radius: 4 }, { straight: 100 }]),
    )
    const apex = t.points.find((p) => p.s > 110)!
    expect(apex.curvature).toBeGreaterThan(0.1)
  })

  it.each([
    [0, /can't be laid along a lap/],
    [-2, /can't be laid along a lap/],
    [Number.NaN, /can't be laid along a lap/],
    [Number.MIN_VALUE, /lays more than 10000000 points/],
  ])("refuses a step of %s m", (step, message) => {
    expect(() => trackFromLine(circle(100, "left"), step)).toThrow(message)
  })

  it("refuses a lap too short to measure a corner over", () => {
    expect(() => trackFromLine(circle(15, "left"))).toThrow(/94 m lap is too short/)
  })

  it("reads the road's rise along the lap as its grade", () => {
    const t = trackFromLine(circle(200, "left", 0, 0.05))
    const half = t.points.length / 2
    // Away from the crest and the foot, where the grade turns over.
    for (const p of away(t.points.slice(0, half), 20)) expect(p.grade).toBeCloseTo(0.05, 2)
    for (const p of away(t.points.slice(half), 20)) expect(p.grade).toBeCloseTo(-0.05, 2)
  })

  it("reads the climb turning over: down over the crest, up at the foot, by the slope it turns through", () => {
    // Up at 5% for half the lap and down again: the crest halfway, the foot at the start.
    const t = trackFromLine(circle(200, "left", 0, 0.05))
    const half = t.points.length / 2
    const turned = (from: number, to: number) =>
      t.points.slice(from, to).reduce((sum, p) => sum + p.vertical * t.step, 0)
    const near = 40 / t.step
    expect(turned(half - near, half + near)).toBeCloseTo(-2 * Math.atan(0.05), 3)
    expect(turned(0, near) + turned(t.points.length - near, t.points.length)).toBeCloseTo(
      2 * Math.atan(0.05),
      3,
    )
    for (const p of away(t.points.slice(0, half), near)) expect(p.vertical).toBeCloseTo(0, 6)
  })

  it("smooths a kink in the line instead of reading it as a corner", () => {
    const n = 1000
    const points: Pt[] = Array.from({ length: n }, (_, i) => {
      const a = (i / n) * 2 * Math.PI
      const r = 160 + (i === 300 ? 0.3 : 0)
      return { x: r * (1 - Math.cos(a)), y: 0, z: r * Math.sin(a), n: [0, 1, 0] }
    })
    const k = trackFromLine(fastLane(points)).points.map((p) => p.curvature)
    expect(Math.max(...k)).toBeLessThan(1.25 / 160)
  })
})

describe("loading a track's layout", () => {
  let dir: string
  beforeAll(async () => {
    dir = await mkdtemp(join(process.env.TMPDIR ?? tmpdir(), "ac-lapsim-track-"))
  })
  afterAll(() => rm(dir, { recursive: true, force: true }))

  it("reads ai/fast_lane.ai in the layout's folder", async () => {
    await mkdir(join(dir, "oval", "ai"), { recursive: true })
    await writeFile(join(dir, "oval", "ai", "fast_lane.ai"), circle(100, "left", 0.5))
    const t = await loadTrack(join(dir, "oval"))
    expect(t.points[0]!.bank).toBeCloseTo(0.5, 3)
  })

  it("refuses a layout without one, naming the file", async () => {
    await expect(loadTrack(join(dir, "nowhere"))).rejects.toThrow(/nowhere\/ai\/fast_lane\.ai/)
  })
})
