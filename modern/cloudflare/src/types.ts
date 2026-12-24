import type { Role } from '../../server/model.js';

export interface Env {
  MEETINGS: DurableObjectNamespace;
  FILES: R2Bucket;
  WEB_ORIGIN?: string;
  LEGACY_ORIGIN?: string;
  SECURE_COOKIES?: string;
  INACTIVE_RETENTION_DAYS?: string;
  ARCHIVED_RETENTION_DAYS?: string;
  /** 仅允许在本地测试环境显式设为 "local-only" 且未配置非回环公网 WEB_ORIGIN 时启用毫秒级保留期覆盖。 */
  ALLOW_TEST_RETENTION?: string;
  TEST_INACTIVE_RETENTION_MS?: string;
  TEST_ARCHIVED_RETENTION_MS?: string;
}

export interface RetentionConfig {
  inactiveDays: number;
  archivedDays: number;
  inactiveMs: number;
  archivedMs: number;
  testRetentionActive: boolean;
}

export interface WebSocketAttachment {
  tokenHash: string;
  grantId: string;
  role: Role;
  lastRevision: number;
  voterViewHash?: string;
}

const DAY_MS = 24 * 60 * 60 * 1000;

function parsePositiveDays(raw: string | undefined, fallback: number): number {
  if (!raw || !raw.trim()) return fallback;
  const parsed = Number(raw.trim());
  return Number.isInteger(parsed) && parsed > 0 && parsed <= 3650 ? parsed : fallback;
}

function parsePositiveMs(raw: string | undefined): number | undefined {
  if (!raw || !raw.trim()) return undefined;
  const parsed = Number(raw.trim());
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function isLoopbackOrigin(raw: string | undefined): boolean {
  if (!raw || !raw.trim()) return true;
  try {
    const url = new URL(raw.trim());
    return ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  } catch {
    return false;
  }
}

/**
 * 读取边缘云端的数据保留期配置（默认未封存 30 天无操作清理、封存满 14 天清理）。
 * 测试用毫秒级覆盖必须同时满足 ALLOW_TEST_RETENTION=local-only、未开启 SECURE_COOKIES=true 且无公网 WEB_ORIGIN，防止生产误配删库。
 */
export function parseRetentionConfig(env: Env): RetentionConfig {
  const inactiveDays = parsePositiveDays(env.INACTIVE_RETENTION_DAYS, 30);
  const archivedDays = parsePositiveDays(env.ARCHIVED_RETENTION_DAYS, 14);

  const testInactive = parsePositiveMs(env.TEST_INACTIVE_RETENTION_MS);
  const testArchived = parsePositiveMs(env.TEST_ARCHIVED_RETENTION_MS);
  const wantsTestOverride = testInactive !== undefined || testArchived !== undefined;
  const canUseTestOverride = wantsTestOverride
    && env.ALLOW_TEST_RETENTION === 'local-only'
    && env.SECURE_COOKIES !== 'true'
    && isLoopbackOrigin(env.WEB_ORIGIN);

  if (wantsTestOverride && !canUseTestOverride) {
    console.warn('Ignored TEST_*_RETENTION_MS outside local-only test mode.');
  }

  return {
    inactiveDays,
    archivedDays,
    inactiveMs: canUseTestOverride && testInactive !== undefined ? testInactive : inactiveDays * DAY_MS,
    archivedMs: canUseTestOverride && testArchived !== undefined ? testArchived : archivedDays * DAY_MS,
    testRetentionActive: canUseTestOverride,
  };
}

/**
 * 构造会议内单个资料版本在 R2 中的不可变唯一对象键，通过随机 blobId 彻底杜绝并发原地替换互相覆写或误删。
 */
export function r2FileKey(meetingId: string, fileId: string, version: number, blobId?: string): string {
  return blobId
    ? `meetings/${meetingId}/files/${fileId}-v${version}-${blobId}`
    : `meetings/${meetingId}/files/${fileId}-v${version}`;
}

/**
 * 构造整场会议在 R2 中的前缀目录，用于永久删除或 DO Alarm 到期时彻底清理全部附件。
 */
export function r2MeetingPrefix(meetingId: string): string {
  return `meetings/${meetingId}/`;
}

/**
 * 分页列出并彻底删除 R2 指定前缀下的全部对象。
 */
export async function deleteR2Prefix(bucket: R2Bucket, prefix: string): Promise<number> {
  let deleted = 0;
  let cursor: string | undefined;
  while (true) {
    const listed = await bucket.list({ prefix, cursor, limit: 1000 });
    if (listed.objects.length > 0) {
      await bucket.delete(listed.objects.map((item) => item.key));
      deleted += listed.objects.length;
    }
    if (!listed.truncated) break;
    cursor = listed.cursor;
  }
  return deleted;
}
