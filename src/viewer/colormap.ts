/**
 * Energy → colour for the record landscape. Kept pure (no Three.js) so the
 * mapping can be unit-tested and reused by the 2D inset canvas.
 *
 * Energies are normalized 0…1 across `dynRangeDb`, matching the scan boundary
 * mapping in `core/mapping` (bottom of bbox = −dynRangeDb, top = 0 dBFS).
 */

export type Rgb = [number, number, number];

/** sRGB stops; converted to linear on the way out (Three.js working space). */
const STOPS: Array<{ t: number; rgb: Rgb }> = [
  // A multi-hue heat ramp (viridis-like). Single-hue ramps read as "a blue
  // object"; hue turns make the surface read as measured data.
  { t: 0.0, rgb: [0.016, 0.012, 0.04] },
  { t: 0.18, rgb: [0.09, 0.062, 0.235] },
  { t: 0.36, rgb: [0.169, 0.227, 0.459] },
  { t: 0.52, rgb: [0.141, 0.369, 0.471] },
  { t: 0.66, rgb: [0.122, 0.541, 0.455] },
  { t: 0.8, rgb: [0.337, 0.69, 0.416] },
  { t: 0.92, rgb: [0.714, 0.82, 0.373] },
  { t: 1.0, rgb: [0.949, 0.941, 0.753] },
];
function srgbToLinear(c: number): number {
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

export function clamp01(x: number): number {
  return x < 0 ? 0 : x > 1 ? 1 : x;
}

/**
 * Linear magnitude → normalized energy in 0…1 over the record's dynamic range.
 * Silence (magnitude ≤ 0) maps to 0 so it sits flat on the landscape floor.
 */
export function energyFromMagnitude(magnitude: number, dynRangeDb: number): number {
  if (!(magnitude > 0) || !(dynRangeDb > 0)) {
    return 0;
  }
  const db = 20 * Math.log10(magnitude);
  if (!Number.isFinite(db)) {
    return 0;
  }
  return clamp01((db + dynRangeDb) / dynRangeDb);
}

/** Normalized energy → linear-space RGB, written into `out`. */
export function energyToRgb(energy: number, out: Rgb = [0, 0, 0]): Rgb {
  const t = clamp01(energy);
  let i = 0;
  while (i < STOPS.length - 2 && t > STOPS[i + 1].t) {
    i++;
  }
  const a = STOPS[i];
  const b = STOPS[i + 1];
  const span = b.t - a.t;
  const f = span > 0 ? (t - a.t) / span : 0;
  // Interpolate in sRGB (perceptually smoother ramp), then linearize.
  out[0] = srgbToLinear(a.rgb[0] + (b.rgb[0] - a.rgb[0]) * f);
  out[1] = srgbToLinear(a.rgb[1] + (b.rgb[1] - a.rgb[1]) * f);
  out[2] = srgbToLinear(a.rgb[2] + (b.rgb[2] - a.rgb[2]) * f);
  return out;
}

/** Convenience for 2D canvases: 0…255 sRGB triple. */
export function energyToByteRgb(energy: number): Rgb {
  const t = clamp01(energy);
  let i = 0;
  while (i < STOPS.length - 2 && t > STOPS[i + 1].t) {
    i++;
  }
  const a = STOPS[i];
  const b = STOPS[i + 1];
  const f = (t - a.t) / Math.max(1e-6, b.t - a.t);
  return [
    Math.round((a.rgb[0] + (b.rgb[0] - a.rgb[0]) * f) * 255),
    Math.round((a.rgb[1] + (b.rgb[1] - a.rgb[1]) * f) * 255),
    Math.round((a.rgb[2] + (b.rgb[2] - a.rgb[2]) * f) * 255),
  ];
}
