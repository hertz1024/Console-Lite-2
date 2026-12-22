import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Pool } from 'pg';
import { openDatabase } from './database.js';

export type CleanupOptions = {
  dryRun?: boolean;
  inviteGraceDays?: number;
  commandRetentionDays?: number;
  revokedGrantGraceDays?: number;
  archivedDays?: number;
  inactiveDays?: number;
};

export type CleanupResult = {
  dryRun: boolean;
  expiredInvites: number;
  expiredCommands: number;
  revokedGrants: number;
  archivedMeetings: number;
  inactiveMeetings: number;
};

const batchSize = 1_000;
const maxBatches = 10_000;

function positiveDays(value: number | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isInteger(value) || value <= 0) throw new Error('Day threshold must be a positive integer.');
  return value;
}

async function deleteInBatches(pool: Pool, sql: string, params: unknown[]): Promise<number> {
  let total = 0;
  for (let round = 0; round < maxBatches; round += 1) {
    const { rowCount } = await pool.query(sql, params);
    const removed = rowCount ?? 0;
    total += removed;
    if (removed === 0) break;
  }
  return total;
}

export async function cleanupDatabase(pool: Pool, options: CleanupOptions = {}): Promise<CleanupResult> {
  const dryRun = Boolean(options.dryRun);
  const inviteGraceDays = positiveDays(options.inviteGraceDays ?? 7) ?? 7;
  const commandRetentionDays = positiveDays(options.commandRetentionDays ?? 7) ?? 7;
  const revokedGrantGraceDays = positiveDays(options.revokedGrantGraceDays ?? 7) ?? 7;
  const archivedDays = positiveDays(options.archivedDays);
  const inactiveDays = positiveDays(options.inactiveDays);

  const count = async (sql: string, params: unknown[]) => {
    const { rows: [row] } = await pool.query<{ total: string }>(sql, params);
    return Number(row?.total ?? 0);
  };

  let expiredInvites = 0;
  let expiredCommands = 0;
  let revokedGrants = 0;
  let archivedMeetings = 0;
  let inactiveMeetings = 0;

  if (dryRun) {
    expiredInvites = await count(
      `select count(*) as total from invitations
       where (revoked_at is not null and revoked_at < clock_timestamp() - make_interval(days => $1))
          or (used_at is not null and used_at < clock_timestamp() - make_interval(days => $1))
          or (used_at is null and expires_at < clock_timestamp() - make_interval(days => $1))`,
      [inviteGraceDays],
    );
    expiredCommands = await count(
      'select count(*) as total from commands where created_at < clock_timestamp() - make_interval(days => $1)',
      [commandRetentionDays],
    );
    revokedGrants = await count(
      `select count(*) as total from grants g
       where g.revoked_at is not null
         and g.revoked_at < clock_timestamp() - make_interval(days => $1)
         and not exists (
           select 1 from commands c
           where c.grant_id = g.id
             and c.created_at >= clock_timestamp() - make_interval(days => $2)
         )`,
      [revokedGrantGraceDays, commandRetentionDays],
    );
    if (archivedDays !== undefined) {
      archivedMeetings = await count(
        'select count(*) as total from meetings where archived_at < clock_timestamp() - make_interval(days => $1)',
        [archivedDays],
      );
    }
    if (inactiveDays !== undefined) {
      inactiveMeetings = await count(
        'select count(*) as total from meetings where archived_at is null and updated_at < clock_timestamp() - make_interval(days => $1)',
        [inactiveDays],
      );
    }
    return { dryRun, expiredInvites, expiredCommands, revokedGrants, archivedMeetings, inactiveMeetings };
  }

  // 拆为三条单条件分批删除，精准命中 invitations_cleanup_{revoked,used,expires}_idx 三个部分索引。
  expiredInvites = await deleteInBatches(
    pool,
    `delete from invitations
     where ctid in (
       select ctid from invitations
       where revoked_at is not null and revoked_at < clock_timestamp() - make_interval(days => $1)
       limit ${batchSize}
     )`,
    [inviteGraceDays],
  );
  expiredInvites += await deleteInBatches(
    pool,
    `delete from invitations
     where ctid in (
       select ctid from invitations
       where used_at is not null and used_at < clock_timestamp() - make_interval(days => $1)
       limit ${batchSize}
     )`,
    [inviteGraceDays],
  );
  expiredInvites += await deleteInBatches(
    pool,
    `delete from invitations
     where ctid in (
       select ctid from invitations
       where used_at is null and expires_at < clock_timestamp() - make_interval(days => $1)
       limit ${batchSize}
     )`,
    [inviteGraceDays],
  );

  // 必须先清理过期 commands，再清理已撤销 grants，避免外键 on delete cascade 误删仍处于保留窗内的命令记录。
  expiredCommands = await deleteInBatches(
    pool,
    `delete from commands
     where ctid in (
       select ctid from commands
       where created_at < clock_timestamp() - make_interval(days => $1)
       limit ${batchSize}
     )`,
    [commandRetentionDays],
  );

  revokedGrants = await deleteInBatches(
    pool,
    `delete from grants
     where ctid in (
       select g.ctid from grants g
       where g.revoked_at is not null
         and g.revoked_at < clock_timestamp() - make_interval(days => $1)
         and not exists (select 1 from commands c where c.grant_id = g.id)
       limit ${batchSize}
     )`,
    [revokedGrantGraceDays],
  );

  if (archivedDays !== undefined) {
    archivedMeetings = await deleteInBatches(
      pool,
      `delete from meetings
       where ctid in (
         select ctid from meetings
         where archived_at < clock_timestamp() - make_interval(days => $1)
         limit ${batchSize}
       )`,
      [archivedDays],
    );
  }

  if (inactiveDays !== undefined) {
    inactiveMeetings = await deleteInBatches(
      pool,
      `delete from meetings
       where ctid in (
         select ctid from meetings
         where archived_at is null and updated_at < clock_timestamp() - make_interval(days => $1)
         limit ${batchSize}
       )`,
      [inactiveDays],
    );
  }

  return { dryRun, expiredInvites, expiredCommands, revokedGrants, archivedMeetings, inactiveMeetings };
}

export function parseCleanupArgs(argv: string[]): CleanupOptions {
  const options: CleanupOptions = {};
  for (const arg of argv) {
    if (arg === '--dry-run') {
      options.dryRun = true;
    } else if (arg.startsWith('--invite-grace-days=')) {
      options.inviteGraceDays = positiveDays(Number(arg.slice('--invite-grace-days='.length)));
    } else if (arg.startsWith('--command-days=')) {
      options.commandRetentionDays = positiveDays(Number(arg.slice('--command-days='.length)));
    } else if (arg.startsWith('--grant-grace-days=')) {
      options.revokedGrantGraceDays = positiveDays(Number(arg.slice('--grant-grace-days='.length)));
    } else if (arg.startsWith('--archived-days=')) {
      options.archivedDays = positiveDays(Number(arg.slice('--archived-days='.length)));
    } else if (arg.startsWith('--inactive-days=')) {
      options.inactiveDays = positiveDays(Number(arg.slice('--inactive-days='.length)));
    } else {
      throw new Error(`Unknown cleanup argument: ${arg}`);
    }
  }
  return options;
}

function isDirectRun(): boolean {
  if (!process.argv[1]) return false;
  const entry = pathToFileURL(resolve(process.argv[1])).href;
  return process.platform === 'win32'
    ? import.meta.url.toLowerCase() === entry.toLowerCase()
    : import.meta.url === entry;
}

if (isDirectRun()) {
  const options = parseCleanupArgs(process.argv.slice(2));
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) throw new Error('Set DATABASE_URL before running cleanup.');
  const pool = openDatabase(databaseUrl);
  try {
    const result = await cleanupDatabase(pool, options);
    console.log(JSON.stringify(result));
  } finally {
    await pool.end();
  }
}
