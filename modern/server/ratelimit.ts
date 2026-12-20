import type { NextFunction, Request, Response } from 'express';
import { AppError } from './errors.js';

export type RateLimitOptions = {
  windowMs: number;
  max: number;
};

const maxBuckets = 5_000;
const sweepIntervalMs = 1_000;

export function createRateLimiter({ windowMs, max }: RateLimitOptions) {
  const buckets = new Map<string, number[]>();
  let lastSweepAt = 0;

  function sweep(cutoff: number) {
    for (const [key, timestamps] of buckets) {
      const kept = timestamps.filter((time) => time > cutoff);
      if (kept.length) buckets.set(key, kept);
      else buckets.delete(key);
    }
  }

  return (request: Request, response: Response, next: NextFunction) => {
    if (max <= 0 || windowMs <= 0) {
      next();
      return;
    }
    const now = Date.now();
    const cutoff = now - windowMs;
    const key = request.ip || request.socket.remoteAddress || 'unknown';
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
    const current = (existing ?? []).filter((time) => time > cutoff);
    if (current.length >= max) {
      const oldest = current[0]!;
      const retryAfter = Math.max(1, Math.ceil((oldest + windowMs - now) / 1_000));
      response.setHeader('Retry-After', String(retryAfter));
      buckets.set(key, current);
      throw new AppError(429, 'RATE_LIMITED', '操作过于频繁，请稍后再试。');
    }
    current.push(now);
    buckets.set(key, current);
    next();
  };
}
