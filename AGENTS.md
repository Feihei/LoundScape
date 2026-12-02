# AGENTS.md

Living document for AI agents (and humans) working on this repo. Update it as the project evolves — stale docs are worse than no docs.

## What this project is

**LoundScape**: a browser-native spectral sculpture synthesizer, and the web rewrite of the sibling repo `3d2sound`. It keeps that project's core idea:

- **X = time** — playhead position across the record
- **Y = energy** — dB loudness; Three.js is Y-up, so height is energy (Blender's Z became Y here)
- **Z = frequency** — log-spaced frequency rows

A 3D model is scanned into a **Record**: a magnitude spectrogram matrix plus frozen parameters. A playhead with a velocity envelope reads the record; each read produces an inverse-FFT grain, and grains are Hann-windowed and overlap-added into audio. Scratching is just driving the playhead velocity with a gesture.

v1 scope: model loading, scanning, offline WAV render, **realtime scratch playback in an AudioWorklet**, and a 3D visualization of the record itself ("the landscape"). Phase 2 adds the reverse direction: audio → Record (STFT) and Record → mesh/GLB.

Spec: [`.agents/spec.md`](.agents/spec.md). Plan: [`.agents/plan.md`](.agents/plan.md).

## Architecture: scan / record / synth

```
mesh ──scan──▶ Record ──synth──▶ audio
      worker    pure TS        offline worker / AudioWorklet
      + BVH
```

- **Scan** (`src/scan`, Three.js allowed): merge world-space triangles from every mesh → `MeshBVH` → one downward ray per (time, frequency) cell → closest hit height → dB magnitude. Combined bbox, normalized per axis.
- **Record** (`src/core`): `Float32Array` matrix (rows = log-freq, cols = time frames) + frozen `Params`. Serialized as `.lsr`. No Three.js, no DOM, no Web Audio.
- **Synthesis kernel** (`src/core`): column lerp → row→bin resample (precomputed table) → seeded shared random phase → irfft → Hann → overlap-add. A pure function of (record, envelope).
- **Audio glue** (`src/audio`): offline render worker + WAV encoder; AudioWorklet that runs the *same* kernel just-in-time — twice: the record scratch voice and the comb voice (spec §6.1).
- **Comb mode** (bowed scan): a free-pose line segment whose body maps the log frequency axis; the persistent scan worker samples its column live from the same BVH, and the comb voice sustains it through the same kernel. No full scan required.
- **Viewer** (`src/viewer`): scene, model loaders, scan visualization, the 3D record landscape, playhead, scratch gestures.

## Settled design decisions (drafted 2026-11-26)

| Decision | Settled as |
| --- | --- |
| Platform | Static web app; Vite + TypeScript; no backend, no uploads |
| Up axis | Y = energy (Three.js convention); scan rays along −Y |
| Scan semantics | Same as 3d2sound: per-cell topmost first hit, combined bbox normalized, no hit = silence |
| Scan engine | `three-mesh-bvh` raycast grid in a Web Worker with progress + cancel; GPU depth-pass is a later optimization, not v1 |
| Frequency axis | Log, 20 Hz → Nyquist (clamped to playback Nyquist); rows uniformly index the log axis |
| Energy axis | dB, 80 dB dynamic range; bbox top = 0 dBFS |
| Synthesis | irfft(2048) → Hann → overlap-add (hop 512); one seeded random phase vector shared by all grains |
| Realtime | AudioWorklet; grains synthesized just-in-time at hop boundaries; no SharedArrayBuffer requirement |
| Sample rate | Always the live `AudioContext.sampleRate`, frozen into `Params`; records stay portable across rates (rows are Hz, time is seconds) |
| Determinism | Pure core is deterministic in JS (pinned PRNG, fixed op order, no wall clock); offline render is the reference |
| Record format | `.lsr`: JSON header + raw Float32 matrix; `.npz` interop is Phase 2 |
| Direction | mesh → sound first; audio → Record and Record → mesh in Phase 2 |
| Export | Mono PCM WAV, 16-bit default / 24-bit optional; no float32 |
| Edge behavior | Playhead outside [0, 1] = silence (vinyl-style); no looping in v1 |
| Scratch feel | Direct velocity mapping; no platter-inertia model in v1 |
| Comb mode | Bowed scan: comb body = log frequency axis (full span), free pose/rotation in XZ, straight-down rays, sustain on stop; no gesture export in v1 |
| Preset assets | Maintainer-supplied, CC0 |

## Hard conventions

- **Everything client-side.** No model or audio upload, no server API. Assume the page is served as static files.
- **`src/core` stays pure.** No `three`, no DOM, no Web Audio imports — it must run in Node under Vitest. Three.js lives in `src/scan` and `src/viewer`; Web Audio in `src/audio`.
- **One synthesis kernel.** The worklet must consume the same grain/read/resample code as the offline renderer. Never fork the DSP.
- **Determinism.** Same input → same output in the pure core. Pinned PRNG: `mulberry32`, default seed 1234. No `Date.now()` or `Math.random()` in `src/core`.
- **Sample rate comes from the AudioContext.** Never hard-code 44100 in DSP paths; read `context.sampleRate` and freeze it in `Params`.
- **Coordinate contract.** X = time, Y = energy, Z = frequency. Changing this requires a spec change (3d2sound used Z-up; do not "fix" it back without asking).
- **No heavyweight dependencies** without discussion. Runtime: `three`, `three-mesh-bvh`. Dev: `vite`, `vitest`, `typescript`. No UI framework unless discussed.
- **Self-contained worklet.** The built worklet module must have no external imports at runtime (bundle it; verify the artifact).
- **AudioContext lifecycle.** Create/resume only on a user gesture; never autoplay. Expose suspend/resume in the engine.
- **Main thread stays free.** Scanning and offline rendering run in workers; heavy DSP never blocks the viewer.
- Code comments in English; explain *why*, not *what*.
- Conventional Commits (`feat:`, `fix:`, `docs:`, ...); doc commits separate from implementation commits.
- Agents do not push. Feihei pushes personally.
- Update `.agents/plan.md` checkboxes as steps complete.

## Workflow

- Validate before claiming done: `npm test` (Vitest, Node) for the core and scanner; exercise the app in a real browser for viewer/audio changes.
- Audio/DSP changes need a spectral sanity check (tone test, or FFT of the rendered buffer), not just "it runs".
- Latency- or performance-sensitive changes need measurements (DevTools performance, glitch counters), not guesses.
- Models/records used for demos should be small and license-clean; put them under `examples/`.

## Repo layout

```
LoundScape/
├── index.html
├── package.json / vite.config.ts / tsconfig.json
├── src/
│   ├── core/         # pure TS: params, record, codec, fft, mapping, synth kernel, envelope, wav
│   ├── scan/         # Three.js consumer: geometry extraction + BVH ray grid (Web Worker)
│   ├── audio/        # AudioContext, AudioWorklet processor, offline render worker, WAV glue
│   ├── viewer/       # Three.js scene, model loading, presets, record landscape, overlays
│   ├── ui/           # app shell (state machine), panels, DOM helpers
│   └── main.ts
├── tests/            # Vitest (Node) for core and scan
└── examples/         # demo models + reference WAVs
```

## Status

Design drafted 2026-11-26. **Phases A, B, C and D done.** Toolchain: TypeScript 7 + Vite 8 + Vitest 4 (Node 25 runs `.ts` scripts natively; `@types/three` is dev-only).

- **Core** (`src/core`): Params/Record, `.lsr` codec, radix-2 real inverse FFT, playback-rate-aware log→linear row table, seeded shared-phase OLA kernel, offline renderer, 16/24-bit WAV writer.
- **Scanner** (`src/scan`): world-space geometry merge (transforms baked, instances expanded, invisible meshes skipped; skinned meshes use bind pose, morph targets ignored) plus a `MeshBVH` downward ray grid in a module worker with progress and cancel. Meshes flagged `userData.scanIgnore` are excluded from the domain — used for display plinths, which would otherwise stretch the bbox and spend dynamic range on geometry that is not part of the sculpture. Steep-wall anti-aliasing: `Params.aaSamples` (frozen, 1–4) casts n×n subsample rays per scan cell (n along the comb for comb columns) and averages linear magnitudes, so hard walls land between cells instead of as row-to-row steps; offsets clamp into the bbox so border cells keep full coverage, and 1 reduces bit-identically to the single-ray scan.
- **Audio** (`src/audio`): offline render worker, `AudioBufferSourceNode` transport with playhead telemetry, and one loudness calibration measured from a 1× probe render that is applied to every later render, so preview, playback and export share a single gain.
- **Viewer** (`src/viewer`): projection-aware auto-fit camera (fits the bbox corners and re-centres the projected bounds), procedural presets, GLB/GLTF/OBJ/STL loading, the record landscape as a solid heightfield with a baked-in slope shading pass, iso-energy contours, playhead cursor + base readout bar, and a 2D spectrogram inset.
- **UI** (`src/ui`): app shell with one explicit phase state machine (`empty → model → scanning → record`), scan panel with grid estimate/progress/cancel, transport, WAV export, drag-drop.
- **Realtime** (`src/audio/voice.ts`, `scratch.worklet.ts`, `realtime.ts`, `src/ui/scratch-gesture.ts`): an AudioWorklet voice that drives the same `synthesizeGrain` kernel just-in-time at hop boundaries into a two-grain ring accumulator, plus a one-pole velocity smoother (τ = 20 ms), 10 ms raised-cosine start/stop fades, ~30 Hz telemetry, and gesture capture → offline render → WAV through the shared calibration gain. The DSP is pure TS (`RealtimeVoice`) so Vitest drives it in Node; the worklet file only bridges the port. Perform mode disables orbit rotation and maps horizontal drag to velocity (one stage width = one traversal).
- **Comb mode** (`src/audio/comb-voice.ts`, `comb.worklet.ts`, `comb.ts`, `src/viewer/comb.ts`, persistent scan worker, spec §6.1): a free-pose line segment whose body maps the log frequency axis; the worker samples its column live from the same BVH the scanner built, and `CombVoice` (pure TS, same `grainFromColumn` kernel) sustains it like a bowed string — column snapshots glide with a one-pole smoother (τ = 20 ms). Available from a bare model (no record); loudness comes from the record's calibration when one exists, else a steady-state probe render of the first column. Grab-based gestures: the camera stays live (empty-space drag orbits, plain wheel zooms); body drag translates, dragging an endpoint stretches the comb from the opposite endpoint (hollow ring = low-freq tail, filled dot = high-freq head), Shift/right-drag on the body swings it around its centre, Shift+wheel resizes, `T` snaps a straight-down top view; auto-drive buttons move it on its own (uniform perpendicular translation across the model, or uniform rotation around its centre; any grab stops it); the gizmo's teeth tint and rise with the live column.
- **Performance** (E1): adaptive scan batching targeting an ~8 ms worker time slice (`nextBatchColumns`; each scan restarts from a conservative batch so cancel stays responsive); `extractWorldGeometry` is two-pass — count metadata, then fill merged arrays directly — with 16 M-vertex / 4 M-triangle caps; the scan panel rejects grids whose matrix would exceed 256 MB; the landscape display grid picks a device LOD tier (low 128×96, medium 192×128, high 256×192) from cores/memory; the unlit surface skips vertex normals; the playhead column profile reuses a buffer instead of allocating every telemetry frame.

106 Vitest tests green. `npm run demo` writes `examples/demo_sweep.wav` / `demo_scratch.wav` and checks the rendered spectrum. Browser-verified: preset and STL load, scan, cancel mid-scan, offline playback, 16-bit and 24-bit WAV export, realtime scratch (live drag, telemetry, gesture WAV with peak at the 0.9 ceiling), and comb mode (arm from a bare model, grab-move/rotate/resize with live column sampling and sustain, live camera orbit while armed, `T` top view, scan over the same shared worker afterwards, record playback unaffected). Next: Phase E remainder (cross-browser, Playwright smoke, deploy).
