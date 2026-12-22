import { isIP } from 'node:net';
import type { NextFunction, Request, Response } from 'express';
import { AppError } from './errors.js';

export type RateLimitOptions = {
  windowMs: number;
  max: number;
};

const maxBuckets = 5_000;
const sweepIntervalMs = 1_000;

/**
 * 规范化限流键：解包 IPv4-mapped IPv6，并将原生 IPv6 归并到 /64 前缀以防单客户端刷桶绕过。
 */
function normalizeRateKey(raw: string | undefined): string {
  if (!raw) return 'unknown';
  const trimmed = raw.trim().toLowerCase().replace(/^\[|\]$/g, '').split('%')[0] ?? '';
  if (!trimmed) return 'unknown';
  if (trimmed.startsWith('::ffff:')) {
    const mapped = trimmed.slice('::ffff:'.length);
    if (isIP(mapped) === 4) return mapped;
  }
  if (isIP(trimmed) !== 6) return trimmed;
  const [head = '', tail = ''] = trimmed.split('::');
  const headParts = head ? head.split(':').filter(Boolean) : [];
  const tailParts = tail ? tail.split(':').filter(Boolean) : [];
  const missing = trimmed.includes('::') ? Math.max(0, 8 - headParts.length - tailParts.length) : 0;
  const full = [...headParts, ...Array<string>(missing).fill('0'), ...tailParts].slice(0, 8);
  if (full.length < 4) return trimmed;
  return `${full.slice(0, 4).map((part) => part.padStart(4, '0')).join(':')}::/64`;
}

type RateBucket = {
  times: number[];
  head: number;
};

function pruneBucket(bucket: RateBucket, cutoff: number): number {
  const { times } = bucket;
  let { head } = bucket;
  while (head < times.length && times[head]! <= cutoff) {
    head += 1;
  }
  const active = times.length - head;
  if (active === 0) {
    times.length = 0;
    bucket.head = 0;
    return 0;
  }
  // 前缀过期条目达到阈值且占半数以上时原地紧缩，避免每次请求分配新数组或数组无限增长。
  if (head >= 16 && head * 2 >= times.length) {
    times.copyWithin(0, head);
    times.length = active;
    bucket.head = 0;
  } else {
    bucket.head = head;
  }
  return active;
}

export function createRateLimiter({ windowMs, max }: RateLimitOptions) {
  const buckets = new Map<string, RateBucket>();
  let lastSweepAt = 0;

  function sweep(cutoff: number) {
    for (const [key, bucket] of buckets) {
      if (pruneBucket(bucket, cutoff) === 0) buckets.delete(key);
    }
  }

  return (request: Request, response: Response, next: NextFunction) => {
    if (max <= 0 || windowMs <= 0) {
      next();
      return;
    }
    const now = Date.now();
    const cutoff = now - windowMs;
    const key = normalizeRateKey(request.ip || request.socket.remoteAddress);
    const existing = buckets.get(key);
    if (existing !== undefined) {
      // 维持 Map 访问序，便于满容量时 O(1) 淘汰最久未访问桶。
      buckets.delete(key);
    } else if (buckets.size >= maxBuckets) {
      if (now - lastSweepAt >= sweepIntervalMs) {
        sweep(cutoff);
        lastSweepAt = now;
      }
      while (buckets.size >= maxBuckets) {
        const oldest = buckets.keys().next().value;
        if (oldest === undefined) break;
        buckets.delete(oldest);
      }
    }
    const bucket = existing ?? { times: [], head: 0 };
    const active = existing !== undefined ? pruneBucket(existing, cutoff) : 0;
    if (active >= max) {
      const oldest = bucket.times[bucket.head]!;
      const retryAfter = Math.max(1, Math.ceil((oldest + windowMs - now) / 1_000));
      response.setHeader('Retry-After', String(retryAfter));
      buckets.set(key, bucket);
      throw new AppError(429, 'RATE_LIMITED', '操作过于频繁，请稍后再试。');
    }
    bucket.times.push(now);
    buckets.set(key, bucket);
    next();
  };
}
