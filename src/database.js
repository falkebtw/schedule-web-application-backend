'use strict';

const { Pool } = require('pg');

const VALID_ISOLATION = new Set(['READ COMMITTED', 'REPEATABLE READ', 'SERIALIZABLE']);

let pool = null;

function positiveInt(value, fallback) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function createPool() {
  const base = {
    max: positiveInt(process.env.PG_POOL_MAX, 10),
    idleTimeoutMillis: 10000,
    connectionTimeoutMillis: 5000,
  };

  if (process.env.DATABASE_URL) {
    return new Pool({ ...base, connectionString: process.env.DATABASE_URL });
  }

  return new Pool({
    ...base,
    host: process.env.PGHOST || 'localhost',
    port: positiveInt(process.env.PGPORT, 5432),
    user: process.env.PGUSER || 'schedule',
    password: process.env.PGPASSWORD,
    database: process.env.PGDATABASE || 'schedule',
  });
}

function getPool() {
  if (!pool) {
    pool = createPool();
    pool.on('error', (err) => {
      console.error(`[db] неожиданная ошибка пула PostgreSQL: ${err.message}`);
    });
  }
  return pool;
}

// Используется тестами с pg-mem: подменяет пул на in-memory PostgreSQL.
function setPoolForTests(testPool) {
  pool = testPool;
}

async function withTransaction(fn, { isolation = 'READ COMMITTED', readOnly = false } = {}) {
  if (!VALID_ISOLATION.has(isolation)) {
    throw new Error(`Недопустимый уровень изоляции: ${isolation}`);
  }

  const client = await getPool().connect();
  try {
    let begin = `BEGIN ISOLATION LEVEL ${isolation}`;
    if (readOnly) begin += ' READ ONLY';
    await client.query(begin);

    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackErr) {
      console.error(`[db] не удалось откатить транзакцию: ${rollbackErr.message}`);
    }
    throw err;
  } finally {
    client.release();
  }
}

async function closeDatabase() {
  if (!pool) return;
  const current = pool;
  pool = null;
  await current.end();
}

module.exports = {
  getPool,
  setPoolForTests,
  withTransaction,
  closeDatabase,
};
