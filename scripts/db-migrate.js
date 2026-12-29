'use strict';

require('dotenv').config();

const { runMigrations } = require('../src/migrations');
const { closeDatabase } = require('../src/database');

(async () => {
  try {
    await runMigrations();
    console.log('[db] схема PostgreSQL актуальна');
  } catch (err) {
    console.error(`[db] миграция не выполнена: ${err.message}`);
    process.exitCode = 1;
  } finally {
    await closeDatabase().catch((err) => {
      console.error(`[db] не удалось закрыть пул: ${err.message}`);
    });
  }
})();
