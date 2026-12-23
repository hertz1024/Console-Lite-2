export type QrEcLevel = 'L' | 'M';

export interface QrMatrix {
  version: number;
  size: number;
  mask: number;
  ecLevel: QrEcLevel;
  modules: Uint8Array;
}

export interface QrSvgPathData {
  viewSize: number;
  path: string;
}

export function encodeQrMatrix(text: string, options?: { ecLevel?: QrEcLevel }): QrMatrix;
export function buildQrSvgPath(qr: { size: number; modules: Uint8Array }, quietZone?: number): QrSvgPathData;
export function renderQrSvg(
  text: string,
  options?: { ecLevel?: QrEcLevel; quietZone?: number; sizePx?: number; ariaLabel?: string },
): string;
