export { extractWorldGeometry, type WorldGeometry } from './geometry.ts';
export {
  combSamplePoints,
  createFieldScanSession,
  createRayField,
  createScanSession,
  sampleCombColumn,
  scanGeometry,
  type CombPose,
  type RayField,
  type RayFieldBounds,
  type ScanOptions,
  type ScanSession,
} from './scanner.ts';
export {
  ScanClient,
  scanInWorker,
  type CombSample,
  type ScanClientScanOptions,
  type ScanWorkerOptions,
} from './worker-client.ts';
export type {
  ScanCancel,
  ScanRequest,
  ScanSetup,
  ScanWorkerIn,
  ScanWorkerOut,
} from './protocol.ts';
