#!/usr/bin/env python3
"""Turn an Overpass building export into a printable OSM footprint grid.

This is deliberately a *rasterisation* step, not a mesh step. A city block at
100 m cells is ~1500 buildings in a 2 km box; extruding every footprint would
blow past the scanner's 4M-triangle cap and would also read as isolated spikes
rather than a skyline. Rasterising to a height grid keeps one value per cell,
which is exactly the resolution the scanner can hear anyway.

Height resolution order (first hit wins):
  1. `height` (metres, plain number, optional trailing 'm')
  2. `building:levels` x storey height (3.2 m, the OSM convention)
  3. `building` type default (apartments 24 m, house 9 m, ...)
  4. global median of the resolved values, so a blank block is not a hole

The chosen source is reported per building, because that is the thing that
decides whether a model is trustworthy: Manhattan is 86% real `height`,
Shanghai is 3.7%, and no amount of processing fixes that.

Output (read by scripts/grid-to-glb.ts):
  <out>.grid.bin   Float32 little-endian, row-major, rows*cols
  <out>.grid.json  { rows, cols, cellSizeM, name, source, minElevM, maxElevM }

Usage:
  python scripts/osm-to-grid.py --osm in.json --name manhattan \
      --cell 60 --out examples/models/manhattan
"""

from __future__ import annotations

import argparse
import json
import math
import os
import re
import sys
from collections import Counter

import numpy as np

# Metres per floor when only `building:levels` is mapped. 3.2 m is the value the
# Simple 3D Buildings convention assumes and what large imports use.
METRES_PER_LEVEL = 3.2

# Fallbacks by `building` value, keyed loosely so `building:part` values work too.
TYPE_HEIGHT_M = {
    "garage": 3.0,
    "garages": 3.0,
    "shed": 2.5,
    "hut": 2.5,
    "kiosk": 3.0,
    "greenhouse": 4.0,
    "house": 9.0,
    "detached": 9.0,
    "bungalow": 5.0,
    "residential": 15.0,
    "apartments": 24.0,
    "dormitory": 18.0,
    "hotel": 30.0,
    "commercial": 18.0,
    "retail": 12.0,
    "office": 30.0,
    "industrial": 12.0,
    "warehouse": 12.0,
    "school": 12.0,
    "university": 18.0,
    "hospital": 24.0,
    "church": 18.0,
    "cathedral": 30.0,
    "temple": 15.0,
    "mosque": 15.0,
    "civic": 15.0,
    "government": 20.0,
    "public": 15.0,
    "train_station": 15.0,
    "transportation": 12.0,
    "parking": 9.0,
    "yes": 12.0,
}


def parse_metres(value: str | None) -> float | None:
    """Parses `height` values: '45', '45.5 m', "148'" (feet)."""
    if not value:
        return None
    text = value.strip().lower().replace(",", ".")
    feet = text.endswith("'") or text.endswith("ft")
    match = re.match(r"^(-?\d+(?:\.\d+)?)", text)
    if not match:
        return None
    number = float(match.group(1))
    if feet:
        number *= 0.3048
    # Reject obvious nonsense rather than letting it set the model's peak.
    if number <= 0 or number > 1200:
        return None
    return number


def resolve_height(tags: dict[str, str], median_fallback: float | None) -> tuple[float, str]:
    """Returns (height in metres, which source was used)."""
    direct = parse_metres(tags.get("height"))
    if direct is not None:
        return direct, "height"

    levels = tags.get("building:levels")
    if levels:
        try:
            value = float(levels)
            if 0 < value <= 250:
                return value * METRES_PER_LEVEL, "levels"
        except ValueError:
            pass

    kind = tags.get("building", "yes")
    if kind in TYPE_HEIGHT_M:
        return TYPE_HEIGHT_M[kind], f"type:{kind}"
    if median_fallback is not None:
        return median_fallback, "median"
    return 12.0, "default"


def ring_area(ring: list[tuple[float, float]]) -> float:
    """Shoelace area in the projected plane; sign gives the winding."""
    total = 0.0
    for i in range(len(ring)):
        x0, y0 = ring[i]
        x1, y1 = ring[(i + 1) % len(ring)]
        total += x0 * y1 - x1 * y0
    return total / 2.0


def fill_polygon(
    heights: np.ndarray,
    ring: list[tuple[float, float]],
    height: float,
    min_x: float,
    min_z: float,
    cell_x: float,
    cell_z: float,
) -> None:
    """
    Scanline-fills one footprint into the height grid, keeping the taller value.

    Scanline rather than a nested point-in-polygon test per cell: at 12 m cells a
    5 km window is ~170k cells per building, and the point test would dominate
    the whole run. One edge-intersection sort per row is linear instead.
    """
    rows, cols = heights.shape
    ring_xs = [p[0] for p in ring]
    ring_zs = [p[1] for p in ring]
    r0 = max(0, int(math.floor((min(ring_zs) - min_z) / cell_z)))
    r1 = min(rows - 1, int(math.ceil((max(ring_zs) - min_z) / cell_z)))
    n = len(ring)

    for r in range(r0, r1 + 1):
        z = min_z + r * cell_z
        crossings = []
        for i in range(n):
            x0, y0 = ring[i]
            x1, y1 = ring[(i + 1) % n]
            if (y0 > z) != (y1 > z):
                crossings.append(x0 + (z - y0) * (x1 - x0) / (y1 - y0))
        if len(crossings) < 2:
            continue
        crossings.sort()
        for k in range(0, len(crossings) - 1, 2):
            x_start, x_end = crossings[k], crossings[k + 1]
            c0 = max(0, int(math.ceil((x_start - min_x) / cell_x)))
            c1 = min(cols - 1, int(math.floor((x_end - min_x) / cell_x)))
            for c in range(c0, c1 + 1):
                # Tallest wins: overlapping footprints are usually a podium plus
                # its tower, and the tower is what you hear.
                if height > heights[r, c]:
                    heights[r, c] = height
    del ring_xs


def project(lat: float, lon: float, lat0: float, lon0: float) -> tuple[float, float]:
    """
    Local metric projection, equirectangular about (lat0, lon0).

    Chosen over UTM because it is exact at the centre and simpler to audit; over
    a 2-3 km city window the error is centimetres. Web Mercator would also work
    but its 1/cos(lat) stretch (1.32x at Manhattan) has to be undone anyway to
    get metres back out, so doing it directly is one step instead of two.
    """
    m_per_deg_lat = 111_132.0 - 559.8 * math.cos(2 * math.radians(lat0))
    m_per_deg_lon = 111_320.0 * math.cos(math.radians(lat0))
    return (lon - lon0) * m_per_deg_lon, (lat - lat0) * m_per_deg_lat


def load_buildings(path: str) -> list[dict]:
    with open(path, encoding="utf-8") as fh:
        payload = json.load(fh)
    elements = payload.get("elements", [])
    buildings = []
    for el in elements:
        tags = el.get("tags") or {}
        if "building" not in tags:
            continue
        geom = el.get("geometry")
        if not geom or len(geom) < 3:
            continue
        buildings.append({"tags": tags, "geometry": geom})
    return buildings


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--osm", required=True, help="Overpass JSON with building geometry")
    ap.add_argument("--name", required=True, help="model name, used in the GLB")
    ap.add_argument("--cell", type=float, default=60.0,
                    help="target cell size in metres (default 60)")
    ap.add_argument("--out", required=True, help="output path without extension")
    args = ap.parse_args()

    buildings = load_buildings(args.osm)
    if not buildings:
        sys.exit(f"osm-to-grid: no building geometry in {args.osm}")
    print(f"osm-to-grid: {args.name}")
    print(f"  {len(buildings)} building footprints")

    # Project every ring once.
    lats = [p["lat"] for b in buildings for p in b["geometry"]]
    lons = [p["lon"] for b in buildings for p in b["geometry"]]
    lat0 = (min(lats) + max(lats)) / 2.0
    lon0 = (min(lons) + max(lons)) / 2.0

    rings = []
    for b in buildings:
        ring = [project(p["lat"], p["lon"], lat0, lon0) for p in b["geometry"]]
        if len(ring) >= 3:
            rings.append((ring, b["tags"]))
    if not rings:
        sys.exit("osm-to-grid: every footprint collapsed")

    # Median of the directly-tagged heights gives the fallback a local value
    # instead of a global guess.
    direct_heights = [
        h for h in (parse_metres(t.get("height")) for _, t in rings) if h is not None
    ]
    median_fallback = float(np.median(direct_heights)) if direct_heights else None

    xs = [x for ring, _ in rings for x, _ in ring]
    zs = [y for ring, _ in rings for _, y in ring]
    min_x, max_x = min(xs), max(xs)
    min_z, max_z = min(zs), max(zs)
    width_m = max_x - min_x
    depth_m = max_z - min_z
    cols = max(2, int(round(width_m / args.cell)) + 1)
    rows = max(2, int(round(depth_m / args.cell)) + 1)
    cell_x = width_m / (cols - 1)
    cell_z = depth_m / (rows - 1)
    print(f"  extent {width_m/1000:.2f} x {depth_m/1000:.2f} km -> {cols}x{rows} @ "
          f"{cell_x:.1f}x{cell_z:.1f} m")

    heights = np.zeros((rows, cols), dtype=np.float64)
    sources: Counter[str] = Counter()

    for ring, tags in rings:
        area = abs(ring_area(ring))
        if area < 1.0:
            continue  # digitised slivers: a cell of noise, not a building
        height, source = resolve_height(tags, median_fallback)
        sources[source.split(":")[0]] += 1
        fill_polygon(heights, ring, height, min_x, min_z, cell_x, cell_z)

    filled = float((heights > 0).mean())
    total = sum(sources.values())
    print(f"  filled cells {filled:.1%}")
    for source, count in sources.most_common():
        print(f"  height from {source:<12} {count:5d}  ({count/total:.1%})")
    print(f"  heights {heights[heights > 0].min():.0f}..{heights.max():.0f} m "
          f"(median {np.median(heights[heights > 0]):.0f} m)")

    os.makedirs(os.path.dirname(args.out) or ".", exist_ok=True)
    bin_path = f"{args.out}.grid.bin"
    meta_path = f"{args.out}.grid.json"
    heights.astype("<f4").tofile(bin_path)
    meta = {
        "name": args.name,
        "rows": int(rows),
        "cols": int(cols),
        # cellSizeM is the mean for square-cell readers; the mesh builder
        # uses the per-axis pair, which differ whenever the window is not a
        # perfect square in metres.
        "cellSizeM": float((cell_x + cell_z) / 2.0),
        "cellSizeXM": float(cell_x),
        "cellSizeZM": float(cell_z),
        "source": "OpenStreetMap (ODbL)",
        "minElevM": 0.0,
        "maxElevM": float(heights.max()),
        "centreLat": lat0,
        "centreLon": lon0,
        "heightSources": dict(sources),
    }
    with open(meta_path, "w", encoding="utf-8") as fh:
        json.dump(meta, fh, indent=2)
    print(f"  wrote {bin_path}")
    print(f"  wrote {meta_path}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
