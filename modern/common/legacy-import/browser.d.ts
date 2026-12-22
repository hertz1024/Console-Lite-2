import type { LegacyReadOptions, LegacyStorageResult } from './index.js';

export function estimatePdfPageCount(bytes: Uint8Array, maxPages?: number): number | null;
export function readLegacyTarBytesInBrowser(input: Uint8Array, options?: LegacyReadOptions): Promise<LegacyStorageResult>;
