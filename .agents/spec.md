---
title: LoundScape v1 Specification
status: draft
created: 2026-11-26
reference: sibling repo `3d2sound`, .agents/spec.md (behavioral baseline)
---

# LoundScape v1 Specification

## 1. Overview

LoundScape turns a 3D model into an instrument. The model is interpreted as a spectral sculpture:

| Axis (Three.js, Y-up) | Meaning | Mapping |
| --- | --- | --- |
| X | time | record position; 1× traversal takes `durationS` seconds |
| Y | energy | dB, dynamic range `dynRangeDb`; bbox top = 0 dBFS |
| Z | frequency | log scale `freqMin → freqMax`, sampled uniformly by record rows |

```
mesh ──Scanner──▶ Record [R × F] ──Synth(p(t), v(t))──▶ audio
       worker/BVH   log-freq × time     irfft + Hann + OLA
       bbox norm.   + frozen Params     seeded shared phase
```

Two layers, same split as 3d2sound:

- **Scanner** (`src/scan`): a deterministic, offline cut of the model into a Record. Runs in a Web Worker.
- **Player** (`src/core` + `src/audio`): drives a playhead over the Record. Two schedulers, one kernel:
  - **Offline renderer**: computes every sample for a given velocity envelope, then encodes WAV. Used for export, tests, and loudness calibration.
  - **Realtime worklet**: synthesizes grains just-in-time during playback, driven by user gestures.

The Record never changes after a scan. All interaction lives in the playhead.

### Terminology

- **Record column** — one time slice: `rows` magnitudes at one X position.
- **Grain** — the time-domain chunk produced from one column: `fftSize` samples, Hann-windowed.
- **Quantum** — a Web Audio render block, 128 samples.
- **Playhead position `p`** — normalized position in `[0, 1]` across the record.
- **Velocity `v`** — `dp` per 1× time, in 1× units. `v < 0` reverse, `|v| > 1` fast-forward.
- **Landscape** — the 3D visualization of the Record (X = time, Z = log-freq, Y = dB).
- **Comb** — a fixed-length, directional line segment in the horizontal (XZ) plane whose body maps the log frequency axis; sampled live by downward rays and sustained through the same kernel (§6.1, Phase F).

## 2. Success criteria for v1

1. Drop a GLB/OBJ/STL, scan it, and hear a clear correspondence between shape and sound (height ridges = loud bands).
2. Scratch the canvas and feel < 25 ms end-to-end latency on a mid-range laptop at 48 kHz.
3. Exported WAV matches an offline render of the same envelope.
4. `npm test` runs the full core + scanner suite in Node, with no browser or GPU.
5. Reload a saved `.lsr` and play it without rescanning.

## 3. Data model

### 3.1 Params

Frozen at scan time; everything needed to interpret a Record.

| Param | Default | Notes |
| --- | --- | --- |
| `sampleRate` | from `AudioContext` | 44100 / 48000 / …; playback clamps `freqMax` to the playback Nyquist |
| `durationS` | 8 | record length at 1× in seconds |
| `fftSize` | 2048 | power of two; 1025 bins |
| `hop` | 512 | `fftSize / 4` |
| `window` | Hann | `w[n] = 0.5·(1 − cos(2πn/(N−1)))`, matching `numpy.hanning` |
| `freqMin` | 20 | Hz, log axis start |
| `freqMax` | `null` → Nyquist | clamped to Nyquist at playback |
| `yRows` | 512 | scan density, log-uniform rows |
| `dynRangeDb` | 80 | bbox bottom → −80 dB; below → silence |
| `seed` | 1234 | phase PRNG seed |
| `peakNormalize` | true | offline preview/export only |
| `peakCeiling` | 0.9 | full-scale ceiling |

Derived: `frames = ceil(durationS · sampleRate / hop)` (≈ 750 at 48 kHz), `bins = fftSize/2 + 1`. A default record is `512 × 750` Float32 ≈ 1.5 MB.

### 3.2 Record

```ts
interface Record {
  rows: number;
  frames: number;
  matrix: Float32Array; // rows × frames, row-major, linear magnitude; 0 = silence
  params: Params;
}
```

Row `i` sits at

```
freq(i) = freqMin · (freqMax / freqMin)^(i / (rows − 1))
```

The matrix stores linear magnitude, not dB. dB lives only at the scan boundary.

### 3.3 `.lsr` format v1

```
offset 0   "LSR1"                      4 bytes ASCII magic
offset 4   u32 LE header length
offset 8   UTF-8 JSON header           { version, rows, frames, dtype: "f32", params }
offset …   Float32 matrix              rows * frames, row-major
```

Rationale: one-pass parse, no base64 bloat, trivially portable across JS contexts and workers. `.npz` import/export (3d2sound interop) is Phase 2 and may use a small zip reader.

## 4. Scanner semantics

Mirrors 3d2sound §3 with Three.js coordinates.

1. **Input set.** Every visible `Mesh` in the loaded scene. `InstancedMesh` is expanded per instance; skinned meshes are scanned in bind pose (no skeleton deformation); morph targets are ignored. Document as v1 limitations.
2. **Geometry.** Bake world matrices into a single merged indexed `BufferGeometry` (positions + indices only). Normals and materials are irrelevant.
3. **Domain.** Combined world-space bbox, normalized per axis. Error if X or Z extent is zero (nothing to scan) or Y extent ≈ 0 (flat model, no energy range).
4. **Grid.** `frames` columns along X, `yRows` rows along Z, endpoints inclusive (like `np.linspace`).
5. **Ray.** Origin `(x, yMax + ε, z)`, direction `(0, −1, 0)`. Take the closest hit across the whole merged geometry; no backface culling (double-sided). Implemented as `MeshBVH` + `raycastFirst`.
6. **Energy.**
   ```
   yNorm     = (hitY − yMin) / (yMax − yMin)
   magnitude = 10^((−dynRangeDb + yNorm · dynRangeDb) / 20)
   ```
   No hit → 0 (silence).
7. **Determinism.** Fixed traversal order, no randomness, no clock. Same geometry + grid → identical matrix.
8. **Worker protocol.** Main → worker: `{ positions, indices, params }` (transferred). Worker → main: progress every 16 columns (`{ done, total }`), then `{ ok, matrix }` (transferred). Cancel supported between columns.
9. **Budget.** Default grid = 384k rays; target ≤ 3 s for ≤ 100k triangles. Warn above ~1M triangles and offer a coarser grid.
10. **Axis note.** Z is sampled uniformly in space; the sample index is interpreted as a log-frequency row. So moving a ridge in Z shifts it in *log* frequency, not linear frequency. Same as 3d2sound.

Why CPU/BVH in v1: exact semantics, deterministic float32 output, testable in Node with no GPU. A GPU depth-pass scanner (24-bit height packed into RGBA) is a Phase 2 optimization for live re-scan; it does not replace the reference path.

## 5. Synthesis

### 5.1 Kernel (pure)

For every grain (one per hop of output time):

1. Compute playhead `p`; if outside `[0, 1]`, output silence for that grain.
2. `pos = p · (frames − 1)`; read the column with linear interpolation between adjacent columns.
3. Resample the `rows` magnitudes onto `bins` linear FFT bins using a table precomputed per `(params, playbackRate)`:
   - `f_k = k · sr / fftSize`
   - `0` if `f_k < freqMin` or `f_k > min(freqMax, sr/2)`
   - otherwise `u = (ln f_k − ln freqMin) / (ln fMax − ln freqMin) · (rows − 1)`, lerp rows `floor(u)` and `floor(u)+1`
4. Multiply by one **shared** seeded random phase vector: `X_k = bins_k · e^{iφ_k}`. `φ` is drawn once per record load using `mulberry32(seed)`; all grains reuse it. Independent per-grain phase would make overlap-add incoherent and smear tones into noise (verified in 3d2sound Phase A).
5. `grain = irfft(X, fftSize) · Hann(fftSize)`.
6. Add the grain into the output accumulator at its start position.

FFT: in-house iterative radix-2 real-inverse FFT (`fftSize` a power of two), validated against a naive DFT in Vitest. No DSP dependency.

The OLA sum peaks at ≈ 2 with 75 % overlap; loudness is handled by gain calibration (§5.4), not per-sample normalization.

### 5.2 Playhead and velocity

- Playhead fraction `p(t) ∈ [0, 1]`; velocity `v(t)` in 1× units.
- Advance per output sample: `dp = hop / (sampleRate · durationS) · v`, so a 1× traversal takes exactly `durationS` seconds at any sample rate.
- `v < 0` reverse; `|v| > 1` fast-forward; clamp `|v| ≤ 8`.
- `p` outside `[0, 1]` → silence (vinyl-style stop at the edge; the UI shows the head off the disc). Optional looping is an open decision (§12).
- Velocity envelopes are sampled in **output time**: per grain for realtime, per output frame for offline.
- Envelope representation: `{ timesSec?: Float32Array, values: Float32Array }`; absent `timesSec` means per-frame values. Offline interpolation is linear, matching `numpy.interp`.

### 5.3 Offline render

```
render(record, envelope) → Float32Array   // length (nOut − 1)·hop + fftSize
```

- Default `nOut = frames` (one 1× pass); gesture exports use the gesture duration.
- Optional peak normalize to `peakCeiling`, then encode mono PCM WAV — 16-bit by default, 24-bit optional. Float32 export is intentionally excluded: 16/24-bit covers delivery needs and keeps files small.
- Runs in a worker; the buffer is transferred to the main thread for encoding/playback.
- Determinism test: two renders of the same input → byte-identical WAV.

### 5.4 Realtime (AudioWorklet)

- **Record transfer.** Structured clone of the matrix into the worklet (no `SharedArrayBuffer` requirement). If `crossOriginIsolated` is true, SAB may be used as an optimization — never a dependency.
- **Scheduling.** Before writing each quantum, synthesize every grain whose start falls in that quantum and add it to a ring accumulator of `fftSize` samples. All contributions to a block are then final, so latency is one quantum plus smoothing and device output — **not** `fftSize − hop`. Validate with an impulse-scratch test in Phase D4.
- **Control.** Main → worklet: `{ targetVelocity: float, running: bool, seek?: p }`. Velocity follows the target with a one-pole smoother (τ ≈ 20 ms) to avoid zipper noise.
- **Edges.** A 10 ms raised-cosine master-gain fade on start/stop and when the playhead leaves `[0, 1]`.
- **Loudness.** On record load, run a fast 1× offline render to find the peak and set worklet gain = `peakCeiling / peak`, so realtime and exported WAV sound equally loud.
- **Telemetry.** Worklet → main at ~30 Hz: `{ p, v }` for the playhead marker and column highlight.
- **Buffer size / sample rate.** Use the context's actual values; no assumptions. `fftSize`/`hop` remain record params (playback reads the same grain size).

### 5.5 Sample-rate portability

Records store frequencies in Hz and duration in seconds, so a record cut at 48 kHz plays correctly on a 44.1 kHz context:

- `dp` per output sample uses the *playback* rate (traversal still lasts `durationS`).
- The row→bin table is rebuilt for the playback rate.
- `freqMax` is clamped to the playback Nyquist.

Records are portable; `.lsr` does not need re-cutting per device.

## 6. Interaction and UI

- **Load.** Drag-drop or file picker: `.glb`, `.gltf`, `.obj`, `.stl`. Built-in presets (plateau, ridge, torus, terrain) for a zero-asset demo.
- **Panel order.** Comb is the default instrument and owns the top slot: arm/disarm, auto-drive, full span, live readout. The record path (scan → record → play/live) is the secondary flow and sits in a collapsed `Scan & record` fold, so the panel opens on what a model can do without a scan.
- **Scan panel.** `yRows`, duration, frequency range, dynamic range; Scan/Cancel with progress.
- **Playback.** Play/stop (`Space`), rate slider, nudge (`←`/`→`), reverse (`R`), freeze (velocity 0 → sustained column).
- **Scratch.** In perform mode, horizontal drag sets the velocity directly; there is no platter-inertia model in v1. On release the target velocity drops to 0 and the 20 ms smoother (realtime) or linear envelope (offline) handles the ramp, so no click. An optional "keep running" toggle leaves the last velocity active.
- **Export.** WAV (16-bit default, 24-bit optional) of the constant-rate pass, or of a recorded gesture (hold-to-perform → `(t, v)` samples → envelope → offline render).
- **Visualization.**
  - The model, with bbox frame and scan grid.
  - The Record as a 3D landscape with a colormap, a playhead plane, and a highlighted current column.
  - Optional 2D spectrogram inset (Phase C polish).
- **Privacy.** All processing is local; nothing is uploaded.

### 6.1 Comb mode — bowed scan (Phase F)

A second way to play, closer to an instrument than to a record: a **comb** — a
fixed-length, directional line segment in the horizontal (XZ) plane. From the
top view it is just a segment; the model surface underneath is what it plays.

- **Frequency axis.** The comb body maps the log frequency axis end to end:
  tail = `freqMin`, head = `freqMax`, with `rows` sample points on the same row
  grid as a record column (row `r` sits at `t = r / (rows − 1)` along the
  comb). Length changes only the spatial footprint — a full comb always spans
  the whole spectrum, so a short comb samples a small patch of the model and a
  long one a wide swath. Pose is free: center (x, z), rotation angle, length;
  never locked to a coordinate axis.
- **Sampling.** One comb snapshot = one column: `rows` downward rays against
  the same merged geometry + `MeshBVH` the scanner uses (§4), height →
  magnitude through the same `heightToMagnitude` mapping over the model's
  global bbox. No hit → 0 (silence). Snapshots are taken at ~30 Hz,
  latest-wins; a single column is only `rows` rays, so live resampling is
  cheap and no pre-scan is needed — comb mode works on any loaded model, with
  or without a record.
- **Synthesis.** The same kernel (§5.1): column → row table → shared phase →
  irfft → Hann → OLA. There is no time axis and no velocity: moving the comb
  changes the spectrum, not playback speed. Column snapshots enter the voice
  as a *target*; each grain's column follows it with a one-pole smoother
  (τ ≈ 20 ms), so a moving comb is a zipper-free timbre glide. While the
  transport runs, grains keep synthesizing from the current column — a stopped
  comb **sustains**, like a bowed string. Start/stop uses the same 10 ms
  raised-cosine fade as scratch mode.
- **Worker protocol.** The scan worker becomes persistent: `setup` (positions
  + indices, transferred) → replies `bounds`; `scan` runs a full record cut
  over the stored geometry; `comb` (pose) → `combColumn` (`rows` magnitudes,
  transferred); `cancel` and `release` as before. One BVH serves scanning, the
  landscape and the comb.
- **Interaction.** The camera stays live in comb mode: dragging empty space
  orbits, plain wheel zooms. The comb is grab-based — a capture-phase
  screen-space hit test decides whether a pointerdown takes the comb or falls
  through to the camera. Dragging the body translates it (any direction on its
  horizontal plane). Each endpoint is a handle styled by frequency — a hollow
  ring on the low-frequency tail, a filled dot on the high-frequency head —
  and dragging one moves that endpoint while the opposite endpoint stays put
  (angle and length both follow; Shift/right-drag on the body still swings it
  around its centre). Shift+wheel changes the length; plain wheel stays zoom.
  `T` snaps the camera to a straight-down top view — the comb's native reading
  direction. Comb teeth are tinted by the current column's magnitude, so the
  gizmo reads as a live spectrum.
- **Auto-drive.** Two buttons drive the comb on its own: uniform translation
  perpendicular to its body across one model extent (~8 s, one pass, then it
  stops where it ended), and uniform rotation around the model's centre (~8 s
  per revolution, continuous). Any grab of the comb hands control back to the
  performer; stopping always sustains the last column (bowed-string rule).
- **Full span.** A third button restores the comb length `layout()` picked on
  load (the model's Z extent, the axis a record column walks). Shift+wheel can
  shrink the comb to 5% of the model and there was previously no way back; a
  full comb reads the whole frequency axis at once, which is the reference
  state a performance starts from. Centre and angle are untouched — it is a
  length control, not a reset.
- **Loudness.** With a calibrated record loaded, comb mode reuses its gain.
  Without one, a probe render of the loudest of five columns across the model
  fixes the gain, same philosophy as the record calibration (§5.4): one gain
  per load, shared by everything. Probing one column under-read by up to 25x
  (a quiet block 0.04 against a dense one 1.0), so dragging onto a dense block
  clipped ~27 dB; the voice also soft-limits its output at 0.98 as a backstop.
- **Out of scope for v1.** Comb gesture recording/export, stereo, and
  non-vertical (oblique) comb rays.

## 7. Determinism and reproducibility

Pinned: PRNG `mulberry32(seed)`; phase `2π · u`, `u ∈ [0, 1)`; fixed iteration order; Float32 storage for the matrix; Float64 accumulation in the OLA sum. Same geometry + params + envelope → identical samples across runs and reloads.

Cross-browser bit-identity is **not** promised for realtime (device scheduling differs), but offline render determinism is required and tested.

## 8. Performance budgets

| Path | Budget |
| --- | --- |
| Scan, 512×750 grid, ≤ 100k triangles | ≤ 3 s worker time, UI stays responsive |
| One realtime grain (irfft 2048 + resample) | ≤ 100 µs; < 2 % of one core at hop 512 / 48 kHz |
| Main thread | 60 fps with a 1M-triangle model + landscape mesh |
| Memory | record ≤ 2 MB; scene ≤ 150 MB for typical models |
| Audio continuity | zero underruns while scratching at ±4× |

## 9. Testing

Node / Vitest (no browser, no GPU):

- **FFT.** irfft vs naive DFT; round-trip; power-of-two lengths.
- **Mapping.** Row grid monotonic and log-uniform; dB→magnitude endpoints; a single active row lands on the expected bin (within ±1).
- **Synth.** Constant record → steady broadband level; one active row → tone at the expected frequency; render length; determinism (two renders identical); reverse envelope reproduces mirrored column order.
- **Scanner.** Flat box → uniform matrix; two stacked boxes → topmost wins; plateau/step → expected column magnitudes; holes → zeros; multi-object merge; degenerate bbox errors.
- **Codec.** `.lsr` round-trip; magic/version/length rejection.
- **Envelope.** Keyframe interpolation, out-of-range handling, length derivation.

Cross-project check (`tools/`): a small Python script using 3d2sound's core renders the same synthetic records; compare spectrally (not byte-wise — language float ordering differs).

Browser (manual in v1, Playwright in Phase E): scan → play → scratch → export on Chrome/Edge, Firefox, Safari; worklet without SAB; 44.1 kHz vs 48 kHz.

## 10. Bidirectional roadmap (Phase 2+)

The Record is the interchange format in both directions:

| Source | Transform | Target |
| --- | --- | --- |
| mesh | scan (raycast grid) | Record |
| Record | synth (irfft + OLA) | audio |
| audio | analyze (STFT, same window/hop) | Record |
| Record | landscape (heightfield mesh) | mesh / GLB export |

- **audio → Record.** STFT with the same `fftSize`/`hop`/window (OfflineAudioContext or worker); magnitudes → matrix; energy mapped back to Y via the inverse dB mapping. The existing landscape view then shows the sound as terrain you can inspect and sculpt.
- **Record → mesh.** The landscape view is already a mesh; add GLB export. Editing vertices (Phase 2) patches the matrix directly → immediate audible result.
- **Live re-scan.** GPU depth-pass scanning makes scanning-while-dragging feasible (target < 16 ms per frame at a reduced grid) → continuously morphing sound. Deliberately out of v1 to keep the deterministic CPU reference path.
- **Stereo.** Two records (L/R) or one record plus a mirrored scan.
- **Per-object layers.** One record per object, mixed with per-layer gains.
- **Interop.** Import/export 3d2sound `.npz`.

## 11. Out of scope for v1

- Audio input and STFT analysis.
- Mesh export and live geometry editing.
- GPU scanning, stereo, per-object records.
- MIDI; formats beyond WAV; cloud sharing.
- Mobile/touch optimization (it should work, but is not tuned).

## 12. Decisions resolved in review (2026-11-26)

| Question | Decision |
| --- | --- |
| Edge behavior | Playhead outside `[0, 1]` = silence, vinyl-style; no looping in v1 |
| Export precision | Mono PCM WAV: 16-bit by default, 24-bit optional; float32 is intentionally not offered |
| Preset assets | Supplied by the maintainer, CC0 |
| Scratch feel | Direct velocity mapping; no platter-inertia model in v1 |

No open questions remain for v1.