'use strict';

const crypto = require('crypto');
const { getPool } = require('./database');

const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_MAX_ENTRIES = 500;

function stableValue(value) {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === 'object') {
    const result = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) result[key] = stableValue(value[key]);
    }
    return result;
  }
  return value;
}

function fingerprintPayload(payload) {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify(stableValue(payload)), 'utf8')
    .digest('hex');
}

// Журнал успешных изменяющих операций. Запись результата выполняется через
// тот же client, что и изменение расписания, внутри одной транзакции.
class OperationStore {
  constructor({
    maxEntries = DEFAULT_MAX_ENTRIES,
    ttlMs = DEFAULT_TTL_MS,
    now = () => Date.now(),
  } = {}) {
    this.maxEntries = maxEntries;
    this.ttlMs = ttlMs;
    this.now = now;
  }

  _isFresh(row) {
    const createdAt = new Date(row.created_at).getTime();
    return Number.isFinite(createdAt) && this.now() - createdAt <= this.ttlMs;
  }

  async prune(executor = getPool()) {
    const cutoff = new Date(this.now() - this.ttlMs);
    await executor.query('DELETE FROM operations WHERE created_at < $1', [cutoff]);
    await executor.query(
      `DELETE FROM operations WHERE id IN (
         SELECT id FROM operations
         ORDER BY created_at DESC, id DESC
         OFFSET $1
       )`,
      [this.maxEntries]
    );
  }

  async get(id, executor = getPool()) {
    const { rows } = await executor.query(
      'SELECT id, scope, fingerprint, created_at FROM operations WHERE id = $1',
      [id]
    );
    const row = rows[0];
    if (!row || !this._isFresh(row)) return undefined;
    return {
      id: row.id,
      scope: row.scope,
      fingerprint: row.fingerprint,
      createdAt: new Date(row.created_at).toISOString(),
    };
  }

  async remember({ id, scope, fingerprint }, executor = getPool()) {
    await executor.query(
      `INSERT INTO operations (id, scope, fingerprint, created_at)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (id) DO UPDATE SET
         scope = EXCLUDED.scope,
         fingerprint = EXCLUDED.fingerprint,
         created_at = EXCLUDED.created_at`,
      [id, scope, fingerprint, new Date(this.now())]
    );
    await this.prune(executor);
  }

  async importLegacy(entries, executor = getPool()) {
    for (const entry of entries) {
      if (
        !entry ||
        typeof entry.id !== 'string' ||
        typeof entry.scope !== 'string' ||
        typeof entry.fingerprint !== 'string' ||
        typeof entry.createdAt !== 'string'
      ) {
        continue;
      }
      const createdAt = new Date(entry.createdAt);
      if (Number.isNaN(createdAt.getTime())) continue;

      await executor.query(
        `INSERT INTO operations (id, scope, fingerprint, created_at)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (id) DO NOTHING`,
        [entry.id, entry.scope, entry.fingerprint, createdAt]
      );
    }
    await this.prune(executor);
  }
}

const operationStore = new OperationStore();

module.exports = { OperationStore, operationStore, fingerprintPayload };
