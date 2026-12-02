import { rowFrequency, type Record } from '../core/index.ts';
import { energyFromMagnitude, energyToByteRgb } from './colormap.ts';

/**
 * 2D spectrogram inset: the record seen flat (time → x, log-frequency → y).
 * Rendering goes through one ImageData pass, then a cached offscreen canvas so
 * per-frame playhead updates only cost a drawImage + a line.
 */
export class Spectrogram {
  private readonly canvas: HTMLCanvasElement;
  private readonly context: CanvasRenderingContext2D;
  private cache: HTMLCanvasElement | null = null;
  private cacheKey = '';
  private record: Record | null = null;
  private position = 0;

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    const context = canvas.getContext('2d');
    if (!context) {
      throw new Error('spectrogram: 2D context unavailable');
    }
    this.context = context;
  }

  setRecord(record: Record): void {
    this.record = record;
    this.cacheKey = '';
    this.draw();
  }

  setPosition(p: number): void {
    this.position = p;
    this.draw();
  }

  clear(): void {
    this.record = null;
    this.cache = null;
    this.context.clearRect(0, 0, this.canvas.width, this.canvas.height);
  }

  private sizeToRecord(): { width: number; height: number } {
    const record = this.record!;
    const ratio = Math.min(2, window.devicePixelRatio || 1);
    const cssWidth = this.canvas.clientWidth || 360;
    const targetWidth = Math.round(cssWidth * ratio);
    const targetHeight = Math.max(60, Math.round((cssWidth * (record.rows / record.frames) * 0.85) * ratio));
    if (this.canvas.width !== targetWidth || this.canvas.height !== targetHeight) {
      this.canvas.width = targetWidth;
      this.canvas.height = targetHeight;
      this.cacheKey = '';
    }
    return { width: this.canvas.width, height: this.canvas.height };
  }

  private buildCache(width: number, height: number): void {
    const record = this.record!;
    const key = `${record.frames}x${record.rows}x${record.params.dynRangeDb}x${width}x${height}`;
    if (this.cache && this.cacheKey === key) {
      return;
    }
    const cache = this.cache ?? document.createElement('canvas');
    cache.width = width;
    cache.height = height;
    const context = cache.getContext('2d');
    if (!context) {
      return;
    }
    const image = context.createImageData(width, height);
    const data = image.data;
    const { matrix, frames, rows, params } = record;
    for (let y = 0; y < height; y++) {
      // Row 0 (lowest frequency) at the bottom of the inset.
      const row = Math.min(rows - 1, Math.floor(((height - 1 - y) / height) * rows));
      for (let x = 0; x < width; x++) {
        const frame = Math.min(frames - 1, Math.floor((x / width) * frames));
        const e = energyFromMagnitude(matrix[row * frames + frame], params.dynRangeDb);
        const [r, g, b] = energyToByteRgb(e);
        const o = (y * width + x) * 4;
        data[o] = r;
        data[o + 1] = g;
        data[o + 2] = b;
        data[o + 3] = 255;
      }
    }
    context.putImageData(image, 0, 0);
    this.cache = cache;
    this.cacheKey = key;
  }

  draw(): void {
    const record = this.record;
    const context = this.context;
    if (!record) {
      return;
    }
    const { width, height } = this.sizeToRecord();
    this.buildCache(width, height);

    context.clearRect(0, 0, width, height);
    if (this.cache) {
      context.drawImage(this.cache, 0, 0);
    }

    // Log-frequency guides at decade-ish rows.
    context.strokeStyle = 'rgba(255,255,255,0.09)';
    context.lineWidth = 1;
    const top = rowFrequency(record.params, record.rows - 1);
    const bottom = rowFrequency(record.params, 0);
    for (const hz of [100, 1000, 10000]) {
      if (hz <= bottom || hz >= top) {
        continue;
      }
      const u = (Math.log(hz) - Math.log(bottom)) / (Math.log(top) - Math.log(bottom));
      const y = (1 - u) * height;
      context.beginPath();
      context.moveTo(0, y);
      context.lineTo(width, y);
      context.stroke();
    }

    // Playhead.
    const x = Math.min(width, Math.max(0, this.position * width));
    context.strokeStyle = 'rgba(111,227,255,0.95)';
    context.lineWidth = Math.max(1, width / 320);
    context.beginPath();
    context.moveTo(x, 0);
    context.lineTo(x, height);
    context.stroke();
  }
}
