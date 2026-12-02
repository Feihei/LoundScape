"""Area-weighted resize of an existing height grid.

Why not just re-run prep-dem.py at a smaller --size: the Copernicus tiles live
in the session scratch dir and were reclaimed. The grids are still here, and the
downsample is the only step that needs redoing.

Why area-weighted rather than nearest: the scanner turns one cell into one
energy value, so a point sample turns a ridge into alternating high/low rows.
Averaging keeps a ridge as a ridge.

Usage:
  python scripts/resize-grid.py --grid .tmpmodels/alps.grid.json --long 560
"""

from __future__ import annotations

import argparse
import json
import os

import numpy as np


def resize_axis(a: np.ndarray, axis: int, target: int) -> np.ndarray:
    """
    Area-averaged resize along one axis.

    Handles non-integer ratios by integrating over fractional cell ranges: for
    each output cell the source span is divided at every boundary it crosses,
    and each piece contributes in proportion to its overlap. Reducing to the
    same size is a no-op, and every output value stays inside the input's range
    (a plain index-pick can drop a lone peak entirely).
    """
    n = a.shape[axis]
    if target == n:
        return a
    moved = np.moveaxis(a, axis, 0)
    src = moved.astype(np.float64)
    flat = src.reshape(n, -1)

    # Source position of every output edge, in fractional cell units.
    edges = np.linspace(0.0, n, target + 1)
    out = np.zeros((target, flat.shape[1]), dtype=np.float64)

    for i in range(target):
        lo, hi = edges[i], edges[i + 1]
        span = hi - lo
        if span <= 0:
            continue
        first = int(np.floor(lo))
        last = int(np.ceil(hi))
        acc = np.zeros(flat.shape[1], dtype=np.float64)
        for s in range(max(0, first), min(n, last)):
            overlap = min(hi, s + 1) - max(lo, s)
            if overlap > 0:
                acc += flat[s] * (overlap / span)
        out[i] = acc

    return np.moveaxis(out.reshape((target,) + moved.shape[1:]), 0, axis)


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--grid", required=True, help="path to <name>.grid.json")
    ap.add_argument("--long", type=int, required=True,
                    help="target cells on the long axis")
    ap.add_argument("--out", default=None,
                    help="output grid path without extension (default: in place)")
    args = ap.parse_args()

    with open(args.grid, encoding="utf-8") as fh:
        meta = json.load(fh)
    rows, cols = int(meta["rows"]), int(meta["cols"])
    bin_path = args.grid.replace(".json", ".bin")
    heights = np.fromfile(bin_path, dtype="<f4").reshape(rows, cols)

    long_axis = 1 if cols >= rows else 0
    n_long = cols if long_axis == 1 else rows
    factor = n_long / args.long
    new_cols = max(2, int(round(cols / factor)))
    new_rows = max(2, int(round(rows / factor)))

    reduced = resize_axis(heights, 1, new_cols)
    reduced = resize_axis(reduced, 0, new_rows)

    out_base = args.out or args.grid[: -len(".grid.json")]
    os.makedirs(os.path.dirname(out_base) or ".", exist_ok=True)
    reduced.astype("<f4").tofile(f"{out_base}.grid.bin")

    cell_x = meta.get("cellSizeXM", meta["cellSizeM"]) * (cols / new_cols)
    cell_z = meta.get("cellSizeZM", meta["cellSizeM"]) * (rows / new_rows)
    meta.update(
        {
            "rows": new_rows,
            "cols": new_cols,
            "cellSizeM": float((cell_x + cell_z) / 2.0),
            "cellSizeXM": float(cell_x),
            "cellSizeZM": float(cell_z),
            "minElevM": float(reduced.min()),
            "maxElevM": float(reduced.max()),
        }
    )
    with open(f"{out_base}.grid.json", "w", encoding="utf-8") as fh:
        json.dump(meta, fh, indent=2)

    print(f"{new_cols}x{new_rows} @ {cell_x:.0f} x {cell_z:.0f} m "
          f"(from {cols}x{rows})")
    print(f"  span {new_cols * cell_x / 1000:.1f} x {new_rows * cell_z / 1000:.1f} km")
    print(f"  elevation {reduced.min():.0f}..{reduced.max():.0f} m")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())