'use strict';

const fs = require('fs');
const path = require('path');
const { getPool } = require('./database');

const MIGRATIONS_DIR = path.join(__dirname, '..', 'db', 'migrations');
const MIGRATION_LOCK_ID = 48151623;

async function runMigrations({ logger = console, useAdvisoryLock = true } = {}) {
  const client = await getPool().connect();
  let locked = false;

  try {
    if (useAdvisoryLock) {
      await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_ID]);
      locked = true;
    }

    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);

    const applied = new Set(
      (await client.query('SELECT version FROM schema_migrations')).rows.map((row) => row.version)
    );
    const files = fs
      .readdirSync(MIGRATIONS_DIR)
      .filter((name) => /^\d+.*\.sql$/.test(name))
      .sort();

    for (const file of files) {
      if (applied.has(file)) continue;

      const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf-8');
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations (version) VALUES ($1)', [file]);
        await client.query('COMMIT');
        logger.log(`[db] применена миграция ${file}`);
      } catch (err) {
        await client.query('ROLLBACK');
        throw new Error(`Миграция ${file} не выполнена: ${err.message}`);
      }
    }

    return files;
  } finally {
    if (locked) {
      try {
        await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_ID]);
      } catch (unlockErr) {
        logger.error(`[db] не удалось снять advisory lock миграций: ${unlockErr.message}`);
      }
    }
    client.release();
  }
}

module.exports = { runMigrations };
