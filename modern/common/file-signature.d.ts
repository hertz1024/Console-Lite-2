export function detectFileSignature(bytes: Uint8Array): 'application/pdf' | 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp' | null;
export function isValidBmpHeader(bytes: Uint8Array, size?: number): boolean;
