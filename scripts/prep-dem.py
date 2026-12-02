#!/usr/bin/env python3
"""Prepare a Copernicus DEM tile for the LoundScape scanner.

Why this step exists at all:
  * Copernicus GLO-30/GLO-90 tiles are 1 deg x 1 deg in EPSG:4326. Treating one
    grid cell as a square in metres squashes the model east-west by 1/cos(lat)
    (32% at Manhattan, 41% at the Alps). Everything here is converted to local
    metres first, so the sculpture keeps true proportions.
  * The scanner is capped at 16M vertices / 4M triangles, i.e. about 1413x1413
    for a solid heightfield. A 1 deg tile at 30 m is 3600x3600, so the grid has
    to be reduced. Box averaging (not nearest) keeps ridge lines clean.
  * Copernicus COGs use the floating-point TIFF predictor, which the pure-Python
    TIFF decoders cannot read. rasterio/GDAL handles it.

Output (read by scripts/grid-to-glb.ts):
  <out>.grid.bin   Float32 little-endian, row-major, rows*cols
  <out>.grid.json  { rows, cols, cellSizeM, name, source, minElevM, maxElevM }

Usage:
  python scripts/prep-dem.py --tiles N45_00_E006_00 --size 640 \
      --name alps --out examples/models/alps
"""

from __future__ import annotations

import argparse
import json
import math
import os
import sys

import numpy as np

try:
    import rasterio
    from rasterio.windows import Window
except ImportError:  # pragma: no cover - operator guidance
    sys.exit("prep-dem: rasterio is required (pip install rasterio)")


BUCKET = "https://copernicus-dem-90m.s3.amazonaws.com"


def tile_path(tile: str, cache_dir: str) -> str:
    """Returns a cached tile path, downloading it once if needed."""
    path = os.path.join(cache_dir, f"{tile}.tif")
    if os.path.exists(path) and os.path.getsize(path) > 0:
        return path
    raise FileNotFoundError(
        f"prep-dem: missing tile {path}\n"
        f"  fetch it with:\n"
        f"  curl -L -o {path} "
        f"{BUCKET}/Copernicus_DSM_COG_30_{tile}_DEM/Copernicus_DSM_COG_30_{tile}_DEM.tif"
    )


def read_tile(tile: str, cache_dir: str) -> tuple[np.ndarray, float, float]:
    """Reads one 1-degree tile; returns (heights, north_lat, west_lon)."""
    path = tile_path(tile, cache_dir)
    with rasterio.open(path) as ds:
        data = ds.read(1).astype(np.float64)
        west = ds.bounds.left
        north = ds.bounds.top
    return data, north, west


def stitch(tiles: list[str], cache_dir: str) -> tuple[np.ndarray, float, float, float]:
    """
    Mosaics tiles into one grid.

    Accepts either a single north-south column (same longitude) or a rectangle,
    arranged by their own georeferencing rather than by argument order — tile
    names are opaque and a caller should not have to sort them.
    """
    loaded = []
    for tile in tiles:
        data, north, west = read_tile(tile, cache_dir)
        loaded.append((tile, data, north, west))
        print(f"  {tile}: {data.shape[1]}x{data.shape[0]}  "
              f"{np.nanmin(data):.0f}..{np.nanmax(data):.0f} m", flush=True)

    cell_deg = 1.0 / loaded[0][1].shape[1]
    # Row = latitude band (north at top), column = longitude band (west first).
    norths = sorted({round(n, 6) for _, _, n, _ in loaded}, reverse=True)
    wests = sorted({round(w, 6) for _, _, _, w in loaded})
    n_rows, n_cols = len(norths), len(wests)
    band_h, band_w = loaded[0][1].shape
    mosaic = np.full((n_rows * band_h, n_cols * band_w), np.nan, dtype=np.float64)

    for _, data, north, west in loaded:
        r = norths.index(round(north, 6))
        c = wests.index(round(west, 6))
        mosaic[r * band_h:(r + 1) * band_h, c * band_w:(c + 1) * band_w] = data

    if np.isnan(mosaic).all():
        raise ValueError("prep-dem: no data after mosaicking")

    north_lat = norths[0]
    west_lon = wests[0]
    return mosaic, north_lat, west_lon, cell_deg


def to_metres(
    heights: np.ndarray, north_lat: float, cell_deg: float
) -> tuple[np.ndarray, tuple[float, float, float]]:
    """
    Returns the per-axis ground size of one cell, in metres.

    A geographic cell is not a square: at latitude L, 1 deg of longitude covers
    cos(L) times as many metres as 1 deg of latitude. At 30 N that is a 15% gap,
    so measuring both axes with the latitude figure squashes the terrain
    north-south. The two sizes are therefore kept apart and travel to the mesh
    builder, which uses them for X and Z independently.

    Local equirectangular approximation: exact at the centre latitude and
    within ~1% across a 5 deg span at these latitudes, far below the 90 m data
    resolution.
    """
    rows, cols = heights.shape
    centre_lat = north_lat - (rows * cell_deg) / 2.0
    m_per_deg_lat = 111_132.0 - 559.8 * math.cos(2 * math.radians(centre_lat))
    m_per_deg_lon = 111_320.0 * math.cos(math.radians(centre_lat))

    cell_lat_m = cell_deg * m_per_deg_lat
    cell_lon_m = cell_deg * m_per_deg_lon
    return heights, (min(cell_lat_m, cell_lon_m), cell_lon_m, cell_lat_m)


def box_downsample(grid: np.ndarray, target: int) -> tuple[np.ndarray, float]:
    """
    Area-averaged downsample to about `target` cells on the long axis.

    Box averaging instead of point sampling because the scanner turns each cell
    into one energy value: averaging keeps a ridge as a ridge, while nearest
    sampling turns a steep face into alternating high/low rows.
    """
    rows, cols = grid.shape
    factor = max(1, int(round(max(rows, cols) / target)))
    if factor == 1:
        return grid, 1.0
    out_rows = rows // factor
    out_cols = cols // factor
    trimmed = grid[: out_rows * factor, : out_cols * factor]
    reduced = trimmed.reshape(out_rows, factor, out_cols, factor).mean(axis=(1, 3))
    return reduced, float(factor)


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--tiles", nargs="+", required=True,
                    help="Copernicus tile names, e.g. N45_00_E006_00")
    ap.add_argument("--cache-dir", default=None,
                    help="where the .tif tiles live (default: session scratch)")
    ap.add_argument("--size", type=int, default=640,
                    help="target cells on the long axis (default 640)")
    ap.add_argument("--name", required=True, help="model name, used in the GLB")
    ap.add_argument("--out", required=True, help="output path without extension")
    ap.add_argument("--attribution", default="Copernicus DEM GLO-90")
    args = ap.parse_args()

    cache_dir = args.cache_dir or os.environ.get("DEM_CACHE_DIR") or "."
    print(f"prep-dem: {args.name}")
    heights, north_lat, west_lon, cell_deg = stitch(args.tiles, cache_dir)

    heights = np.nan_to_num(heights, nan=float(np.nanmin(heights)))
    grid, (cell_m, cell_lon_m, cell_lat_m) = to_metres(heights, north_lat, cell_deg)
    print(f"  geographic grid {grid.shape[1]}x{grid.shape[0]} @ {cell_deg*3600:.0f}\"")
    print(f"  ground cell: {cell_lon_m:.1f} m (E-W) x {cell_lat_m:.1f} m (N-S)")

    reduced, factor = box_downsample(grid, args.size)
    out_rows, out_cols = reduced.shape
    eff_cell_x = cell_lon_m * factor
    eff_cell_z = cell_lat_m * factor
    print(f"  downsample x{factor} -> {out_cols}x{out_rows} @ "
          f"{eff_cell_x:.0f} m (E-W) x {eff_cell_z:.0f} m (N-S)")
    print(f"  span {out_cols*eff_cell_x/1000:.1f} x {out_rows*eff_cell_z/1000:.1f} km")
    print(f"  elevation {reduced.min():.0f}..{reduced.max():.0f} m")

    os.makedirs(os.path.dirname(args.out) or ".", exist_ok=True)
    bin_path = f"{args.out}.grid.bin"
    meta_path = f"{args.out}.grid.json"
    reduced.astype("<f4").tofile(bin_path)
    meta = {
        "name": args.name,
        "rows": int(out_rows),
        "cols": int(out_cols),
        # cellSizeM is the mean, for readers that assume square cells;
        # the per-axis pair is what the mesh builder actually uses.
        "cellSizeM": float((eff_cell_x + eff_cell_z) / 2.0),
        "cellSizeXM": float(eff_cell_x),
        "cellSizeZM": float(eff_cell_z),
        "source": args.attribution,
        "tiles": args.tiles,
        "minElevM": float(reduced.min()),
        "maxElevM": float(reduced.max()),
        "centreLat": float(north_lat - (grid.shape[0] * cell_deg) / 2.0),
    }
    with open(meta_path, "w", encoding="utf-8") as fh:
        json.dump(meta, fh, indent=2)
    print(f"  wrote {bin_path}")
    print(f"  wrote {meta_path}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
