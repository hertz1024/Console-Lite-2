import type { LegacyReadOptions, LegacyStorageResult } from './index.js';

export interface BrowserLegacyReadOptions extends LegacyReadOptions {
  signal?: AbortSignal;
}

export function estimatePdfPageCount(bytes: Uint8Array, maxPages?: number): number | null;
export function readLegacyTarBytesInBrowser(input: Uint8Array, options?: BrowserLegacyReadOptions): Promise<LegacyStorageResult>;
