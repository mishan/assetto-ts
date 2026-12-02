import { describe, expect, it } from "vitest"

import { parseFastLane, Track } from "../src/ai-line.js"
import { fastLane, loop, walk } from "./support/synthetic-track.js"

const track = (direction: "left" | "right") => new Track(parseFastLane(fastLane(loop(direction))))

describe("Track", () => {
  it.each(["left", "right"] as const)(
    "finds four %s-handers, numbered in lap order",
    (direction) => {
      const t = track(direction)
      expect(t.corners.map((c) => [c.name, c.direction])).toEqual(
        ["T1", "T2", "T3", "T4"].map((name) => [name, direction]),
      )
      // The first straight is 300 m; T1's tightest point is partway round its arc.
      expect(t.corners[0]!.apex).toBeGreaterThan(300)
      expect(t.corners[0]!.apex).toBeLessThan(300 + (Math.PI / 2) * 40)
    },
  )

  it("measures distance along the line, and puts the left of the car on the positive side", () => {
    // The first straight runs along +z, where AC's left is +x.
    const t = track("left")
    const p = t.project([3, 0, 100])
    expect(p.s).toBeCloseTo(100, 0)
    expect(p.lateral).toBeCloseTo(3, 1)
    expect(t.project([-2, 0, 100]).lateral).toBeCloseTo(-2, 1)
  })

  it("keeps a car on a bridge on the bridge, not the road under it", () => {
    // Up the first straight along x = 0, round, and back across it at z = 80
    // on a bridge 8 m up.
    const points = walk([
      { straight: 200 },
      { turn: "left", degrees: 180, radius: 50 },
      { straight: 100 },
      { turn: "left", degrees: 90, radius: 20 },
      { straight: 200 },
    ])
    const buf = fastLane(points)
    points.forEach(([x, z], i) => {
      if (i > 100 && Math.abs(z - 80) < 1 && x < 79) buf.writeFloatLE(8, 16 + i * 20 + 4)
    })
    const t = new Track(parseFastLane(buf))
    expect(t.project([0, 0, 80]).s).toBeCloseTo(80, 0)
    expect(t.project([0, 8, 80]).s).toBeGreaterThan(400)
  })

  it("finds a car beyond the points near the hint, on a dense line", () => {
    // Points 10 cm apart: 50 m round the curve is 500 points past a hint where it begins.
    const t = new Track(
      parseFastLane(
        fastLane(walk([{ straight: 100 }, { turn: "left", degrees: 360, radius: 30 }], 0.1)),
      ),
    )
    const p = t.pointAt(150)
    expect(t.project([p.x, p.y, p.z], 1000).s).toBeCloseTo(150, 1)
  })

  it("takes a hint on a short line of any length", () => {
    const t = new Track(
      parseFastLane(fastLane(walk([{ straight: 51 }, { turn: "left", degrees: 360, radius: 8 }]))),
    )
    expect(t.points.length % 2).toBe(1)
    expect(t.project([0, 0, 20], 5).s).toBeCloseTo(20, 0)
  })

  it("says how far past the edge a car is", () => {
    expect(track("left").project([8.5, 0, 100]).offTrack).toBeCloseTo(2.5, 1)
    expect(track("left").project([5, 0, 100]).offTrack).toBe(0)
  })

  it("names places the way a steward would", () => {
    const t = track("left")
    const t1 = t.corners[0]!
    expect(t.where(t1.apex)).toBe("T1 apex")
    expect(t.where(t1.entry - 100)).toBe("100 m before the turn-in to T1")
    expect(t.where(t1.exit + 60)).toMatch(/^\d+ m past the exit of T1$/)
  })

  it("measures gaps the short way round the lap", () => {
    const t = track("left")
    expect(t.gap(t.length - 5, 5)).toBeCloseTo(10, 3)
    expect(t.gap(5, t.length - 5)).toBeCloseTo(-10, 3)
  })

  it("reads the surface's normal at each point, and straight up without the extras", () => {
    const buf = fastLane(loop("left"))
    const extras = buf.length - parseFastLane(buf).length * 72
    const banked = [0.5, Math.sqrt(0.75), 0] as const
    for (const [k, v] of banked.entries()) buf.writeFloatLE(v, extras + 72 + 36 + k * 4)
    const points = parseFastLane(buf)
    expect(points[1]!.normal.map((v) => Number(v.toFixed(6)))).toEqual(
      banked.map((v) => Number(v.toFixed(6))),
    )
    expect(parseFastLane(buf.subarray(0, extras - 4))[1]!.normal).toEqual([0, 1, 0])
    // Between a leaning point and an upright one, it leans half as far, still unit length.
    buf.writeFloatLE(1, extras + 2 * 72 + 40)
    const t = new Track(parseFastLane(buf))
    const [x, y] = t.pointAt((t.points[1]!.s + t.points[2]!.s) / 2).normal
    expect(Math.atan2(x, y)).toBeCloseTo(Math.PI / 12, 3)
    expect(Math.hypot(x, y)).toBeCloseTo(1, 6)
  })

  it("keeps a normal unit length: scaled when it isn't, upright when it has no direction", () => {
    const buf = fastLane(loop("left"))
    const extras = buf.length - parseFastLane(buf).length * 72
    const write = (i: number, n: number[]) => {
      for (const [k, v] of n.entries()) buf.writeFloatLE(v, extras + i * 72 + 36 + k * 4)
    }
    write(1, [0, 2, 0])
    write(2, [0, 0, 0])
    write(3, [Number.NaN, 1, 0])
    write(4, [0, 1, 0])
    write(5, [0, -1, 0])
    const points = parseFastLane(buf)
    expect([1, 2, 3].map((i) => points[i]!.normal)).toEqual([
      [0, 1, 0],
      [0, 1, 0],
      [0, 1, 0],
    ])
    // Halfway between opposite normals there's no direction to scale.
    const t = new Track(points)
    const mid = t.pointAt((points[4]!.s + points[5]!.s) / 2).normal
    expect(Math.hypot(...mid)).toBeCloseTo(1, 6)
  })

  it.each([
    [2, /2 bytes, too short for its header/],
    [16 + 20 * 3, /ends before the last of them/],
  ])("refuses a racing line cut short at %d bytes", (bytes, message) => {
    expect(() => parseFastLane(fastLane(loop("left")).subarray(0, bytes))).toThrow(message)
  })

  it("refuses a racing line in a version nobody has measured", () => {
    const buf = fastLane(loop("left"))
    buf.writeUInt32LE(8, 0)
    expect(() => parseFastLane(buf)).toThrow(/version 8/)
  })
})

it("reads a line handed as a window at an odd offset into larger memory, as Node's pooled Buffers are", () => {
  const whole = fastLane(loop("left"))
  const memory = new Uint8Array(whole.length + 7)
  memory.set(whole, 3)
  const points = parseFastLane(memory.subarray(3, 3 + whole.length))
  expect(points.length).toBeGreaterThan(0)
  expect(points).toEqual(parseFastLane(whole))
})
