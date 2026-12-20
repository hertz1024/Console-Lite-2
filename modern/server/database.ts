import { readFile } from 'node:fs/promises';
import { Pool, type PoolClient } from 'pg';

function poolMax(): number {
  const raw = process.env.PG_POOL_MAX;
  if (!raw || !raw.trim()) return 20;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed >= 10 ? parsed : 20;
}

export function openDatabase(connectionString: string): Pool {
  const pool = new Pool({
    connectionString,
    connectionTimeoutMillis: 5_000,
    idleTimeoutMillis: 30_000,
    statement_timeout: 30_000,
    max: poolMax(),
    keepAlive: true,
  });
  pool.on('error', (error: unknown) => {
    const code = (error as { code?: string } | null)?.code;
    console.error('An idle PostgreSQL connection closed unexpectedly.', code ?? '');
  });
  return pool;
}

export async function transaction<T>(pool: Pool, work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let releaseError: Error | undefined;
  try {
    await client.query('begin');
    const result = await work(client);
    await client.query('commit');
    return result;
  } catch (error) {
    try {
      await client.query('rollback');
    } catch {
      releaseError = new Error('PostgreSQL transaction could not be rolled back.');
    }
    throw error;
  } finally {
    client.release(releaseError);
  }
}

export async function migrate(pool: Pool): Promise<void> {
  const sql = await readFile(new URL('./schema.sql', import.meta.url), 'utf8');
  await transaction(pool, async (client) => {
    await client.query('select pg_advisory_xact_lock(284116, 1)');
    await client.query(sql);
  });
}
