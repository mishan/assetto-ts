/** Laps closer than this, seconds, are as fast; the choice nearer the car's own wins. */
const TIE = 0.01

export interface Candidate<T> {
  at: T
  score: number
  distance: number
}

/**
 * Of the choices within a tie of the fastest seen, the one nearest the car's
 * own, then the faster. Measured from the fastest seen, not from the choice
 * in hand, so a run of near ties can't drift further than one tie from it.
 */
export function pick<T>(candidates: readonly Candidate<T>[], fastest: number): Candidate<T> {
  const close = candidates.filter((c) => c.score <= fastest + TIE)
  return close.sort((a, b) => a.distance - b.distance || a.score - b.score)[0] ?? candidates[0]!
}
