export interface LegacySeat {
  name: string;
  present: boolean;
}

export interface LegacyTimer {
  id: string;
  label: string;
  duration: number;
  left: number;
}

export interface LegacySpeakerList {
  id: string;
  name: string;
  entries: string[];
  currentIndex: number;
  eachSeconds: number;
  eachLeftSeconds: number;
  totalSeconds: number;
  totalLeftSeconds: number;
}

export interface LegacyVote {
  id: string;
  title: string;
  target: number;
  roundLimit: number;
  iteration: number;
  running: boolean;
  matrix: Array<{ name: string; status: 'pending' | 'yes' | 'no' | 'abstain' }>;
}

export interface LegacyFile {
  id: string;
  name: string;
  kind: 'pdf' | 'image' | 'markdown';
  mimeType: string;
  bytes: Uint8Array;
}

export interface LegacyConference {
  id: string;
  name: string;
  seats: LegacySeat[];
  timers: LegacyTimer[];
  speakerLists: LegacySpeakerList[];
  votes: LegacyVote[];
  files: LegacyFile[];
  warnings: string[];
}

export interface LegacyStorageResult {
  conferences: LegacyConference[];
}

export interface LegacyReadOptions {
  maxBytes?: number;
  maxEntries?: number;
  targetConferenceId?: string;
  maxConferences?: number;
  maxFilesPerConference?: number;
  maxDbDecompressedBytes?: number;
}

export function estimatePdfPageCount(bytes: Uint8Array, maxPages?: number): number | null;
export function readLegacyStorageDirectory(storageDir: string, options?: LegacyReadOptions): Promise<Map<string, Uint8Array>>;
export function readLegacySource(sourcePath: string, options?: LegacyReadOptions): Promise<LegacyStorageResult>;
export function readLegacyTarBytes(tarBytes: Uint8Array, options?: LegacyReadOptions): LegacyStorageResult;
export function readLegacyTarBytesAsync(tarBytes: Uint8Array, options?: LegacyReadOptions): Promise<LegacyStorageResult>;
export function parseLegacyStorage(filesMap: Map<string, Uint8Array>, options?: LegacyReadOptions): LegacyStorageResult;
export function convertLegacyToLocalDraft(conference: LegacyConference): {
  meeting: Record<string, unknown>;
  attachments: Array<{
    id: string;
    name: string;
    type: string;
    kind: 'pdf' | 'image' | 'markdown';
    page: number;
    bytes: Uint8Array;
  }>;
  warnings: string[];
};
