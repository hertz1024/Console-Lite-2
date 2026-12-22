import type { Role } from '../../server/model.js';

export interface Env {
  ASSETS: Fetcher;
  MEETINGS: DurableObjectNamespace;
  FILES: R2Bucket;
  WEB_ORIGIN?: string;
  SECURE_COOKIES?: string;
  INACTIVE_RETENTION_DAYS?: string;
  ARCHIVED_RETENTION_DAYS?: string;
  /** 仅用于自动化测试加速验证 DO Alarm，生产环境切勿设置。 */
  TEST_RETENTION_MS?: string;
}

export interface RetentionConfig {
  inactiveDays: number;
  archivedDays: number;
  inactiveMs: number;
  archivedMs: number;
}

export interface WebSocketAttachment {
  tokenHash: string;
  grantId: string;
  role: Role;
  lastRevision: number;
  voterView?: string;
}

const DAY_MS = 24 * 60 * 60 * 1000;

function parsePositiveDays(raw: string | undefined, fallback: number): number {
  if (!raw || !raw.trim()) return fallback;
  const parsed = Number(raw.trim());
  return Number.isInteger(parsed) && parsed > 0 && parsed <= 3650 ? parsed : fallback;
}

/**
 * 读取边缘云端的数据保留期配置（默认未封存 30 天无操作清理、封存满 14 天清理）。
 */
export function parseRetentionConfig(env: Env): RetentionConfig {
  const inactiveDays = parsePositiveDays(env.INACTIVE_RETENTION_DAYS, 30);
  const archivedDays = parsePositiveDays(env.ARCHIVED_RETENTION_DAYS, 14);
  const overrideMs = env.TEST_RETENTION_MS ? Number(env.TEST_RETENTION_MS) : NaN;
  const hasOverride = Number.isInteger(overrideMs) && overrideMs > 0;
  return {
    inactiveDays,
    archivedDays,
    inactiveMs: hasOverride ? overrideMs : inactiveDays * DAY_MS,
    archivedMs: hasOverride ? overrideMs : archivedDays * DAY_MS,
  };
}

/**
 * 构造会议内单个资料版本在 R2 中的对象键，使用版本号隔离替换过程以防覆盖失败损坏原件。
 */
export function r2FileKey(meetingId: string, fileId: string, version: number): string {
  return `meetings/${meetingId}/files/${fileId}-v${version}`;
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
