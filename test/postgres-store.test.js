'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { newDb } = require('pg-mem');

const DAYS = ['Панядзелак', 'Аўторак', 'Серада', 'Чацвер', 'Пятніца'];
const silentLogger = { log() {}, warn() {}, error() {} };

function makeSchedule(subject = 'Матэматыка') {
  return {
    sheets: [
      {
        id: 'sheet0',
        label: '5 класы',
        days: DAYS,
        classes: [
          {
            name: '5А',
            lessons: [
              {
                number: '1',
                days: DAYS.map((day, index) => ({
                  day,
                  subject: index === 0 ? subject : '',
                  room: index === 0 ? '101' : '',
                })),
              },
            ],
          },
        ],
      },
    ],
  };
}

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'schedule-postgres-store-'));
const dataDir = path.join(tempDir, 'data');
const historyDir = path.join(dataDir, 'history');
fs.mkdirSync(historyDir, { recursive: true });

const original = makeSchedule();
fs.writeFileSync(path.join(dataDir, 'schedule.json'), JSON.stringify(original, null, 2));
fs.writeFileSync(
  path.join(historyDir, 'manifest.json'),
  JSON.stringify(
    [
      {
        id: 'legacy-new-0001',
        timestamp: '2026-12-20T10:00:00.000Z',
        reason: 'Снимок перед импортом',
      },
      {
        id: 'legacy-old-0001',
        timestamp: '2026-12-19T10:00:00.000Z',
        reason: 'Снимок перед удалением',
      },
    ],
    null,
    2
  )
);
fs.writeFileSync(
  path.join(historyDir, 'legacy-new-0001.json'),
  JSON.stringify(makeSchedule('Старая'), null, 2)
);
fs.writeFileSync(
  path.join(historyDir, 'legacy-old-0001.json'),
  JSON.stringify(original, null, 2)
);
fs.writeFileSync(
  path.join(dataDir, 'operations.json'),
  JSON.stringify([
    {
      id: 'legacy-op-0001',
      scope: 'legacy',
      fingerprint: 'legacy-fingerprint',
      createdAt: new Date().toISOString(),
    },
  ])
);

process.env.SCHEDULE_DATA_DIR = dataDir;

const memory = newDb({ autoCreateForeignKeyIndices: true });
const { Pool: MemoryPool } = memory.adapters.createPg();
const pool = new MemoryPool();

const database = require('../src/database');
database.setPoolForTests(pool);
const { runMigrations } = require('../src/migrations');
const dataStore = require('../src/dataStore');
const { operationStore } = require('../src/operationStore');

test.before(async () => {
  await runMigrations({ logger: silentLogger, useAdvisoryLock: false });
  await dataStore.seedIfEmpty();
  await dataStore.seedJuniorIfEmpty();
});

test.after(async () => {
  await database.closeDatabase().catch(() => {});
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test('миграция и сидирование создают PostgreSQL-схему и переносят старые данные', async () => {
  assert.deepEqual(await dataStore.loadSchedule('senior'), original);
  assert.equal(await dataStore.getRevision(), '2');

  const junior = await dataStore.loadSchedule('junior');
  assert.equal(junior.sheets.length, 4);
  assert.equal(
    junior.sheets.reduce((sum, sheet) => sum + sheet.classes.length, 0),
    11
  );
  assert.deepEqual(junior.sheets.map((sheet) => sheet.label), [
    '1 класы',
    '2 класы',
    '3 класы',
    '4 класы',
  ]);

  const count = async (table) =>
    Number((await pool.query(`SELECT COUNT(*) AS n FROM ${table}`)).rows[0].n);
  assert.equal(await count('sheets'), 5);
  assert.equal(await count('classes'), 12);
  assert.equal(await count('lessons'), 56);
  assert.equal(await count('lesson_days'), 280);
  assert.equal(await count('history'), 2);
  assert.equal(await count('operations'), 1);

  const cell = (
    await pool.query(
      `SELECT ld.subject, ld.room
       FROM lesson_days ld
       JOIN sheet_days sd ON sd.id = ld.day_id
       JOIN sheets s ON s.id = sd.sheet_id
       WHERE sd.position = 0 AND s.program = 'senior'`
    )
  ).rows[0];
  assert.deepEqual({ subject: cell.subject, room: cell.room }, {
    subject: 'Матэматыка',
    room: '101',
  });

  const history = await dataStore.listHistory();
  assert.deepEqual(history.map((entry) => entry.id), [
    'legacy-new-0001',
    'legacy-old-0001',
  ]);
  assert.equal((await operationStore.get('legacy-op-0001')).fingerprint, 'legacy-fingerprint');

  const seededAgain = await dataStore.seedIfEmpty();
  assert.equal(seededAgain.seeded, false);
  assert.equal(seededAgain.revision, '2');

  const juniorAgain = await dataStore.seedJuniorIfEmpty();
  assert.equal(juniorAgain.seeded, false);
  assert.equal(juniorAgain.revision, '2');
});

test('изменение, снимок, ревизия и operationId выполняются одной транзакцией', async () => {
  const changed = structuredClone(original);
  changed.sheets[0].classes[0].lessons[0].days[0].subject = 'Фізіка';

  const saved = await dataStore.withScheduleWrite(
    'senior',
    (schedule) => {
      schedule.sheets[0].classes[0].lessons[0].days[0].subject = 'Фізіка';
    },
    {
      snapshotReason: 'Тестовая правка',
      operation: { id: 'test-op-0001', scope: 'test', fingerprint: 'fp-1' },
    }
  );
  assert.equal(saved.revision, '3');
  assert.deepEqual(await dataStore.loadSchedule(), changed);
  assert.equal((await operationStore.get('test-op-0001')).scope, 'test');
  assert.equal((await dataStore.listHistory()).length, 3);
  assert.equal((await dataStore.listHistory())[0].reason, 'Тестовая правка');

  // Ошибка после изменения объекта в памяти должна откатить транзакцию:
  // ни новых данных, ни снимка, ни ревизии, ни operationId.
  await assert.rejects(
    dataStore.withScheduleWrite(
      'senior',
      (schedule) => {
        schedule.sheets[0].classes[0].lessons[0].days[0].subject = 'Хімія';
        throw new Error('Искусственная ошибка');
      },
      {
        snapshotReason: 'Не должна сохраниться',
        operation: { id: 'broken-op-0001', scope: 'test', fingerprint: 'fp-2' },
      }
    ),
    /Искусственная ошибка/
  );
  assert.equal(await dataStore.getRevision(), '3');
  assert.deepEqual(await dataStore.loadSchedule(), changed);
  assert.equal((await dataStore.listHistory()).length, 3);
  assert.equal(await operationStore.get('broken-op-0001'), undefined);

  const rolledBack = await dataStore.rollbackTo('senior', 'legacy-old-0001', {
    operation: { id: 'rollback-op-0001', scope: 'test', fingerprint: 'fp-3' },
  });
  assert.equal(rolledBack.revision, '4');
  assert.deepEqual(rolledBack.schedule, original);
  assert.deepEqual(await dataStore.loadSchedule(), original);
  assert.equal((await operationStore.get('rollback-op-0001')).scope, 'test');
  assert.match((await dataStore.listHistory())[0].reason, /^Откат к версии от /);
  assert.equal((await dataStore.listHistory()).length, 4);
});
