import { Box3, Vector3 } from 'three';
import { deriveFrames, type Params, type Record } from '../core/index.ts';
import { AudioSession, type TransportState } from '../audio/session.ts';
import { RealtimeSession, type RealtimeState } from '../audio/realtime.ts';
import { CombSession } from '../audio/comb.ts';
import { scanInWorker, ScanClient } from '../scan/index.ts';
import { extractWorldGeometry } from '../scan/geometry.ts';
import {
  PRESETS,
  disposeObject,
  presetById,
  type Preset,
} from '../viewer/presets.ts';
import { Viewer } from '../viewer/scene.ts';
import { RecordView } from '../viewer/record-view.ts';
import { CombController } from '../viewer/comb.ts';
import { ScanOverlay } from '../viewer/scan-overlay.ts';
import { Spectrogram } from '../viewer/spectrogram.ts';
import { countGeometry, isSupportedModel, loadModelFile, type LoadedModel } from '../viewer/loading.ts';
import { buildScanParams, estimateGrid } from './scan-form.ts';
import { Platter } from './platter.ts';
import {
  downloadBytes,
  el,
  formatBytes,
  formatCount,
  formatDb,
  formatHz,
  setStatus,
  setText,
  timestampSlug,
} from './dom.ts';

type Phase = 'empty' | 'model' | 'scanning' | 'record';

/**
 * App shell: owns the viewer, the record view, the panel state and the audio
 * session. Kept as one class so the DOM wiring is readable top-to-bottom and
 * every async step funnels through `setStatus` + `setPhase`.
 */
export class App {
  private readonly viewer: Viewer;
  private readonly recordView = new RecordView();
  private readonly overlay = new ScanOverlay();
  private readonly spectrogram: Spectrogram;
  private readonly session = new AudioSession();
  private readonly realtime = new RealtimeSession();
  private readonly platter: Platter;
  private readonly comb: CombController;
  private readonly combSession = new CombSession();
  private readonly scanClient = new ScanClient();

  private model: LoadedModel | null = null;
  private record: Record | null = null;
  private phase: Phase = 'empty';
  private scanAbort: AbortController | null = null;

  private readonly ui = {
    status: el<HTMLElement>('#status'),
    hint: el<HTMLElement>('#hint'),
    preset: el<HTMLSelectElement>('#preset'),
    loadButton: el<HTMLButtonElement>('#load-model'),
    file: el<HTMLInputElement>('#file'),
    modelMeta: el<HTMLElement>('#model-meta'),
    rows: el<HTMLSelectElement>('#rows'),
    duration: el<HTMLInputElement>('#duration'),
    freqMin: el<HTMLInputElement>('#freq-min'),
    freqMax: el<HTMLInputElement>('#freq-max'),
    dynRange: el<HTMLInputElement>('#dyn-range'),
    aa: el<HTMLSelectElement>('#aa'),
    scan: el<HTMLButtonElement>('#scan'),
    cancel: el<HTMLButtonElement>('#cancel'),
    progress: el<HTMLElement>('#progress'),
    progressBar: el<HTMLElement>('#progress-bar'),
    scanMeta: el<HTMLElement>('#scan-meta'),
    statGrid: el<HTMLElement>('#stat-grid'),
    statRate: el<HTMLElement>('#stat-rate'),
    statGain: el<HTMLElement>('#stat-gain'),
    exportButton: el<HTMLButtonElement>('#export'),
    bitDepth: el<HTMLSelectElement>('#bit-depth'),
    play: el<HTMLButtonElement>('#play'),
    reverse: el<HTMLButtonElement>('#reverse'),
    rate: el<HTMLInputElement>('#rate'),
    rateValue: el<HTMLElement>('#rate-value'),
    transportMeta: el<HTMLElement>('#transport-meta'),
    realtimeMeta: el<HTMLElement>('#realtime-meta'),
    realtimeButton: el<HTMLButtonElement>('#realtime'),
    comb: el<HTMLButtonElement>('#comb'),
    combMeta: el<HTMLElement>('#comb-meta'),
    combAutoMove: el<HTMLButtonElement>('#comb-auto-move'),
    combAutoSpin: el<HTMLButtonElement>('#comb-auto-spin'),
    combResetLength: el<HTMLButtonElement>('#comb-reset-length'),
    exportGesture: el<HTMLButtonElement>('#export-gesture'),
    keepRunning: el<HTMLInputElement>('#keep-running'),
    showSpectrogram: el<HTMLInputElement>('#show-spectrogram'),
    spectrogramPanel: el<HTMLElement>('#spectrogram-panel'),
    spectrogramRange: el<HTMLElement>('#spectrogram-range'),
    dropzone: el<HTMLElement>('#dropzone'),
    modelTag: el<HTMLButtonElement>('#tag-model'),
    recordTag: el<HTMLButtonElement>('#tag-record'),
  };

  private reverse = false;
  private busy = false;
  /** Perform mode: pointer drags scratch instead of orbiting. */
  private perform = false;
  /** "Keep running": releasing the platter leaves the last velocity active. */
  private keepRunning = false;
  /** Comb mode: the free-pose bowed scan (spec §6.1). */
  private combArmed = false;
  /** rAF id of the auto-drive loop while the comb moves on its own. */
  private combAutoRaf: number | null = null;
  /** Last frame timestamp for the auto-drive loop. */
  private combAutoLastMs = 0;
  /** Synthesis params frozen when the comb armed. */
  private combParams: Params | null = null;
  /** Model bounds the comb was laid out over; also the top-view framing. */
  private combBounds: Box3 | null = null;
  /** Model whose geometry the scan worker currently holds for comb sampling. */
  private combGeometryModel: LoadedModel | null = null;
  private combInFlight = false;
  private combPoseDirty = false;
  private combLastSampleMs = 0;
  private combTimer: number | null = null;

  constructor() {
    const canvas = el<HTMLCanvasElement>('#view');
    this.viewer = new Viewer(canvas, el<HTMLElement>('#stage'));
    this.viewer.scene.add(this.recordView.group, this.overlay.group);
    this.spectrogram = new Spectrogram(el<HTMLCanvasElement>('#spectrogram'));

    this.session.setHooks({
      onPosition: (p) => this.onPlayhead(p),
      onState: (state) => this.onTransportState(state),
      onEnd: () => this.onPlaybackEnd(),
    });

    this.realtime.setHooks({
      onTelemetry: (telemetry) => this.onRealtimeTelemetry(telemetry.p, telemetry.v),
      onState: (state) => this.onRealtimeState(state),
      onError: (error) => setStatus(this.ui.status, `worklet: ${error.message}`, 'error'),
    });

    this.platter = new Platter({
      canvas,
      stage: el<HTMLElement>('#stage'),
      durationS: () => this.record?.params.durationS ?? 8,
      keepRunning: () => this.keepRunning,
      hooks: {
        onGrab: () => void this.armScratch(),
        onVelocity: (velocity) => this.realtime.setVelocity(velocity),
        onRelease: (keep) => this.releaseScratch(keep),
      },
    });

    this.comb = new CombController({
      canvas,
      camera: this.viewer.camera,
      controls: this.viewer.controls,
      hooks: {
        onPoseChange: () => this.onCombPose(),
      },
    });
    this.viewer.scene.add(this.comb.group);

    this.combSession.setHooks({
      onTelemetry: () => this.syncCombChrome(),
      onState: () => this.syncCombChrome(),
      onError: (error) => setStatus(this.ui.status, `comb: ${error.message}`, 'error'),
    });

    this.ui.combAutoMove.addEventListener('click', () => this.setCombAuto(this.comb.autoKind === 'translate' ? 'off' : 'translate'));
    this.ui.combAutoSpin.addEventListener('click', () => this.setCombAuto(this.comb.autoKind === 'rotate' ? 'off' : 'rotate'));
    this.ui.combResetLength.addEventListener('click', () => this.combResetLength());

    this.populatePresets();
    this.wirePanel();
    this.wireDropzone();
    this.wireKeys();

    this.setPhase('empty');
    void this.loadPreset(PRESETS[0].id);
  }

  // ── setup ────────────────────────────────────────────────

  private populatePresets(): void {
    // A loaded file has no preset id, and a <select> with no matching option
    // renders blank — which reads as "nothing is loaded" right when a model is.
    const custom = document.createElement('option');
    custom.value = '';
    custom.textContent = 'Loaded model';
    custom.disabled = true;
    this.ui.preset.append(custom);

    for (const preset of PRESETS) {
      const option = document.createElement('option');
      option.value = preset.id;
      option.textContent = preset.label;
      this.ui.preset.append(option);
    }
  }

  private wirePanel(): void {
    this.ui.preset.addEventListener('change', () => {
      if (this.busy) {
        return;
      }
      void this.loadPreset(this.ui.preset.value);
    });

    this.ui.loadButton.addEventListener('click', () => this.ui.file.click());
    this.ui.file.addEventListener('change', () => {
      const files = Array.from(this.ui.file.files ?? []);
      this.ui.file.value = '';
      if (files.length > 0) {
        void this.loadFiles(files);
      }
    });

    this.ui.scan.addEventListener('click', () => void this.startScan());
    this.ui.cancel.addEventListener('click', () => this.scanAbort?.abort());
    // Scan settings only reach the engine when Scan is pressed, but the
    // estimate should reflect what would be spent right now.
    for (const field of [this.ui.rows, this.ui.duration, this.ui.freqMin, this.ui.freqMax, this.ui.dynRange, this.ui.aa]) {
      field.addEventListener('change', () => this.updateScanEstimate());
    }

    this.ui.play.addEventListener('click', () => void this.togglePlay());
    this.ui.reverse.addEventListener('click', () => {
      this.reverse = !this.reverse;
      this.ui.reverse.setAttribute('aria-pressed', String(this.reverse));
      this.updateRateLabel();
      if (this.session.isPlaying) {
        this.session.stop();
        void this.togglePlay();
      } else if (this.phase === 'record') {
        void this.togglePlay();
      }
    });
    this.ui.rate.addEventListener('input', () => this.updateRateLabel());
    this.ui.rate.addEventListener('change', () => {
      if (this.session.isPlaying) {
        this.session.stop();
        void this.togglePlay();
      }
    });

    this.ui.realtimeButton.addEventListener('click', () => void this.setRealtimeMode(!this.perform));
    this.ui.comb.addEventListener('click', () => void this.setCombMode(!this.combArmed));
    this.ui.exportGesture.addEventListener('click', () => void this.exportGestureWav());
    this.ui.keepRunning.addEventListener('change', () => {
      this.keepRunning = this.ui.keepRunning.checked;
      if (!this.keepRunning) {
        this.realtime.setVelocity(0);
      }
    });

    this.ui.exportButton.addEventListener('click', () => void this.exportWav());
    this.ui.showSpectrogram.addEventListener('change', () => this.syncSpectrogramVisibility());

    this.ui.modelTag.addEventListener('click', () => this.setViewMode('model'));
    this.ui.recordTag.addEventListener('click', () => this.setViewMode('record'));
  }

  private wireDropzone(): void {
    let depth = 0;
    const show = (visible: boolean) => {
      this.ui.dropzone.hidden = !visible;
    };
    window.addEventListener('dragenter', (event) => {
      if (!event.dataTransfer?.types.includes('Files')) {
        return;
      }
      event.preventDefault();
      depth++;
      show(true);
    });
    window.addEventListener('dragover', (event) => {
      if (event.dataTransfer?.types.includes('Files')) {
        event.preventDefault();
      }
    });
    window.addEventListener('dragleave', () => {
      depth = Math.max(0, depth - 1);
      show(depth > 0);
    });
    window.addEventListener('drop', (event) => {
      if (!event.dataTransfer?.files.length) {
        return;
      }
      event.preventDefault();
      depth = 0;
      show(false);
      void this.loadFiles(Array.from(event.dataTransfer.files));
    });
  }

  private wireKeys(): void {
    window.addEventListener('keydown', (event) => {
      const target = event.target as HTMLElement | null;
      if (target && ['INPUT', 'SELECT', 'TEXTAREA'].includes(target.tagName)) {
        return;
      }
      if (event.code === 'Space') {
        event.preventDefault();
        void this.togglePlay();
      } else if (event.code === 'Escape' && this.phase === 'scanning') {
        this.scanAbort?.abort();
      } else if (event.code === 'Escape' && this.combArmed) {
        void this.setCombMode(false);
      } else if (event.code === 'KeyT' && this.combArmed) {
        this.combTopView();
      } else if (event.code === 'KeyR') {
        this.reverse = !this.reverse;
        this.ui.reverse.setAttribute('aria-pressed', String(this.reverse));
        this.updateRateLabel();
      }
    });
  }

  // ── model load ───────────────────────────────────────────

  private async loadPreset(id: string): Promise<void> {
    const preset: Preset = presetById(id);
    const object = preset.build();
    const { triangles, meshes } = countGeometry(object);
    this.adoptModel({ object, name: preset.label, triangles, meshes });
    setStatus(this.ui.status, `${preset.label} · ${preset.hint}`, 'idle');
    this.setPhase('model');
    await this.prepareRecordStage();
  }

  private async loadFiles(files: File[]): Promise<void> {
    const supported = files.filter((file) => isSupportedModel(file.name));
    if (supported.length === 0) {
      setStatus(this.ui.status, 'unsupported file — use .glb, .gltf, .obj or .stl', 'error');
      return;
    }
    setStatus(this.ui.status, `loading ${supported[0].name}…`, 'busy');
    try {
      const loaded = await loadModelFile(supported);
      this.adoptModel(loaded);
      this.ui.preset.value = '';
      setStatus(this.ui.status, describeModel(loaded), 'idle');
      this.setPhase('model');
      await this.prepareRecordStage();
    } catch (error) {
      setStatus(this.ui.status, `load failed: ${messageOf(error)}`, 'error');
    }
  }

  private adoptModel(model: LoadedModel): void {
    // A new model invalidates the worker's field and any armed comb.
    if (this.combArmed) {
      void this.setCombMode(false);
    }
    this.combGeometryModel = null;
    this.combBounds = null;
    this.scanClient.release();
    if (this.model) {
      this.viewer.modelGroup.remove(this.model.object);
      disposeObject(this.model.object);
    }
    this.model = model;
    this.viewer.modelGroup.add(model.object);
    this.viewer.fit(model.object, { animate: true });

    setText(this.ui.modelMeta, describeModel(model, false));
    this.ui.scan.disabled = false;
    this.setViewMode('model');
    this.recordView.group.visible = false;
    this.overlay.clear();
    this.previewScanGrid();
    this.updateScanEstimate();
  }

  /**
   * Shows the bbox + ray grid over the model before a scan, so the sampling
   * domain is visible rather than something the user has to imagine.
   */
  private previewScanGrid(): void {
    if (!this.model) {
      return;
    }
    const { params } = this.readForm();
    if (!params) {
      return;
    }
    const box = new Box3().setFromObject(this.model.object);
    if (box.isEmpty()) {
      return;
    }
    this.overlay.layout(box, params, deriveFrames(params));
    this.overlay.setActive(false);
  }

  private async prepareRecordStage(): Promise<void> {
    // The audio rate is only known once a context exists; probing here keeps
    // the displayed grid honest without creating audio before a gesture.
    this.updateScanEstimate();
  }

  // ── scan ─────────────────────────────────────────────────

  private readForm(): { params?: Params; error?: string } {
    return buildScanParams(
      {
        yRows: Number(this.ui.rows.value),
        durationS: Number(this.ui.duration.value),
        freqMin: Number(this.ui.freqMin.value),
        freqMax: this.ui.freqMax.value.trim() === '' ? null : Number(this.ui.freqMax.value),
        dynRangeDb: Number(this.ui.dynRange.value),
        aaSamples: Number(this.ui.aa.value),
      },
      this.session.sampleRate,
    );
  }

  private updateScanEstimate(): void {
    const { params, error } = this.readForm();
    if (error || !params) {
      setText(this.ui.scanMeta, error ?? '—');
      this.ui.scan.disabled = true;
      return;
    }
    const frames = deriveFrames(params);
    const { rays, matrixBytes } = estimateGrid(params.yRows, frames, params.aaSamples);
    setText(
      this.ui.scanMeta,
      `${params.yRows} × ${frames} grid · ${formatCount(rays)} rays · ${formatBytes(matrixBytes)}`,
    );
    if (this.phase !== 'scanning') {
      this.ui.scan.disabled = this.model === null;
    }
  }

  private async startScan(): Promise<void> {
    if (!this.model || this.busy) {
      return;
    }
    const { params, error } = this.readForm();
    if (error || !params) {
      setStatus(this.ui.status, error ?? 'invalid scan settings', 'error');
      this.setPhase(this.record ? 'record' : 'model');
      return;
    }

    this.session.stop();
    this.busy = true;
    this.setPhase('scanning');
    this.setProgress(0);
    if (this.combArmed) {
      void this.setCombMode(false);
    }
    setStatus(this.ui.status, 'extracting geometry…', 'busy');

    await nextFrame();
    let positions: Float32Array;
    let indices: Uint32Array;
    try {
      const geometry = extractWorldGeometry(this.model.object);
      positions = geometry.positions;
      indices = geometry.indices;
    } catch (extractError) {
      this.busy = false;
      this.setPhase('model');
      setStatus(this.ui.status, `cannot scan: ${messageOf(extractError)}`, 'error');
      this.setProgressState('error');
      return;
    }

    const box = boundsOfPositions(positions);
    this.overlay.layout(box, params, deriveFrames(params));
    this.overlay.setActive(true);

    this.scanAbort = new AbortController();
    this.ui.cancel.disabled = false;

    try {
      const record = await scanInWorker(positions, indices, params, {
        signal: this.scanAbort.signal,
        onProgress: (done, total) => {
          const p = total > 0 ? done / total : 0;
          this.setProgress(p);
          this.overlay.setProgress(p);
          setText(this.ui.scanMeta, `scanning ${done} / ${total} columns`);
        },
      });

      if (!record) {
        setStatus(this.ui.status, 'scan cancelled', 'warn');
        this.setProgressState('error');
        this.setPhase(this.record ? 'record' : 'model');
        return;
      }

      this.record = record;
      this.overlay.clear();
      this.recordView.setRecord(record);
      this.spectrogram.setRecord(record);
      this.setProgress(1);
      this.setProgressState('done');
      this.setViewMode('record');
      this.setPhase('record');

      const bytes = record.rows * record.frames * 4;
      setText(
        this.ui.scanMeta,
        `${record.rows} × ${record.frames} · ${formatBytes(bytes)} · cut at ${Math.round(params.sampleRate)} Hz`,
      );
      setStatus(this.ui.status, 'measuring loudness…', 'busy');

      const state = await this.session.load(record, this.session.sampleRate);
      this.realtime.load(record, state.gain);
      this.onTransportState(state);
      setStatus(
        this.ui.status,
        `record ready — ${record.rows} rows × ${record.frames} columns, peak ${formatDb(state.peak)}`,
        'idle',
      );
    } catch (scanError) {
      const message = messageOf(scanError);
      setStatus(this.ui.status, `scan failed: ${message}`, 'error');
      this.setProgressState('error');
      this.setPhase(this.record ? 'record' : 'model');
    } finally {
      this.busy = false;
      this.ui.cancel.disabled = true;
      this.scanAbort = null;
      this.updateScanEstimate();
    }
  }

  // ── transport ────────────────────────────────────────────

  private get rate(): number {
    const magnitude = Number(this.ui.rate.value);
    return this.reverse ? -magnitude : magnitude;
  }

  private updateRateLabel(): void {
    const rate = this.rate;
    const sign = rate < 0 ? '−' : '';
    setText(this.ui.rateValue, `${sign}${Math.abs(rate).toFixed(2)}×`);
    const seconds = this.record ? this.record.params.durationS / Math.max(0.01, Math.abs(rate)) : 0;
    setText(
      this.ui.transportMeta,
      this.record
        ? `one pass takes ${seconds.toFixed(2)} s — space to play`
        : 'one pass at the chosen rate — space to play',
    );
  }

  private async togglePlay(): Promise<void> {
    if (this.phase !== 'record' || !this.record) {
      return;
    }
    if (this.session.isPlaying) {
      this.session.stop();
      this.onPlaybackEnd();
      return;
    }
    const start = this.clampStart(this.session.currentPosition);
    setStatus(this.ui.status, 'starting audio…', 'busy');
    try {
      await this.session.play(this.rate, start);
      setStatus(
        this.ui.status,
        `playing ${this.rate >= 0 ? 'forward' : 'reverse'} at ${Math.abs(this.rate).toFixed(2)}×`,
        'idle',
      );
    } catch (error) {
      setStatus(this.ui.status, `audio failed: ${messageOf(error)}`, 'error');
    }
  }

  /** Restarting from the very end would be silent; wrap to the other edge. */
  private clampStart(p: number): number {
    if (this.rate > 0) {
      return p >= 0.995 ? 0 : Math.max(0, p);
    }
    return p <= 0.005 ? 1 : Math.min(1, p);
  }

  private onPlayhead(p: number): void {
    this.recordView.setPosition(p);
    this.spectrogram.setPosition(p);
    if (this.viewer.currentMode === 'record') {
      this.ui.recordTag.setAttribute('aria-pressed', 'true');
    }
  }

  private onTransportState(state: TransportState): void {
    this.ui.play.disabled = !state.calibrated;
    this.ui.reverse.disabled = !state.calibrated;
    this.ui.exportButton.disabled = !state.calibrated;
    this.ui.play.textContent = state.playing ? 'Stop' : 'Play';
    this.ui.play.setAttribute('aria-pressed', String(state.playing));

    if (this.record) {
      setText(this.ui.statGrid, `${this.record.rows} × ${this.record.frames}`);
      setText(this.ui.statRate, `${formatHz(this.record.params.sampleRate / 2)} nyquist`);
      setText(
        this.ui.statGain,
        state.calibrated ? `peak ${formatDb(state.peak)} · gain ${formatDb(state.gain)}` : '—',
      );
      const fMin = this.record.params.freqMin;
      const fMax = this.record.params.freqMax ?? this.record.params.sampleRate / 2;
      setText(this.ui.spectrogramRange, `${formatHz(fMin)} → ${formatHz(fMax)}`);
    }
    this.updateRateLabel();
    this.syncSpectrogramVisibility();
  }

  private onPlaybackEnd(): void {
    this.ui.play.textContent = 'Play';
    this.ui.play.setAttribute('aria-pressed', 'false');
    this.updateRateLabel();
  }

  // ── realtime scratch ────────────────────────────────────

  /**
   * Perform mode. Two transports cannot both own the playhead, so entering it
   * stops the offline pass; the reverse toggle feeds the scratch direction.
   */
  private async setRealtimeMode(on: boolean): Promise<void> {
    if (on === this.perform) {
      return;
    }
    if (!on) {
      this.platter.setArmed(false);
      this.perform = false;
      this.viewer.controls.enableRotate = true;
      this.realtime.stop();
      this.syncRealtimeChrome();
      this.ui.hint.innerHTML = 'drag to orbit · <kbd>space</kbd> play · <kbd>R</kbd> reverse';
      setStatus(this.ui.status, 'realtime — idle', 'idle');
      return;
    }
    if (!this.record || !this.session.isLoaded) {
      setStatus(this.ui.status, 'scan a record before going realtime', 'warn');
      return;
    }
    this.session.stop();
    this.onPlaybackEnd();
    setStatus(this.ui.status, 'loading worklet…', 'busy');
    try {
      this.realtime.load(this.record, this.session.calibrationState.gain);
      await this.realtime.prepare();
    } catch (error) {
      setStatus(this.ui.status, `worklet failed: ${messageOf(error)}`, 'error');
      return;
    }
    this.perform = true;
    // Orbit rotation and scratch both want a left drag; scratch wins while armed.
    this.viewer.controls.enableRotate = false;
    this.platter.setArmed(true);
    this.syncRealtimeChrome();
    // Rotate is off while armed, so the hint must not promise orbiting.
    this.ui.hint.innerHTML = 'drag across the stage to scratch · release to stop';
    setStatus(this.ui.status, 'realtime armed — drag the stage to scratch', 'idle');
  }

  /** First pointer-down in perform mode: start the transport and capture. */
  private async armScratch(): Promise<void> {
    if (!this.perform) {
      return;
    }
    try {
      if (!this.realtime.isRunning) {
        const start = this.clampStart(this.realtime.currentPosition);
        await this.realtime.start(start, 0);
        this.realtime.beginCapture();
      }
    } catch (error) {
      setStatus(this.ui.status, `scratch failed: ${messageOf(error)}`, 'error');
    }
  }

  private releaseScratch(keep: boolean): void {
    if (!this.perform) {
      return;
    }
    this.realtime.endCapture();
    if (!keep) {
      this.realtime.stop();
    }
    this.syncRealtimeChrome();
  }

  private onRealtimeTelemetry(p: number, v: number): void {
    this.recordView.setPosition(p);
    this.spectrogram.setPosition(p);
    setText(
      this.ui.realtimeMeta,
      `realtime — p ${p.toFixed(3)} · v ${v >= 0 ? '+' : '−'}${Math.abs(v).toFixed(2)}× · ${(this.realtime.latencySec * 1000).toFixed(1)} ms output`,
    );
  }

  private onRealtimeState(state: RealtimeState): void {
    this.ui.realtimeButton.setAttribute('aria-pressed', String(this.perform));
    this.ui.exportGesture.disabled = !this.realtime.hasGesture;
    if (!this.perform) {
      return;
    }
    setText(
      this.ui.realtimeMeta,
      `realtime — ${state.running ? 'running' : 'armed'} · v ${state.velocity >= 0 ? '+' : '−'}${Math.abs(state.velocity).toFixed(2)}× · ${(state.latencySec * 1000).toFixed(1)} ms output`,
    );
  }

  private syncRealtimeChrome(): void {
    this.ui.realtimeButton.setAttribute('aria-pressed', String(this.perform));
    this.ui.exportGesture.disabled = !this.realtime.hasGesture;
    this.ui.play.disabled = this.perform || !this.session.calibrationState.peak;
    this.ui.reverse.disabled = !this.record;
    this.updateRateLabel();
  }

  /**
   * D5: the captured gesture is rendered through the offline kernel with the
   * same calibration gain, so the WAV is what the scratch just sounded like.
   */
  private async exportGestureWav(): Promise<void> {
    if (!this.record) {
      return;
    }
    if (!this.realtime.hasGesture) {
      setStatus(this.ui.status, 'nothing captured — switch to Live and drag the stage', 'warn');
      return;
    }
    this.ui.exportGesture.disabled = true;
    setStatus(this.ui.status, 'rendering captured gesture…', 'busy');
    try {
      const bitDepth = Number(this.ui.bitDepth.value) === 24 ? 24 : 16;
      const bytes = await this.realtime.renderCaptured(bitDepth);
      if (!bytes) {
        setStatus(this.ui.status, 'nothing captured — drag the stage first', 'warn');
        return;
      }
      const filename = `loundscape-scratch-${timestampSlug()}.wav`;
      downloadBytes(bytes, filename, 'audio/wav');
      setStatus(
        this.ui.status,
        `exported ${filename} — ${formatBytes(bytes.length)} · ${bitDepth}-bit mono`,
        'idle',
      );
    } catch (error) {
      setStatus(this.ui.status, `capture export failed: ${messageOf(error)}`, 'error');
    } finally {
      this.ui.exportGesture.disabled = !this.realtime.hasGesture;
    }
  }

  // ── comb mode (spec §6.1) ────────────────────────────────

  /**
   * The comb plays the raw model through the persistent scan worker: one BVH
   * serves scanning and combing, the worklet sustains the latest column.
   * Available from a bare model — no record required.
   */
  private async setCombMode(on: boolean): Promise<void> {
    if (on === this.combArmed) {
      return;
    }
    if (!on) {
      this.combArmed = false;
      this.setCombAuto('off');
      this.combSession.stop();
      this.comb.setArmed(false);
      this.combParams = null;
      // The landscape lives on the scene root (not viewer.recordGroup), so
      // restoring it needs the app's own visibility rule.
      this.recordView.group.visible = this.recordView.isLoaded && this.phase !== 'model';
      this.syncCombChrome();
      this.ui.hint.innerHTML = 'drag to orbit · <kbd>space</kbd> play · <kbd>R</kbd> reverse';
      setStatus(this.ui.status, 'comb — idle', 'idle');
      return;
    }
    if (!this.model) {
      return;
    }
    // One transport at a time: the comb takes the canvas and the worklet.
    if (this.perform) {
      await this.setRealtimeMode(false);
    }
    this.session.stop();
    this.onPlaybackEnd();
    setStatus(this.ui.status, 'arming comb…', 'busy');
    try {
      const { params, error } = this.readForm();
      if (error || !params) {
        throw new Error(error ?? 'invalid scan settings');
      }
      await this.ensureCombGeometry();
      // The gain must cover the loudest place the comb can be dragged to, not
      // just where it arms. Probing only the arming column under-reads by up to
      // 25x (a quiet block 0.04 vs a dense one 1.0) and the excess clipped.
      const first = await this.scanClient.sampleComb(this.comb.currentPose, params);
      const loudest = await this.probeLoudestColumn(params, first.column);
      const recordGain = this.session.calibrationState.peak > 0 ? this.session.calibrationState.gain : null;
      const gain = CombSession.gainFor(params, loudest, recordGain, this.session.sampleRate);
      this.combParams = params;
      await this.combSession.prepare(params, gain);
      this.comb.setArmed(true);
      this.setViewMode('model');
      // Comb plays the raw model: the record landscape (scene-root group,
      // unlike viewer.recordGroup) must leave the stage while armed.
      this.recordView.group.visible = false;
      this.combArmed = true;
      await this.combSession.start();
      this.combSession.setColumn(first.column);
      this.comb.setColumn(first.column, params.dynRangeDb);
      setText(
        this.ui.combMeta,
        `comb — length ${this.comb.currentPose.length.toFixed(2)} (${this.comb.lengthFactor.toFixed(2)}× footprint) · peak ${columnPeak(first.column).toFixed(3)}`,
      );
      this.syncCombChrome();
      this.ui.hint.innerHTML =
        'drag empty space to orbit · drag the comb body to move · drag an endpoint to stretch it (filled dot = high) · <kbd>shift</kbd>-drag the body to swing · <kbd>shift</kbd>+wheel resizes · <kbd>T</kbd> top view · Auto buttons drive it for you';
      setStatus(this.ui.status, 'comb armed — drag the comb across the model', 'idle');
    } catch (error) {
      this.combArmed = false;
      this.combSession.stop();
      this.comb.setArmed(false);
      this.combParams = null;
      this.syncCombChrome();
      setStatus(this.ui.status, `comb failed: ${messageOf(error)}`, 'error');
    }
  }

  /**
   * Auto-drive the comb (spec §6.1): uniform translation across the model or
   * uniform rotation around its centre, advancing in a rAF loop until it is
   * toggled off, ends its traversal, or the performer grabs the comb.
   */
  private setCombAuto(kind: 'off' | 'translate' | 'rotate'): void {
    this.comb.setAuto(kind);
    if (kind === 'off') {
      if (this.combAutoRaf !== null) {
        cancelAnimationFrame(this.combAutoRaf);
        this.combAutoRaf = null;
      }
      if (this.combArmed) {
        setStatus(this.ui.status, 'comb — auto off (sustains)', 'idle');
      }
    } else {
      this.combAutoLastMs = performance.now();
      if (this.combAutoRaf === null) {
        const frame = (now: number) => {
          const dt = Math.min((now - this.combAutoLastMs) / 1000, 0.1);
          this.combAutoLastMs = now;
          this.comb.update(dt);
          if (this.comb.autoKind === 'off') {
            // Translation finished its pass — the bow sustains where it stopped.
            this.combAutoRaf = null;
            this.syncCombChrome();
            setStatus(this.ui.status, 'comb — auto pass done (sustains)', 'idle');
            return;
          }
          this.combAutoRaf = requestAnimationFrame(frame);
        };
        this.combAutoRaf = requestAnimationFrame(frame);
      }
      setStatus(this.ui.status, kind === 'translate' ? 'comb — auto translate' : 'comb — auto rotate', 'busy');
    }
    this.syncCombChrome();
  }

  /** Straight-down framing: the comb's native reading direction. */
  private combTopView(): void {
    if (!this.combBounds) {
      return;
    }
    this.viewer.fit(this.combBounds, { direction: new Vector3(0, 1, 0), animate: true, padding: 1.15 });
    setStatus(this.ui.status, 'comb — top view', 'idle');
  }

  /**
   * Samples a few columns across the model and returns the loudest.
   *
   * The comb's gain is fixed once at arm time, so it has to represent anywhere
   * the player might drag it. One probe column is a 2.5% sample of the
   * footprint: on Manhattan the opening column peaks at 1.0 while Lujiazui's
   * sits at 0.04, so arming in a quiet block and dragging into a dense one
   * multiplied the output by 25x.
   *
   * The probes run across the short axis so they cover distinct buildings
   * rather than walking down a single street. Failures fall back to the arming
   * column: a slightly hot gain is better than refusing to arm.
   */
  private async probeLoudestColumn(params: Params, fallback: Float32Array): Promise<Float32Array> {
    if (!this.combBounds) {
      return fallback;
    }
    const bounds = this.combBounds;
    const extentX = bounds.max.x - bounds.min.x;
    const extentZ = bounds.max.z - bounds.min.z;
    // The comb reads along its own axis; step perpendicular to it (the pose
    // arms pointing down +Z, so offsets move in X).
    const spread = Math.max(extentX, extentZ) * 0.32;
    let loudest = fallback;
    let loudestPeak = columnPeak(fallback);

    for (const fraction of [-1, -0.5, 0.5, 1]) {
      const probe = {
        ...this.comb.currentPose,
        cx: this.comb.currentPose.cx + spread * fraction,
      };
      try {
        const sample = await this.scanClient.sampleComb(probe, params);
        const peak = columnPeak(sample.column);
        if (peak > loudestPeak) {
          loudestPeak = peak;
          loudest = sample.column;
        }
      } catch {
        // A failed probe leaves the fallback in place.
      }
    }
    return loudest;
  }

  /** Extracts (once per model) and installs the worker's shared geometry field. */
  private async ensureCombGeometry(): Promise<void> {
    if (!this.model || this.combGeometryModel === this.model) {
      return;
    }
    const geometry = extractWorldGeometry(this.model.object);
    this.combBounds = boundsOfPositions(geometry.positions);
    this.comb.layout(this.combBounds);
    // Buffers transfer: the worker holds the one BVH from here on.
    await this.scanClient.setup(geometry.positions, geometry.indices);
    this.combGeometryModel = this.model;
  }

  private onCombPose(): void {
    if (!this.combArmed) {
      return;
    }
    this.combPoseDirty = true;
    this.pumpComb();
  }

  /**
   * Snaps the comb back to the model's full span (the `Full span` button).
   *
   * `onCombPose` already resamples and refreshes the readout, so this only has
   * to hand the pose back. Going through it (rather than duplicating the
   * sampling call) keeps the 30 Hz rate limit and the in-flight guard intact.
   */
  private combResetLength(): void {
    if (!this.combArmed) {
      return;
    }
    this.comb.resetLength();
    setStatus(this.ui.status, 'comb — full span', 'idle');
    this.onCombPose();
  }

  /** Samples at ~30 Hz, never two requests in flight; the newest pose wins. */
  private pumpComb(): void {
    if (!this.combArmed || this.combInFlight || !this.combPoseDirty) {
      return;
    }
    const wait = 33 - (performance.now() - this.combLastSampleMs);
    if (wait > 0) {
      if (this.combTimer === null) {
        this.combTimer = window.setTimeout(() => {
          this.combTimer = null;
          this.pumpComb();
        }, wait);
      }
      return;
    }
    void this.sampleComb();
  }

  private async sampleComb(): Promise<void> {
    const params = this.combParams;
    if (!params) {
      this.combInFlight = false;
      return;
    }
    this.combPoseDirty = false;
    this.combInFlight = true;
    try {
      const pose = this.comb.currentPose;
      const { column } = await this.scanClient.sampleComb(pose, params);
      if (this.combArmed) {
        this.combSession.setColumn(column);
        this.comb.setColumn(column, params.dynRangeDb);
        setText(
          this.ui.combMeta,
          `comb — length ${pose.length.toFixed(2)} (${this.comb.lengthFactor.toFixed(2)}× footprint) · peak ${columnPeak(column).toFixed(3)}`,
        );
      }
    } catch {
      // Stale or aborted sample (mode left mid-flight); the next pose re-pumps.
    } finally {
      this.combInFlight = false;
      this.combLastSampleMs = performance.now();
      if (this.combPoseDirty) {
        this.pumpComb();
      }
    }
  }

  private syncCombChrome(): void {
    // The label mirrors the toggle state: "Arm comb" reads as an action while
    // idle, "Disarm" as the way back. A fixed "Arm comb" next to
    // aria-pressed="true" would claim two contradictory things at once.
    this.ui.comb.setAttribute('aria-pressed', String(this.combArmed));
    this.ui.comb.textContent = this.combArmed ? 'Disarm' : 'Arm comb';
    this.ui.play.disabled = this.combArmed || !this.session.calibrationState.peak;
    this.ui.realtimeButton.disabled = !this.record || this.combArmed;
    // Auto-drive buttons only mean something while the comb is armed.
    const kind = this.comb.autoKind;
    this.ui.combAutoMove.disabled = !this.combArmed;
    this.ui.combAutoSpin.disabled = !this.combArmed;
    this.ui.combResetLength.disabled = !this.combArmed;
    this.ui.combAutoMove.setAttribute('aria-pressed', String(kind === 'translate'));
    this.ui.combAutoSpin.setAttribute('aria-pressed', String(kind === 'rotate'));
    this.updateRateLabel();
  }

  // ── export ───────────────────────────────────────────────

  private async exportWav(): Promise<void> {
    if (!this.record) {
      return;
    }
    const bitDepth = Number(this.ui.bitDepth.value) === 24 ? 24 : 16;
    this.ui.exportButton.disabled = true;
    setStatus(this.ui.status, `rendering ${bitDepth}-bit WAV…`, 'busy');
    try {
      const bytes = await this.session.exportWav(bitDepth);
      const filename = `loundscape-${timestampSlug()}.wav`;
      downloadBytes(bytes, filename, 'audio/wav');
      setStatus(
        this.ui.status,
        `exported ${filename} — ${formatBytes(bytes.length)} · ${bitDepth}-bit mono`,
        'idle',
      );
    } catch (error) {
      setStatus(this.ui.status, `export failed: ${messageOf(error)}`, 'error');
    } finally {
      this.ui.exportButton.disabled = this.phase !== 'record';
    }
  }

  // ── view mode / chrome ───────────────────────────────────

  private setViewMode(mode: 'model' | 'record'): void {
    this.viewer.setMode(mode);
    this.ui.modelTag.setAttribute('aria-pressed', String(mode === 'model'));
    this.ui.recordTag.setAttribute('aria-pressed', String(mode === 'record'));
    if (mode === 'record' && this.recordView.isLoaded) {
      this.viewer.fit(this.recordView.bounds, { animate: true, padding: 1.3 });
      this.ui.hint.innerHTML = 'drag to orbit · <kbd>space</kbd> play · <kbd>R</kbd> reverse';
    } else if (this.model) {
      this.viewer.fit(this.model.object, { animate: true });
      this.ui.hint.innerHTML = 'drag to orbit · scan to hear it';
    }
    this.syncSpectrogramVisibility();
  }

  private syncSpectrogramVisibility(): void {
    const show = this.ui.showSpectrogram.checked && this.phase === 'record';
    this.ui.spectrogramPanel.hidden = !show;
    if (show) {
      this.spectrogram.draw();
    }
  }

  private setPhase(phase: Phase): void {
    this.phase = phase;
    const hasRecord = phase === 'record';
    this.ui.play.disabled = !hasRecord || !this.session.calibrationState.peak;
    this.ui.reverse.disabled = !hasRecord;
    this.ui.exportButton.disabled = !hasRecord;
    this.ui.scan.disabled = this.model === null || phase === 'scanning';
    this.ui.cancel.disabled = phase !== 'scanning';
    this.ui.loadButton.disabled = phase === 'scanning';
    this.ui.preset.disabled = phase === 'scanning';
    this.ui.recordTag.disabled = !this.recordView.isLoaded;
    this.recordView.group.visible = this.recordView.isLoaded && phase !== 'model';
    this.ui.realtimeButton.disabled = !hasRecord;
    this.ui.comb.disabled = !this.model || phase === 'scanning';
    this.ui.exportGesture.disabled = !hasRecord || !this.realtime.hasGesture;
    // A rescan replaces the record, so a live worklet would be reading a dead
    // matrix; leave perform mode before anything is re-cut.
    if (!hasRecord && this.perform) {
      void this.setRealtimeMode(false);
    }
    this.syncSpectrogramVisibility();
    if (phase === 'empty') {
      setText(this.ui.scanMeta, 'load a model to scan');
    }
  }

  private setProgress(p: number): void {
    this.ui.progressBar.style.width = `${Math.round(Math.min(1, Math.max(0, p)) * 100)}%`;
  }

  private setProgressState(state: 'idle' | 'busy' | 'done' | 'error'): void {
    this.ui.progress.dataset.state = state;
  }
}

function boundsOfPositions(positions: Float32Array): Box3 {
  const box = new Box3();
  const point = new Vector3();
  for (let i = 0; i < positions.length; i += 3) {
    box.expandByPoint(point.set(positions[i], positions[i + 1], positions[i + 2]));
  }
  return box;
}

/**
 * One-line model description for the panel.
 *
 * When the GLB carries build-time vertical exaggeration, say so: these models
 * are 20-40x wider than they are tall, and a viewer who does not know the
 * height was stretched will misread the sculpture as the real thing.
 */
function describeModel(model: LoadedModel, withName = true): string {
  const parts: string[] = [];
  if (withName) {
    parts.push(model.name);
  }
  parts.push(
    `${formatCount(model.triangles)} ${model.triangles === 1 ? 'triangle' : 'triangles'}`,
  );
  parts.push(`${model.meshes} ${model.meshes === 1 ? 'part' : 'parts'}`);
  if (model.verticalScale && model.verticalScale !== 1 && model.heightM && model.footprintM) {
    const shown = model.heightM;
    const trueHeight = shown / model.verticalScale;
    // State both ratios: the true one is the honest measurement, the drawn one
    // is what is on screen. Printing only the true figure reads as if the
    // model were still that flat.
    parts.push(
      `${shown.toFixed(0)} m tall at ${model.verticalScale.toFixed(1)}× ` +
        `(true ${trueHeight.toFixed(0)} m · ` +
        `${(model.footprintM / trueHeight).toFixed(0)}:1 true → ` +
        `${(model.footprintM / shown).toFixed(1)}:1 shown)`,
    );
  }
  return parts.join(' · ');
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

function columnPeak(column: Float32Array): number {
  let peak = 0;
  for (const m of column) {
    if (m > peak) {
      peak = m;
    }
  }
  return peak;
}
