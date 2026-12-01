import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"

import { loadTrack, type TrackPoint, trackFromLine } from "../src/track.js"

interface Pt {
  x: number
  y: number
  z: number
  /** Unit surface normal. */
  n: [number, number, number]
}

/** A fast_lane.ai (version 7) with these points and their normals. */
function fastLane(points: Pt[]): Buffer {
  const head = Buffer.alloc(16)
  head.writeUInt32LE(7, 0)
  head.writeUInt32LE(points.length, 4)
  const body = Buffer.alloc(points.length * 20)
  let s = 0
  points.forEach((p, i) => {
    const q = points[i - 1]
    if (q) s += Math.hypot(p.x - q.x, p.y - q.y, p.z - q.z)
    body.writeFloatLE(p.x, i * 20)
    body.writeFloatLE(p.y, i * 20 + 4)
    body.writeFloatLE(p.z, i * 20 + 8)
    body.writeFloatLE(s, i * 20 + 12)
    body.writeUInt32LE(i, i * 20 + 16)
  })
  const count = Buffer.alloc(4)
  count.writeUInt32LE(points.length)
  const extra = Buffer.alloc(points.length * 72)
  points.forEach((p, i) => {
    extra.writeFloatLE(6, i * 72 + 20)
    extra.writeFloatLE(6, i * 72 + 24)
    for (const [k, v] of p.n.entries()) extra.writeFloatLE(v, i * 72 + 36 + k * 4)
  })
  return Buffer.concat([head, body, count, extra])
}

/**
 * A circle of radius r, driven turning left or right, one point a meter, with
 * the surface leaning `bank` radians toward the car's left and the road
 * rising `grade` meters a meter for the first half and falling after.
 */
function circle(r: number, turn: "left" | "right", bank = 0, grade = 0): Buffer {
  const n = Math.round(2 * Math.PI * r)
  const sign = turn === "left" ? 1 : -1
  const points: Pt[] = []
  for (let i = 0; i < n; i++) {
    const a = (i / n) * 2 * Math.PI
    // Start at the origin heading +z; AC's left of forward (fx, fz) is (fz, -fx).
    const fx = sign * Math.sin(a)
    const fz = Math.cos(a)
    const x = sign * r * (1 - Math.cos(a))
    const z = r * Math.sin(a)
    const [lx, lz] = [fz, -fx]
    const half = n / 2
    const y = grade * (i < half ? i : n - i)
    points.push({ x, y, z, n: [lx * Math.sin(bank), Math.cos(bank), lz * Math.sin(bank)] })
  }
  return fastLane(points)
}

const away = (points: readonly TrackPoint[], skip: number) =>
  points.filter((_, i) => i >= skip && i < points.length - skip)

describe("a track from its racing line", () => {
  it.each([
    ["left", 1 / 100],
    ["right", -1 / 100],
  ] as const)("reads a circle turned %s as curvature %d, positive to the left", (turn, k) => {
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

  it.each([
    [0.4, 0.4],
    [-0.3, -0.3],
  ])("reads a surface leaning %d radians to the left as that bank", (bank, expected) => {
    for (const p of trackFromLine(circle(150, "left", bank)).points)
      expect(p.bank).toBeCloseTo(expected, 3)
  })

  it("reads the road's rise along the lap as its grade", () => {
    const t = trackFromLine(circle(200, "left", 0, 0.05))
    const half = t.points.length / 2
    // Away from the crest and the foot, where the grade turns over.
    for (const p of away(t.points.slice(0, half), 20)) expect(p.grade).toBeCloseTo(0.05, 2)
    for (const p of away(t.points.slice(half), 20)) expect(p.grade).toBeCloseTo(-0.05, 2)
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
