/**
 * Playhead position lookup for a playing buffer. Positions come from
 * `playheadPositions` at grain rate; here they are read at frame rate with
 * linear interpolation between grains.
 */
export function positionAtTime(positions: Float64Array, hopSeconds: number, tSec: number): number {
  if (positions.length === 0) {
    return 0;
  }
  if (!(hopSeconds > 0) || !(tSec > 0)) {
    return positions[0];
  }
  const i = Math.floor(tSec / hopSeconds);
  if (i >= positions.length - 1) {
    return positions[positions.length - 1];
  }
  if (i < 0) {
    return positions[0];
  }
  const frac = tSec / hopSeconds - i;
  const a = positions[i];
  return a + (positions[i + 1] - a) * frac;
}

/** Elapsed seconds of one traversal at `velocity` (1× = durationS). */
export function traversalSeconds(durationS: number, velocity: number): number {
  const v = Math.abs(velocity);
  return v > 1e-6 ? durationS / v : 0;
}
