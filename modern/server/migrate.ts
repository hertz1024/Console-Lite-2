import { migrate, openDatabase } from './database.js';

const { DATABASE_URL } = process.env;
if (!DATABASE_URL) throw new Error('Set DATABASE_URL before running migrations.');

const pool = openDatabase(DATABASE_URL);
try {
  await migrate(pool);
  console.log('Meeting schema ready.');
} finally {
  await pool.end();
}
