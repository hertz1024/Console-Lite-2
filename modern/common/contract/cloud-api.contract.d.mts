export interface CloudApiContractOptions {
  label?: string;
  origin?: string;
  expectedRealtime?: 'ws' | 'sse';
}

export function runCloudApiContractTests(baseUrl: string, options?: CloudApiContractOptions): Promise<void>;
