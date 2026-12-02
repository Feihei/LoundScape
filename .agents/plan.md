---
title: LoundScape Implementation Plan
created: 2026-11-26
spec: ./spec.md
---

# Implementation Plan

Commit strategy: docs first (README / AGENTS / spec / plan), then one commit per step. Validate each step before checking the box.

## Phase 0 — design docs

- [x] 0.1 README, AGENTS, spec, plan

## Phase A — pure-TS core (no DOM, no Three.js, runs in Node under Vitest)

- [x] A1 Scaffolding: Vite + TypeScript + Vitest, `src/core`, `tests/`, `.gitignore`
- [x] A2 `Params` (derived sampleRate/frames/bins) + `Record` + `.lsr` codec (magic/version/length validation)
- [x] A3 Radix-2 real inverse FFT + naive-DFT reference tests
- [x] A4 Mappings: log-row grid, dB→magnitude, precomputed row→bin table (playback-rate aware)
- [x] A5 Synthesis kernel: column lerp, `mulberry32` shared phase, Hann grain, OLA; velocity envelope (constant + keyframes)
- [x] A6 Offline renderer + 16-bit PCM WAV writer with peak normalize
- [x] A7 Test suite green: tone test, render length, determinism (byte-identical), reverse, edge silence
- [x] A8 Node demo: synthetic sweep + scratch envelope → `examples/demo_sweep.wav` / `demo_scratch.wav`, spectrum sanity-checked

## Phase B — scanner (Three.js + BVH in a worker)

- [x] B1 World-space geometry extraction: traverse scene, bake matrices, expand instances, handle indexed/non-indexed, merge into one `BufferGeometry`
- [x] B2 `MeshBVH` top-down ray grid → Record; worker protocol with progress + cancel
- [x] B3 Node tests on procedural geometry (flat box, stacked boxes, plateau + ridge + blob mirroring the 3d2sound demo)
- [x] B4 End-to-end: scan demo model → render WAV → spectral sanity check

## Phase C — web app

- [x] C1 Vite app shell: Three.js renderer, orbit controls, lighting, auto-fit camera
- [x] C2 Model loading: GLB/GLTF/OBJ/STL via drag-drop + picker; procedural presets
- [x] C3 Scan UI: params panel, progress, cancel; bbox + scan-grid visualization
- [x] C4 Record landscape view: 3D spectrogram mesh, colormap, playhead plane, current-column highlight
- [x] C5 Offline playback (`AudioBufferSourceNode`) + WAV export
- [x] C6 Loudness calibration (render-to-peak gain) and 2D spectrogram inset

## Phase D — realtime

- [x] D1 AudioWorklet processor: record transfer, just-in-time grain scheduler, ring accumulator
- [x] D2 Worklet ↔ main protocol: target velocity, position telemetry (~30 Hz), start/stop fades
- [x] D3 Scratch gestures: drag→velocity mapping, release decay, reverse/freeze, keyboard controls
- [x] D4 Latency measurement (impulse scratch) and tuning; 44.1 kHz vs 48 kHz verification
- [x] D5 Gesture capture → envelope → offline render → WAV

## Phase E — polish and ship

- [x] E1 Performance pass: scan batching, landscape mesh LOD, memory ceiling
- [ ] E2 Cross-browser pass (Chrome/Edge, Firefox, Safari), no-SAB path
- [ ] E3 Playwright smoke test (load preset → scan → play → export)
- [ ] E4 Static deploy (GitHub Pages / Netlify) and link from the 3d2sound README

## Phase F — comb mode (bowed scan, spec §6.1)

A free-pose "comb" plays the model directly: its body maps the log frequency
axis, downward rays sample the surface under it into a live column, and the
same synthesis kernel sustains that column like a bowed string. No full scan
required.

- [x] F1 Pure core: `grainFromColumn` refactor + `CombVoice` (column target,
      one-pole column smoothing, sustain, fades) + Vitest equivalence/tone/
      smoothing/sustain tests
- [x] F2 Persistent scan worker: `setup`/`scan`/`comb`/`cancel`/`release`
      protocol over one shared BVH, comb column sampling, `ScanClient`
      (latest-wins), `scanInWorker` kept as a thin wrapper; tests: axis-aligned
      full-span comb ≈ matching record column, rotated comb samples a rotated
      height field, off-model → zeros
- [x] F3 Audio glue: `comb.worklet.ts` processor + `CombSession` (30 Hz
      latest-wins column snapshots, start/stop), probe-based gain calibration
      when no record is loaded
- [x] F4 Viewer: comb gizmo (spine, magnitude-tinted teeth, frequency-styled
      endpoint handles — hollow ring = low tail, filled dot = high head) +
      grab-based gestures — body drag translates, endpoint drags stretch from
      the opposite endpoint, Shift/right-drag on the body swings it around its
      centre, Shift+wheel resizes; the camera stays live (empty-space drag
      orbits, plain wheel zooms), `T` snaps a top view; auto-drive: uniform
      translation across the model and uniform rotation around its centre
- [x] F5 UI: Comb button with mode exclusion (available from a bare model,
      no record required), hints, status line
- [x] F6 Validation: full suite green, browser pass (load preset → comb play →
      move/rotate/resize → sustain → record modes unaffected), docs updated

## Phase 2 — bidirectional (see spec §10)

- [ ] Audio → Record via STFT; landscape view of imported audio
- [ ] Record → GLB export of the landscape
- [ ] `.npz` interop with 3d2sound
- [ ] GPU depth-pass live re-scan
- [ ] Stereo; per-object records