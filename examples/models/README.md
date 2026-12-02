# Example models

Five scan-ready GLBs plus a reference WAV for each. All are closed heightfields
(surface + skirt + floor), Y up, wound so the scanner's downward rays take the
top face.

**The binaries are not committed.** They are 52 MB in total and fully
reproducible from the scripts in `scripts/`; only this README is tracked. Build
them into `examples/models/` with the commands under *Regenerating* below, or
take the numbers in the tables as the reference output.

| Model | Extent | True height | Drawn height | Stretch | Source |
| --- | --- | --- | --- | --- | --- |
| `manhattan.glb` | 4.0 × 4.3 km | 154 m | 462 m | 3× | OSM, Midtown — 92.4% real `height` |
| `shanghai_lujiazui.glb` | 3.5 × 3.8 km | 110 m | 329 m | 3× | OSM, Lujiazui — 4.2% real `height`, 89.6% type defaults |
| `paris_defense.glb` | 2.4 × 2.4 km | 130 m | 390 m | 3× | OSM, La Défense — 2.1% real `height`, 81.2% type defaults |
| `alps.glb` | 155 × 222 km | 4600 m | 18.9 km | 4.1× | Copernicus GLO-90, N45–46 E006–07 |
| `sichuan.glb` | 575 × 553 km | 5209 m | 48.9 km | 9.4× | Copernicus GLO-90, N28–32 E103–108 |

"True height" is the relief the data actually contains; "drawn height" is what
the mesh is built at. Both are reported in the app, because a 154 m Midtown
drawn 462 m tall is a deliberate exaggeration, not a measurement.

Each `.wav` is one 1× traversal at 48 kHz, rendered from a 512 × 750 scan of the
matching model — useful for hearing a model before opening the app.

## Vertical exaggeration does not change the audio

Real terrain and real cities are 18–105 times wider than they are tall. Drawn at
true scale they read as a sheet of paper — the Sichuan basin is a 575 km plate
5.2 km deep (110:1), Manhattan is 4 km across and 154 m tall (28:1). Nothing in
the scanner can rescue that, but nothing in the scanner depends on it either:
`RayField.heightAt` normalises height into 0…1 across the bbox and only then
maps it to dB (`-80 + yNorm * 80`). A uniform scale on Y leaves every ratio
unchanged, so the record — and therefore the audio — is identical.

Measured, not assumed: the same basin rendered at 1× and 6× gave record
matrices differing by at most 1.2e-7, and audio differing by 9e-8 (float noise).

The factors are therefore display-only and are stored in the GLB scene's
`extras` (`verticalScale`, `heightM`, `footprintM`) so the app can say what was
done rather than hiding it.

Targets are picked per subject, not as one constant. Terrain aims for about
12:1, where relief reads as landscape instead of a plate. Cities stay at a flat
**3×**, because a city is mostly *walls*: past about 4× the p95-clipped skyline
becomes a uniform thicket and blocks stop reading as buildings. Both are
reproducible — `--exaggerate <aspect>` solves the factor from a stated aspect
ratio, `--vertical <n>` sets it directly.

## Why the city models are clipped at p95

The scanner maps the bbox top to 0 dBFS over an 80 dB range. In an unclipped
city model a single 443 m tower against 25 m brownstones puts nearly every cell
below −70 dB, which is inaudible: the model plays as silence. Clipping the
heights at their 95th percentile (and stretching the remainder) brings row
utilisation from ~30% to 100%.

Terrain keeps its true peak — a summit is the subject, not an outlier.

## Do not smooth the grid

`grid-to-glb.ts` deliberately applies no blur before meshification. A 3×3 box
filter was added once to soften terrain noise and then removed: it is a *coarse*
blur, and city blocks are only 1–3 cells wide, so it flattened the skyline into
rounded domes. Measured on the Lujiazui model, side-facing normals fell from
~22% to 5% (the vertical walls were gone) and the peak dropped from 144 m to
37 m.

The scanner's row→bin interpolation already smooths what it hears, and terrain
is box-averaged earlier, in `prep-dem.py`. Smoothing here only damages the
buildings.

## A degree is not a square

`prep-dem.py` used to write one `cellSizeM` for both axes. At 30 °N a degree of
longitude covers only 0.86 of the metres a degree of latitude does, so that
assumption squashed the terrain north–south by 15%. The script now emits
`cellSizeXM` / `cellSizeZM` and the mesh builder places X and Z with their own
figures (and derives surface normals per axis). `cellSizeM` survives as the mean
for readers that assume square cells.

## Grid size is bounded by what the scanner can hear

`--size` does not need to exceed the scan resolution. The default scan is 512
columns, so a 560-cell terrain is already denser than the record it produces:
extra cells only cost browser load time. Dropping the Alps from 800 to 560
cells cut the file from 36.8 MB to 18.0 MB and the triangle count from 1.28 M to
630 k, with the scan unchanged (512/512 rows usable, RMS 0.132 → 0.129). The
Sichuan basin went from 30.6 MB to 15.0 MB with identical RMS (0.042).

`scripts/resize-grid.py` does the reduction area-weighted, so a ridge stays a
ridge instead of alternating high/low rows.

## Regenerating

All scripts are checked in and take explicit paths; nothing is hard-coded.

```sh
# 1. Copernicus tiles -> height grid (projected to metres, box-averaged)
python scripts/prep-dem.py --tiles N45_00_E006_00 N45_00_E007_00 \
    N46_00_E006_00 N46_00_E007_00 --cache-dir ./dem-tiles \
    --size 560 --name alps --out out/alps

# 2. OSM Overpass export -> height grid (footprints rasterised, heights resolved)
python scripts/osm-to-grid.py --osm midtown.json --name manhattan \
    --cell 12 --out out/manhattan

# 3. height grid -> GLB
#    cities: --clip p95 --vertical 3      terrain: --exaggerate 12
node --experimental-strip-types scripts/grid-to-glb.ts \
    --grid out/manhattan.grid.json --out examples/models/manhattan.glb \
    --clip p95 --vertical 3
```

Optional: shrink an existing grid before meshing, so a terrain does not pay for
cells the scanner cannot resolve.

```sh
python scripts/resize-grid.py --grid out/alps.grid.json --long 560
```

`prep-dem.py` needs `rasterio`; it reads the floating-point-predictor COGs that
the pure-Python TIFF decoders cannot.

Tile URLs are printed by the scripts when a tile is missing. GLO-90 is 2–5 MB per
1° tile and needs no login, which is why these use it instead of GLO-30 (40 MB
per tile, and the 30 m detail is beyond what a 512-row scan can resolve anyway).

The Overpass API rate-limits aggressive callers: send a descriptive
`User-Agent`, keep queries sequential, and back off on 502. A multi-degree
window may come back truncated — check that the JSON parses before using it.

## Attribution

- Terrain: Copernicus DEM GLO-90. When redistributed or shown publicly:
  *produced using Copernicus WorldDEM-90 © DLR e.V. 2010-2014 and © Airbus
  Defence and Space GmbH 2014-2018 provided under COPERNICUS by the European
  Union and ESA; all rights reserved.*
- Buildings: © OpenStreetMap contributors, ODbL. Derived databases must stay
  ODbL.

## What these models do not claim

The city heights are a best-effort reconstruction, not a survey. Shanghai in
particular is mostly type defaults: its skyline is the right *shape* and the
wrong *detail*. Manhattan is the only one where most footprints carry a real
measured height.
