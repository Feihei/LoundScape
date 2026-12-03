/**
 * `scripts/resize-grid.py` is the step that lets a terrain grid be shrunk to
 * roughly the scan resolution without re-downloading tiles. Its contract:
 *
 *  - output size is exactly the requested one, on either axis;
 *  - every output value is an area-weighted average, so it can never fall
 *    outside the input's [min, max] — a resize must not invent relief;
 *  - a lone peak survives at its area share instead of being dropped by a
 *    nearest-neighbour pick (100 -> 25 over a 4:1 reduction).
 *
 * The Python module is imported through a subprocess because the repo's test
 * runner is Node. Python is only a tool here; the assertion that matters is
 * about the numbers the script produces. The model pipeline (scripts/*.py) is
 * a maintainer tool, not part of the deployed app, and CI runners ship Python
 * without numpy — so the tests skip instead of failing when numpy is absent,
 * the same way model-metadata tests skip without the shipped .glb assets.
 */
import { describe, expect, it } from 'vitest';

const SCRIPT = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location('rg', 'scripts/resize-grid.py')
rg = importlib.util.module_from_spec(spec)
spec.loader.exec_module(rg)
import numpy as np
rng = np.random.default_rng(7)
g = (rng.random((37, 53)) * 1000).astype(np.float32)
out = {'cases': [], 'peak': None}
for target in [53, 40, 12, 2]:
    for axis in (0, 1):
        r = rg.resize_axis(g, axis, target)
        out['cases'].append({
            'axis': axis, 'target': target,
            'shape': int(r.shape[axis]),
            'min': float(r.min()), 'max': float(r.max()),
            'in_min': float(g.min()), 'in_max': float(g.max()),
        })
peak = np.zeros((20, 20), dtype=np.float32)
peak[10, 10] = 100.0
r = rg.resize_axis(peak, 0, 10)
r = rg.resize_axis(r, 1, 10)
out['peak'] = float(r.max())
print(json.dumps(out))
`;

function pythonCommand(): string {
  return process.env.BOX_AGENT_PYTHON ?? 'python';
}

function runPython(): { cases: any[]; peak: number } {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { execFileSync } = require('node:child_process') as typeof import('node:child_process');
  const raw = execFileSync(pythonCommand(), ['-c', SCRIPT], { cwd: process.cwd(), encoding: 'utf8' });
  return JSON.parse(raw.trim().split('\n').pop() as string);
}

// Probe once per run, not once per test: if numpy is missing the three tests
// below would each fail on ModuleNotFoundError, which hides the point.
function numpyAvailable(): boolean {
  const { execFileSync } = require('node:child_process') as typeof import('node:child_process');
  try {
    execFileSync(pythonCommand(), ['-c', 'import numpy'], { cwd: process.cwd(), encoding: 'utf8' });
    return true;
  } catch {
    return false;
  }
}
const itWithNumpy = numpyAvailable() ? it : it.skip;

describe('resize-grid keeps the contract of an area average', () => {
  itWithNumpy('hits the requested length on each axis', () => {
    const { cases } = runPython();
    for (const c of cases) {
      expect(c.shape).toBe(c.target);
    }
  });

  itWithNumpy('never produces a value outside the input range', () => {
    const { cases } = runPython();
    for (const c of cases) {
      expect(c.min).toBeGreaterThanOrEqual(c.in_min - 1e-3);
      expect(c.max).toBeLessThanOrEqual(c.in_max + 1e-3);
    }
  });

  itWithNumpy('keeps a lone peak at its area share', () => {
    // 20x20 -> 10x10 is a 4:1 area reduction, so a single 100 m cell must
    // average to 25 m in its output cell, not disappear and not stay at 100.
    const { peak } = runPython();
    expect(peak).toBeCloseTo(25, 1);
  });
});