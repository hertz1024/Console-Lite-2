import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import test from 'node:test';
import { createApp } from './app.js';
import { migrate, openDatabase } from './database.js';
import { runCloudApiContractTests } from '../common/contract/cloud-api.contract.mjs';

const databaseUrl = process.env.TEST_DATABASE_URL;

test('shared cloud API contract passes on Node.js + PostgreSQL backend', { skip: !databaseUrl }, async () => {
  assert.ok(databaseUrl);
  const schema = 'console_contract_' + randomUUID().replaceAll('-', '');
  const admin = openDatabase(databaseUrl);
  const scoped = new URL(databaseUrl);
  scoped.searchParams.set('options', `-c search_path=${schema}`);
  const pool = openDatabase(scoped.href);
  let server: Server | undefined;
  try {
    await admin.query(`CREATE SCHEMA ${schema}`);
    await migrate(pool);
    server = createServer(createApp(pool, { secureCookies: false }));
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    await runCloudApiContractTests(`http://127.0.0.1:${addr.port}`, {
      label: 'Node/PostgreSQL',
      expectedRealtime: 'sse',
    });
  } finally {
    if (server) {
      server.closeAllConnections?.();
      const closing = server;
      await new Promise<void>((done) => closing.close(() => done()));
    }
    await pool.end().catch(() => {});
    await admin.query(`DELETE FROM ${schema}.meetings`).catch(() => {});
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
    await admin.end().catch(() => {});
  }
});
