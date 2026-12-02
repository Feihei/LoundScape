/** Small typed DOM helpers shared by the app shell and its panels. */

export function el<T extends Element>(selector: string, root: ParentNode = document): T {
  const node = root.querySelector<T>(selector);
  if (!node) {
    throw new Error(`missing element: ${selector}`);
  }
  return node;
}

export function setText(node: Element | null, text: string): void {
  if (node) {
    node.textContent = text;
  }
}

export type StatusTone = 'idle' | 'busy' | 'warn' | 'error';

export function setStatus(node: HTMLElement, text: string, tone: StatusTone = 'idle'): void {
  node.textContent = text;
  node.dataset.tone = tone;
}

export function formatCount(value: number): string {
  return value.toLocaleString('en-US');
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(0)} kB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatHz(hz: number): string {
  if (hz >= 1000) {
    return `${(hz / 1000).toFixed(hz >= 10000 ? 1 : 2)} kHz`;
  }
  return `${hz.toFixed(0)} Hz`;
}

export function formatDb(gain: number): string {
  if (!(gain > 0)) {
    return '−∞ dB';
  }
  const db = 20 * Math.log10(gain);
  return `${db >= 0 ? '+' : '−'}${Math.abs(db).toFixed(1)} dB`;
}

/** Triggers a browser download for an in-memory blob. */
export function downloadBytes(bytes: Uint8Array, filename: string, mime: string): void {
  const buffer = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buffer).set(bytes);
  const blob = new Blob([buffer], { type: mime });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  // Revoke after the click is processed; immediate revocation can race Safari.
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

export function timestampSlug(date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}
