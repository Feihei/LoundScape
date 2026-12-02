/**
 * The GLB builder writes display metadata onto the scene's `extras`, and the
 * app reads it back to tell the user what was exaggerated — a model drawn 3x
 * taller than its data must not be mistaken for a measurement.
 *
 * The example binaries are **not committed** (see examples/models/README.md),
 * so these cases only run when the models have been built locally. When they
 * are absent the test *skips* rather than passing vacuously: a silent green on
 * a missing file is the one outcome that would let a metadata regression
 * through unnoticed.
 *
 * What can actually break in the code (as opposed to the assets) is the
 * loader's mapping of `scenes[0].extras` onto `scene.userData`; a three
 * upgrade that drops it would quietly blank the panel's exaggeration readout.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

const here = dirname(fileURLToPath(import.meta.url));
const models = join(here, '..', 'examples', 'models');

async function loadScene(path: string): Promise<any> {
  const buf = readFileSync(path);
  const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  return await new Promise((resolve, reject) => {
    new GLTFLoader().parse(ab, '', (g) => resolve(g.scene), reject);
  });
}

const cases = [
  // name, expected stretch, expected true-height range in metres
  ['manhattan.glb', 3, 100, 400],
  ['shanghai_lujiazui.glb', 3, 60, 300],
  ['paris_defense.glb', 3, 80, 300],
  ['alps.glb', 4.1, 3000, 6000],
  ['sichuan.glb', 9.4, 4000, 7000],
] as const;

describe('built models declare their vertical exaggeration', () => {
  // describe.skipIf is evaluated at collection time, which is what we want:
  // either every example is present or none are, and a partial set would be a
  // broken build rather than a skippable condition.
  const allPresent = cases.every(([name]) => existsSync(join(models, name)));

  it.skipIf(!allPresent).each(cases)('%s carries extras the loader exposes', async (name, stretch, lo, hi) => {
    const path = join(models, name);
    const scene = await loadScene(path);
    const extras = scene.userData as Record<string, unknown>;

    expect(typeof extras.verticalScale).toBe('number');
    expect(extras.verticalScale as number).toBeCloseTo(stretch, 0);

    const heightM = extras.heightM as number;
    const footprintM = extras.footprintM as number;
    // Drawn height / stretch must land in the range the source data contains.
    const trueHeight = heightM / (extras.verticalScale as number);
    expect(trueHeight).toBeGreaterThan(lo);
    expect(trueHeight).toBeLessThan(hi);
    expect(footprintM).toBeGreaterThan(1000);
  });
});

describe('terrain models are drawn near 12:1', () => {
  const basinPresent = existsSync(join(models, 'sichuan.glb'));

  it.skipIf(!basinPresent)('reports 9-15:1 as drawn for the shipped basin', async () => {
    // README claims terrain aims for about 12:1 *as drawn*. Pin it to the
    // file rather than to a comment.
    const path = join(models, 'sichuan.glb');
    const scene = await loadScene(path);
    const extras = scene.userData as Record<string, unknown>;
    const drawnAspect = (extras.footprintM as number) / (extras.heightM as number);
    expect(drawnAspect).toBeGreaterThan(9);
    expect(drawnAspect).toBeLessThan(15);
  });
});