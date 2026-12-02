/** Racing lines written in the fast_lane.ai layout, built so their shape is known. */

export interface Pt {
  x: number
  y: number
  z: number
  /** Unit surface normal. */
  n: [number, number, number]
}

/** A fast_lane.ai (version 7) with these points and their normals, as a plain byte array, as a browser holds it. */
export function fastLane(points: Pt[]): Uint8Array {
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
  return Uint8Array.from(Buffer.concat([head, body, count, extra]))
}

/**
 * A circle of radius r, driven turning left or right, one point a meter, with
 * the surface leaning `bank` radians toward the car's left and the road
 * rising `grade` meters a meter for the first half and falling after.
 */
export function circle(r: number, turn: "left" | "right", bank = 0, grade = 0): Uint8Array {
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

export type Leg = { straight: number } | { turn: "left" | "right"; degrees: number; radius: number }

/**
 * A line walked leg by leg from the origin heading +z, a point a meter, flat
 * and upright. Turning left turns toward AC's left of forward (fx, fz), which
 * is (fz, -fx).
 */
export function walk(legs: readonly Leg[]): Uint8Array {
  let [x, z, fx, fz] = [0, 0, 0, 1]
  const points: Pt[] = []
  for (const leg of legs) {
    const steps =
      "straight" in leg ? leg.straight : Math.round((leg.degrees / 180) * Math.PI * leg.radius)
    const turn =
      "straight" in leg
        ? 0
        : ((leg.turn === "left" ? 1 : -1) * (leg.degrees / 180) * Math.PI) / steps
    for (let k = 0; k < steps; k++) {
      points.push({ x, y: 0, z, n: [0, 1, 0] })
      x += fx
      z += fz
      const [lx, lz] = [fz, -fx]
      ;[fx, fz] = [
        Math.cos(turn) * fx + Math.sin(turn) * lx,
        Math.cos(turn) * fz + Math.sin(turn) * lz,
      ]
    }
  }
  return fastLane(points)
}
