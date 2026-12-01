/**
 * A track as a lap simulation needs it: the racing line at an even step, with
 * how sharply it turns, how far the surface leans across it, and how steeply
 * it climbs at each point. Read from the layout's `ai/fast_lane.ai`, whose
 * line is the path driven; its target speeds belong to whatever car recorded
 * it and aren't used.
 */

import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { parseFastLane, Track } from "ac-ai-line"

export interface TrackPoint {
  /** Meters along the lap from the start line. */
  s: number
  /** 1/m, positive turning left. */
  curvature: number
  /** Radians the surface leans across the line, positive when its normal leans left, as on the outside of a left-hander's banking. */
  bank: number
  /** Meters of rise a meter along. */
  grade: number
  /** 1/m, how fast the climb steepens: positive through a dip, negative over a crest. */
  vertical: number
}

export interface LapTrack {
  length: number
  step: number
  points: TrackPoint[]
}

/** Heading is taken across this much line, so a point off by centimeters doesn't swing it. */
const CHORD_M = 5
/** A centimeter's step round the longest circuit is well under this. */
const MAX_POINTS = 10_000_000
/** Curvature and grade are measured across this much line, so a kink isn't a corner. */
const SMOOTH_M = 30

export async function loadTrack(layoutDir: string, step = 2): Promise<LapTrack> {
  const file = join(layoutDir, "ai", "fast_lane.ai")
  const buf = await readFile(file).catch((e: Error) => {
    throw new Error(`${file} can't be read: ${e.message}`)
  })
  return trackFromLine(buf, step)
}

export function trackFromLine(fastLane: Buffer, step = 2): LapTrack {
  if (!(step > 0) || !Number.isFinite(step))
    throw new Error(`a step of ${step} m can't be laid along a lap`)
  const line = new Track(parseFastLane(fastLane))
  if (line.length < 4 * SMOOTH_M)
    throw new Error(`a ${line.length.toFixed(0)} m lap is too short to read`)
  const n = Math.max(3, Math.round(line.length / step))
  // A step so fine the points can't all be held.
  if (n > MAX_POINTS)
    throw new Error(`a step of ${step} m lays more than ${MAX_POINTS} points along a lap`)
  const ds = line.length / n
  const wrap = (s: number) => ((s % line.length) + line.length) % line.length
  const at = (s: number) => line.pointAt(wrap(s))
  const heading = (s: number) => {
    const a = at(s - CHORD_M / 2)
    const b = at(s + CHORD_M / 2)
    return Math.atan2(b.x - a.x, b.z - a.z)
  }
  // AC's left of forward (fx, fz) is (fz, -fx): turning left raises atan2(fx, fz).
  // Summed a couple of meters at a time, each kept within half a turn, so
  // crossing atan2's seam isn't a full turn and a hairpin turning more than
  // half a turn within the window keeps its sign.
  const turned = (from: number, to: number) => {
    const parts = Math.ceil((to - from) / 2)
    let total = 0
    let last = heading(from)
    for (let j = 1; j <= parts; j++) {
      const h = heading(from + ((to - from) * j) / parts)
      let d = h - last
      while (d > Math.PI) d -= 2 * Math.PI
      while (d < -Math.PI) d += 2 * Math.PI
      total += d
      last = h
    }
    return total
  }
  const points: TrackPoint[] = []
  for (let i = 0; i < n; i++) {
    const s = i * ds
    const h = heading(s)
    const [fx, fz] = [Math.sin(h), Math.cos(h)]
    const { normal } = at(s)
    const rise = at(s + SMOOTH_M / 2).y - at(s - SMOOTH_M / 2).y
    const slope = (c: number) =>
      Math.atan((at(c + SMOOTH_M / 2).y - at(c - SMOOTH_M / 2).y) / SMOOTH_M)
    points.push({
      s,
      curvature: turned(s - SMOOTH_M / 2, s + SMOOTH_M / 2) / SMOOTH_M,
      bank: Math.asin(Math.max(-1, Math.min(1, normal[0] * fz - normal[2] * fx))),
      grade: rise / SMOOTH_M,
      vertical: (slope(s + SMOOTH_M / 2) - slope(s - SMOOTH_M / 2)) / SMOOTH_M,
    })
  }
  return { length: line.length, step: ds, points }
}
