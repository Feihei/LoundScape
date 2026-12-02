# LoundScape

**Sculpt sound as terrain — in the browser.**

LoundScape reads a 3D model as a spectral sculpture and lets you play it like an instrument:

- **X → time** — left to right is the playhead position
- **Y (up) → energy** — surface height is loudness (dB)
- **Z → frequency** — depth is a log-frequency band

A model is scanned once into a spectrogram matrix (the **Record**). A playhead then travels across that record, and every step becomes an inverse-FFT grain of sound. Drag the playhead back and forth and you are scratching a vinyl cut out of your model.

This is the browser-native rewrite of `3d2sound` (a Blender add-on that rendered an offline WAV). LoundScape drops Blender entirely: models load in the page, scanning runs in a Web Worker, and playback runs in an AudioWorklet with realtime scratching.

## How it works

```
mesh (glTF / OBJ / STL)
   │  scan: top-down ray grid, Web Worker + three-mesh-bvh
   ▼
Record  (Float32 matrix: log-freq rows × time frames, + frozen Params)
   │  synth: column read → log→linear bin resample → irfft → Hann → overlap-add
   ▼
audio   (offline WAV  ·  realtime AudioWorklet driven by a scratchable playhead)
```

The Record is the heart of the design: a plain `Float32Array` plus parameters — no Three.js, no audio objects. Everything else is a view or an engine on top of it:

| Stage | Module | Runs where |
| --- | --- | --- |
| Scan | `src/scan` | Web Worker (Three.js + BVH) |
| Record / mapping / FFT / synthesis kernel | `src/core` | anywhere (pure TypeScript) |
| Offline render → WAV | `src/audio` | Web Worker → main thread |
| Realtime synthesis | `src/audio` (worklet) | AudioWorklet |
| Viewer, loading, interaction | `src/viewer` | main thread |

Because `src/core` is pure, the DSP is testable in Node with Vitest, and the offline renderer and the realtime worklet share the same grain function.

## Try it

```sh
npm install
npm run dev
```

Drop a `.glb` / `.gltf` / `.obj` / `.stl` onto the page (or pick a built-in preset), press **Scan**, then press **Play** to hear it. Drag to orbit; the `01 model` / `02 record` tabs switch between the sculpture and its landscape.

The pure core also runs in Node: `npm test` (135 Vitest tests) and `npm run demo` (renders a spectral sweep and a scratch gesture to `examples/*.wav`, with a spectrum sanity check).

### Controls

| Input | Action |
| --- | --- |
| `01 model` / `02 record` | Switch between the sculpture and the record landscape |
| Drag / wheel | Orbit, pan and zoom the camera |
| `Space` | Play / stop the calibrated pass |
| `R` | Toggle reverse before starting a pass |
| Rate slider | Playback rate, 0.25×–4× |
| Scan panel | Rows, duration, frequency range, dynamic range |
| `Export WAV` | Render the current pass — 16-bit default, 24-bit optional |
| `Live` | Switch to perform mode (realtime AudioWorklet scratch) |
| Drag across the stage (in `Live`) | Scratch — one stage width = one traversal |
| `Keep running after release` | Leave the platter spinning instead of fading out |
| `Export gesture` | Render the scratch you just performed to WAV |

## Design goals

- **Zero install.** A static page. No Blender, no server, no uploads — models never leave the browser.
- **Deterministic core.** Same mesh + params + envelope → identical samples (seeded phase, fixed operation order). GPU-only shortcuts stay out of the deterministic path.
- **One synthesis kernel.** The 3D viewer, the WAV exporter, and the AudioWorklet all read the same Record through the same code.
- **Low latency where it matters.** Grains are scheduled just-in-time in the worklet, so scratching responds within a few milliseconds instead of a full window length.
- **Bidirectional by design.** The Record is symmetric: `scan` makes it from a mesh, `synth` turns it into audio, and later `analyze` / `landscape` stages will turn audio back into a mesh.

## Relationship to 3d2sound

| | `3d2sound` | LoundScape |
| --- | --- | --- |
| Host | Blender add-on | static web app |
| Language | Python + numpy | TypeScript |
| Scanning | `mathutils.bvhtree` | `three-mesh-bvh` in a worker |
| Playback | offline WAV render | offline WAV **+ realtime AudioWorklet** |
| Record I/O | `.npz` | `.lsr` (`.npz` interop planned) |
| Interaction | keyframed speed envelope | live scratch on the model |
| Direction | mesh → sound | mesh ⇄ sound (roadmap) |

Scan and synthesis semantics deliberately mirror the 3d2sound spec, so results are comparable across both projects — this is a port, not a reinterpretation. One deliberate difference: Three.js is **Y-up**, so energy is Y here and Z is frequency, whereas Blender used Z for energy.

## Deploying to GitHub Pages

`.github/workflows/deploy-pages.yml` builds and publishes the app on every push
to `main`. Enable it once, in the repository settings:

1. **Settings → Pages → Build and deployment → Source: GitHub Actions.**
   (Not "Deploy from a branch" — the workflow uploads an artifact.)
2. Push to `main`, or run the workflow from the **Actions** tab.

The site lands at `https://<user>.github.io/<repo>/`.

### The one setting that matters

`vite.config.ts` sets `base: '/LoundScape/'`. A repository Pages site is served
from a subpath, but Vite's default emits root-absolute URLs (`/assets/…`), which
404 there. The failure looks like a *blank page*, not an error: `index.html`
loads, its CSS and JS do not. Measured on the built output:

```
GET /assets/index-*.js              -> 404   (default base, on Pages)
GET /LoundScape/assets/index-*.js   -> 200   (with base set)
```

Three kinds of URL all had to end up under the prefix: the CSS/JS tags (handled
by `base`), the AudioWorklet URLs (`?worker&url` — Vite emits them as `rd =
\`/LoundScape/assets/scratch.worklet-*.js\``, resolved against the document), and
the module workers (`new URL(…, import.meta.url)`). All three were verified
against a real subpath server, not just by reading the config.

A repo with a different name needs the `base` changed to match, or the build
override used for local preview:

```sh
BASE_PATH=/ npm run build    # root-relative, for `npx http-server dist`
```

The workflow runs `npm test` and `npm run build` (which begins with
`tsc --noEmit`) before uploading, so a red build never reaches Pages. Node 24 is
pinned there because Vitest 4 requires it.

## Status

**Phase D complete 2026-11-27 — it scratches.** Perform mode drives the same grain kernel from an AudioWorklet, so the playhead can be dragged live instead of only replayed from a pre-rendered pass. Grains are scheduled just-in-time at hop boundaries into a two-grain ring accumulator, so latency is one quantum plus a 10 ms raised-cosine fade — not `fftSize − hop`. A one-pole smoother (τ = 20 ms) tracks the pointer so a jittery drag never reaches the grain scheduler, and the playhead leaving `[0, 1]` fades to silence rather than wrapping. The captured gesture renders through the offline path with the same calibration gain, so the exported WAV matches the scratch you just heard. 135 Vitest tests green. Next: Phase E (performance, cross-browser, Playwright smoke, deploy). Spec: [`.agents/spec.md`](.agents/spec.md) · plan: [`.agents/plan.md`](.agents/plan.md).

## Roadmap

- [x] Design documents (README / AGENTS / spec / plan)
- [x] Phase A: pure-TS core — Record I/O, FFT, log→linear mapping, OLA renderer, WAV
- [x] Phase B: scanner — world-space geometry extraction + BVH ray grid in a worker
- [x] Phase C: web app — viewer, model loading, scan UI, 3D spectral landscape, WAV export
- [x] Phase D: realtime — AudioWorklet grain synth, scratch interaction, recorded gestures
- [ ] Phase 2: bidirectional — audio → Record (STFT), Record → landscape mesh / GLB, live GPU re-scan, stereo

## License

TBD