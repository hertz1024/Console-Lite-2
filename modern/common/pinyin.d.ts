export interface PinyinTrie {
  readonly entries: Set<string>;
}

export function createPinyinTrie(entries: readonly string[]): PinyinTrie;
export function resolvePinyinAC(trie: PinyinTrie | null | undefined, prefix: string, limit?: number): string[];
export function sortSeatNamesByPinyin(names: readonly string[]): string[];
