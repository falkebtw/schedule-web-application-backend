'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const XLSX = require('xlsx');
const { newDb } = require('pg-mem');

const DAYS = ['Панядзелак', 'Аўторак', 'Серада', 'Чацвер', 'Пятніца'];
const API_KEY = 'integration-test-api-key';
const JUNIOR_LOGIN = 'junior-test';
const JUNIOR_PASSWORD = 'junior-test-password';
const SENIOR_LOGIN = 'senior-test';
const SENIOR_PASSWORD = 'senior-test-password';
const silentLogger = { log() {}, warn() {}, error() {} };

function makeSchedule() {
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
                  subject: index === 0 ? 'Матэматыка' : '',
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

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'schedule-server-postgres-'));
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
        id: 'snapshot-before-add',
        timestamp: '2026-12-21T10:00:00.000Z',
        reason: 'Снимок перед добавлением',
      },
    ],
    null,
    2
  )
);
fs.writeFileSync(
  path.join(historyDir, 'snapshot-before-add.json'),
  JSON.stringify(original, null, 2)
);

process.env.SCHEDULE_DATA_DIR = dataDir;
process.env.API_KEY = API_KEY;
process.env.JUNIOR_USERNAME = JUNIOR_LOGIN;
process.env.JUNIOR_PASSWORD = JUNIOR_PASSWORD;
process.env.SENIOR_USERNAME = SENIOR_LOGIN;
process.env.SENIOR_PASSWORD = SENIOR_PASSWORD;
process.env.HOST = '127.0.0.1';

const memory = newDb({ autoCreateForeignKeyIndices: true });
const { Pool: MemoryPool } = memory.adapters.createPg();
const pool = new MemoryPool();

const database = require('../src/database');
database.setPoolForTests(pool);
const { runMigrations } = require('../src/migrations');
const dataStore = require('../src/dataStore');
const { app, closeDatabase } = require('../src/server');
const { seedTeachersIfEmpty } = require('../src/teacherStore');

let server;
let baseUrl;
const sessionTokens = { junior: '', senior: '' };

async function acquire(cell, actor) {
  const result = await request('/api/cell-locks', {
    method: 'POST', actor: actor || cell.program || 'senior', body: { action: 'acquire', cell },
  });
  assert.equal(result.res.status, 200, result.json.error);
  return result.json.token;
}

async function loginAs(username, password) {
  const res = await fetch(`${baseUrl}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-API-Key': API_KEY },
    body: JSON.stringify({ username, password }),
  });
  const json = await res.json();
  assert.equal(res.status, 200);
  return json.sessionToken;
}

test.before(async () => {
  await runMigrations({ logger: silentLogger, useAdvisoryLock: false });
  await dataStore.seedIfEmpty();
  await dataStore.seedJuniorIfEmpty();
  await new Promise((resolve, reject) => {
    server = app.listen(0, '127.0.0.1', resolve);
    server.on('error', reject);
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  sessionTokens.junior = await loginAs(JUNIOR_LOGIN, JUNIOR_PASSWORD);
  sessionTokens.senior = await loginAs(SENIOR_LOGIN, SENIOR_PASSWORD);
});

test.after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  await closeDatabase().catch(() => {});
  fs.rmSync(tempDir, { recursive: true, force: true });
});

async function request(
  urlPath,
  { method = 'GET', body, actor, withApiKey = true } = {}
) {
  let effectiveActor = actor;
  if (effectiveActor === undefined) {
    const requested =
      new URL(urlPath, baseUrl).searchParams.get('program') ||
      (body && typeof body === 'object' ? body.program : null);
    effectiveActor = requested === 'junior' ? 'junior' : 'senior';
  }

  const headers = {};
  if (withApiKey) headers['X-API-Key'] = API_KEY;
  if (effectiveActor && sessionTokens[effectiveActor]) {
    headers['X-Session-Token'] = sessionTokens[effectiveActor];
  }
  if (body !== undefined) headers['Content-Type'] = 'application/json';

  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch (err) {
    // У /kiosk ожидается HTML.
  }
  return { res, json, text };
}

test('Postgres API, история, operationId и /kiosk работают вместе', async () => {
  const health = await request('/api/health', { actor: null });
  assert.equal(health.res.status, 200);
  assert.equal(health.json.database, 'ok');

  const unauthorized = await request('/api/schedule', { actor: null });
  assert.equal(unauthorized.res.status, 401);

  const initial = await request('/api/schedule');
  assert.equal(initial.res.status, 200);
  assert.equal(initial.json.program, 'senior');
  assert.equal(initial.json.revision, '2');
  assert.equal(initial.json.schedule.sheets[0].classes[0].lessons.length, 1);

  const kiosk = await request('/kiosk', { actor: null });
  assert.equal(kiosk.res.status, 200);
  assert.match(kiosk.res.headers.get('content-type') || '', /^text\/html/);
  assert.match(kiosk.text, /<style>/);
  assert.match(kiosk.text, /id="sheet0"/);
  assert.match(kiosk.text, /Матэматыка/);
  assert.match(kiosk.text, /\/kiosk\/revision/);
  assert.match(kiosk.text, /initialRevision = "2"/);
  assert.equal(kiosk.res.headers.get('cache-control'), 'no-store, max-age=0');

  const revision = await request('/kiosk/revision', { actor: null });
  assert.deepEqual(revision.json, { revision: '2' });

  const juniorInitial = await request('/api/schedule?program=junior');
  assert.equal(juniorInitial.res.status, 200);
  assert.equal(juniorInitial.json.program, 'junior');
  assert.deepEqual(
    juniorInitial.json.schedule.sheets.map((sheet) => sheet.label),
    ['1 класы', '2 класы', '3 класы', '4 класы']
  );
  assert.equal(
    juniorInitial.json.schedule.sheets.reduce((sum, sheet) => sum + sheet.classes.length, 0),
    11
  );

  const juniorKiosk = await request('/kiosk?program=junior', { actor: null });
  assert.equal(juniorKiosk.res.status, 200);
  assert.match(juniorKiosk.text, /Расклад заняткаў пачатковай школы/);
  assert.match(juniorKiosk.text, /program-btn active" href="\/kiosk\?program=junior"/);
  assert.match(juniorKiosk.text, /id="junior-grade1"/);
  assert.match(juniorKiosk.text, /музыка/);
  assert.match(juniorKiosk.text, /навуч\. грамаце<br> \(навуч\./);
  assert.match(juniorKiosk.text, /table\.sched\[class\*="junior-"\] \.cell-subject/);
  assert.match(juniorKiosk.text, /initialRevision = "2"/);

  const invalidProgram = await request('/api/schedule?program=unknown');
  assert.equal(invalidProgram.res.status, 403);
  const otherProgram = await request('/api/schedule?program=junior', { actor: 'senior' });
  assert.equal(otherProgram.res.status, 403);
  const invalidKiosk = await request('/kiosk?program=unknown', { actor: null });
  assert.equal(invalidKiosk.res.status, 400);

  const addPayload = {
    program: 'senior',
    sheetId: 'sheet0',
    className: '5А',
    day: 'Аўторак',
    subject: 'Фізіка',
    room: '202',
    operationId: 'add-operation-0001',
  };
  const added = await request('/api/schedule/lesson', {
    method: 'POST',
    body: addPayload,
  });
  assert.equal(added.res.status, 200);
  assert.equal(added.json.program, 'senior');
  assert.equal(added.json.revision, '3');
  assert.equal(added.json.schedule.sheets[0].classes[0].lessons.length, 2);

  const storedCells = Number(
    (
      await pool.query(
        `SELECT COUNT(*) AS n
         FROM lesson_days ld
         JOIN sheet_days sd ON sd.id = ld.day_id
         JOIN sheets s ON s.id = sd.sheet_id
         WHERE s.program = 'senior'`
      )
    ).rows[0].n
  );
  assert.equal(storedCells, 10);

  const replay = await request('/api/schedule/lesson', {
    method: 'POST',
    body: addPayload,
  });
  assert.equal(replay.res.status, 200);
  assert.equal(replay.json.replayed, true);
  assert.equal(replay.json.revision, '3');
  assert.equal(replay.json.schedule.sheets[0].classes[0].lessons.length, 2);

  const conflicting = await request('/api/schedule/lesson', {
    method: 'POST',
    body: { ...addPayload, subject: 'Хімія' },
  });
  assert.equal(conflicting.res.status, 409);

  const updatedKiosk = await request('/kiosk', { actor: null });
  assert.match(updatedKiosk.text, /Фізіка/);
  assert.match(updatedKiosk.text, /initialRevision = "3"/);
  assert.deepEqual((await request('/kiosk/revision')).json, { revision: '3' });

  const historyBefore = await request('/api/schedule/history');
  assert.equal(historyBefore.json.length, 1);

  const deletePayload = {
    program: 'senior',
    sheetId: 'sheet0',
    className: '5А',
    lessonNumber: '2',
    operationId: 'delete-operation-0001',
  };
  const removed = await request('/api/schedule/lesson', {
    method: 'DELETE',
    body: deletePayload,
  });
  assert.equal(removed.res.status, 200);
  assert.equal(removed.json.revision, '4');
  assert.equal(removed.json.schedule.sheets[0].classes[0].lessons.length, 1);

  const deleteReplay = await request('/api/schedule/lesson', {
    method: 'DELETE',
    body: deletePayload,
  });
  assert.equal(deleteReplay.res.status, 200);
  assert.equal(deleteReplay.json.replayed, true);
  assert.equal(deleteReplay.json.revision, '4');
  const historyAfterDelete = await request('/api/schedule/history');
  assert.equal(historyAfterDelete.json.length, 2);

  const rollbackPayload = {
    program: 'senior',
    id: 'snapshot-before-add',
    operationId: 'rollback-operation-0001',
  };
  const rolledBack = await request('/api/schedule/rollback', {
    method: 'POST',
    body: rollbackPayload,
  });
  assert.equal(rolledBack.res.status, 200);
  assert.equal(rolledBack.json.revision, '5');
  assert.deepEqual(rolledBack.json.schedule, original);

  const rollbackReplay = await request('/api/schedule/rollback', {
    method: 'POST',
    body: rollbackPayload,
  });
  assert.equal(rollbackReplay.res.status, 200);
  assert.equal(rollbackReplay.json.replayed, true);
  assert.equal(rollbackReplay.json.revision, '5');

  const historyBeforeImport = await request('/api/schedule/history');
  assert.equal(historyBeforeImport.json.length, 3);

  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(
    workbook,
    XLSX.utils.aoa_to_sheet([
      ['День', '#', '5А', ''],
      ['', '', 'Прадмет', 'каб.'],
      ['Панядзелак', '1', 'Біялогія', '303'],
    ]),
    'Расклад'
  );
  const workbookBuffer = XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' });

  async function importFile(buffer, fileName, operationId, actor) {
    const form = new FormData();
    form.append(
      'file',
      new Blob([buffer], {
        type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      }),
      fileName
    );
    form.append('operationId', operationId);
    const res = await fetch(`${baseUrl}/api/schedule/import`, {
      method: 'POST',
      headers: {
        'X-API-Key': API_KEY,
        'X-Session-Token': sessionTokens[actor],
      },
      body: form,
    });
    return { res, json: await res.json() };
  }

  const imported = await importFile(
    workbookBuffer,
    'schedule.xlsx',
    'import-operation-0001',
    'senior'
  );
  assert.equal(imported.res.status, 200);
  assert.equal(imported.json.program, 'senior');
  assert.equal(imported.json.revision, '6');
  assert.equal(
    imported.json.schedule.sheets[0].classes[0].lessons[0].days[0].subject,
    'Біялогія'
  );
  const importKiosk = await request('/kiosk', { actor: null });
  assert.match(importKiosk.text, /Біялогія/);
  assert.match(importKiosk.text, /initialRevision = "6"/);

  const historyAfterImport = await request('/api/schedule/history');
  assert.equal(historyAfterImport.json.length, 4);

  const importReplay = await importFile(
    workbookBuffer,
    'schedule.xlsx',
    'import-operation-0001',
    'senior'
  );
  assert.equal(importReplay.res.status, 200);
  assert.equal(importReplay.json.replayed, true);
  assert.equal(importReplay.json.revision, '6');
  const historyAfterReplay = await request('/api/schedule/history');
  assert.equal(historyAfterReplay.json.length, 4);

  // Импорт шаблона младших классов сам определяет тип и заменяет только junior.
  const juniorBuffer = fs.readFileSync(
    path.join(__dirname, '..', 'templates', 'junior-schedule.xlsx')
  );
  const seniorBeforeJuniorImport = await request('/api/schedule?program=senior');
  const juniorImported = await importFile(
    juniorBuffer,
    'junior-schedule.xlsx',
    'import-junior-0001',
    'junior'
  );
  assert.equal(juniorImported.res.status, 200);
  assert.equal(juniorImported.json.program, 'junior');
  assert.equal(juniorImported.json.revision, '7');
  assert.deepEqual(
    juniorImported.json.schedule.sheets.map((sheet) => sheet.label),
    ['1 класы', '2 класы', '3 класы', '4 класы']
  );

  const seniorAfterJuniorImport = await request('/api/schedule?program=senior');
  assert.deepEqual(
    seniorAfterJuniorImport.json.schedule,
    seniorBeforeJuniorImport.json.schedule
  );
  assert.equal(seniorAfterJuniorImport.json.revision, '7');

  const juniorHistory = await request('/api/schedule/history?program=junior');
  assert.equal(juniorHistory.json.length, 1);
  const seniorHistory = await request('/api/schedule/history?program=senior');
  assert.equal(seniorHistory.json.length, 4);

  const juniorReplay = await importFile(
    juniorBuffer,
    'junior-schedule.xlsx',
    'import-junior-0001',
    'junior'
  );
  assert.equal(juniorReplay.res.status, 200);
  assert.equal(juniorReplay.json.replayed, true);
  assert.equal(juniorReplay.json.revision, '7');
  assert.equal((await request('/api/schedule/history?program=junior')).json.length, 1);

  const juniorEditPayload = {
    program: 'junior',
    sheetId: 'junior-grade1',
    className: '1А',
    lessonNumber: '1',
    day: 'Панядзелак',
    subject: 'музыка і спевы',
    operationId: 'junior-edit-0001',
  };
  juniorEditPayload.lockToken = await acquire({ ...juniorEditPayload, field: 'subject' });
  const juniorEdited = await request('/api/schedule/cell', {
    method: 'PATCH',
    body: juniorEditPayload,
  });
  assert.equal(juniorEdited.res.status, 200);
  assert.equal(juniorEdited.json.program, 'junior');
  assert.equal(juniorEdited.json.revision, '8');
  assert.equal(juniorEdited.json.schedule.sheets[0].classes[0].lessons[0].days[0].subject, 'музыка і спевы');

  const seniorAfterJuniorEdit = await request('/api/schedule?program=senior');
  assert.deepEqual(seniorAfterJuniorEdit.json.schedule, seniorAfterJuniorImport.json.schedule);

  const wrongProgramRollback = await request('/api/schedule/rollback', {
    method: 'POST',
    body: {
      program: 'junior',
      id: 'snapshot-before-add',
      operationId: 'wrong-program-rollback-0001',
    },
  });
  assert.equal(wrongProgramRollback.res.status, 404);

  const juniorKioskAfter = await request('/kiosk?program=junior', { actor: null });
  assert.match(juniorKioskAfter.text, /музыка і спевы/);
  assert.match(juniorKioskAfter.text, /initialRevision = "8"/);
});

test('класс можно добавить в параллель, а затем удалить целиком с возможностью отката', async () => {
  const initial = await request('/api/schedule?program=junior');
  assert.equal(initial.res.status, 200);
  const startRevision = Number(initial.json.revision);

  const wrongGrade = await request('/api/schedule/class', {
    method: 'POST',
    body: {
      program: 'junior',
      sheetId: 'junior-grade1',
      className: '5Г',
      operationId: 'class-add-wrong-grade-0001',
    },
  });
  assert.equal(wrongGrade.res.status, 400);

  const invalidName = await request('/api/schedule/class', {
    method: 'POST',
    body: {
      program: 'junior',
      sheetId: 'junior-grade1',
      className: 'не класс',
      operationId: 'class-add-invalid-name-0001',
    },
  });
  assert.equal(invalidName.res.status, 400);

  const addPayload = {
    program: 'junior',
    sheetId: 'junior-grade1',
    className: '1в',
    operationId: 'class-add-0001',
  };
  const added = await request('/api/schedule/class', {
    method: 'POST',
    body: addPayload,
  });
  assert.equal(added.res.status, 200);
  assert.equal(added.json.program, 'junior');
  assert.equal(added.json.className, '1В');
  assert.equal(Number(added.json.revision), startRevision + 1);
  const addedClass = added.json.schedule.sheets[0].classes.find((cls) => cls.name === '1В');
  assert.ok(addedClass);
  assert.deepEqual(addedClass.lessons, []);

  const duplicate = await request('/api/schedule/class', {
    method: 'POST',
    body: {
      program: 'junior',
      sheetId: 'junior-grade1',
      className: '1В',
      operationId: 'class-add-duplicate-0001',
    },
  });
  assert.equal(duplicate.res.status, 409);

  const addReplay = await request('/api/schedule/class', {
    method: 'POST',
    body: addPayload,
  });
  assert.equal(addReplay.res.status, 200);
  assert.equal(addReplay.json.replayed, true);
  assert.equal(Number(addReplay.json.revision), startRevision + 1);
  assert.equal(
    addReplay.json.schedule.sheets[0].classes.filter((cls) => cls.name === '1В').length,
    1
  );

  const addLessonToNewClass = await request('/api/schedule/lesson', {
    method: 'POST',
    body: {
      program: 'junior',
      sheetId: 'junior-grade1',
      className: '1В',
      day: 'Панядзелак',
      subject: 'матэматыка',
      room: '122',
      operationId: 'class-add-lesson-0001',
    },
  });
  assert.equal(addLessonToNewClass.res.status, 200);
  assert.equal(Number(addLessonToNewClass.json.revision), startRevision + 2);
  const classWithLesson = addLessonToNewClass.json.schedule.sheets[0].classes.find(
    (cls) => cls.name === '1В'
  );
  assert.equal(classWithLesson.lessons.length, 1);

  const kioskWithClass = await request('/kiosk?program=junior', { actor: null });
  assert.match(kioskWithClass.text, /title="1В">1В</);
  assert.ok(kioskWithClass.text.includes('id="junior-grade1"'));

  const historyBeforeDelete = await request('/api/schedule/history?program=junior');
  const deletePayload = {
    program: 'junior',
    sheetId: 'junior-grade1',
    className: '1В',
    operationId: 'class-delete-0001',
  };
  const deleted = await request('/api/schedule/class', {
    method: 'DELETE',
    body: deletePayload,
  });
  assert.equal(deleted.res.status, 200);
  assert.equal(Number(deleted.json.revision), startRevision + 3);
  assert.equal(
    deleted.json.schedule.sheets[0].classes.some((cls) => cls.name === '1В'),
    false
  );

  const historyAfterDelete = await request('/api/schedule/history?program=junior');
  assert.equal(historyAfterDelete.json.length, historyBeforeDelete.json.length + 1);
  assert.match(historyAfterDelete.json[0].reason, /Удаление класса «1В»/);

  const deleteReplay = await request('/api/schedule/class', {
    method: 'DELETE',
    body: deletePayload,
  });
  assert.equal(deleteReplay.res.status, 200);
  assert.equal(deleteReplay.json.replayed, true);
  assert.equal(Number(deleteReplay.json.revision), startRevision + 3);
  assert.equal(
    deleteReplay.json.schedule.sheets[0].classes.some((cls) => cls.name === '1В'),
    false
  );
  assert.equal((await request('/api/schedule/history?program=junior')).json.length, historyAfterDelete.json.length);

  const rollback = await request('/api/schedule/rollback', {
    method: 'POST',
    body: {
      program: 'junior',
      id: historyAfterDelete.json[0].id,
      operationId: 'class-delete-rollback-0001',
    },
  });
  assert.equal(rollback.res.status, 200);
  assert.equal(Number(rollback.json.revision), startRevision + 4);
  const restoredClass = rollback.json.schedule.sheets[0].classes.find((cls) => cls.name === '1В');
  assert.ok(restoredClass);
  assert.equal(restoredClass.lessons.length, 1);
  assert.equal(restoredClass.lessons[0].days[0].subject, 'матэматыка');

  const deleteAgain = await request('/api/schedule/class', {
    method: 'DELETE',
    body: {
      ...deletePayload,
      operationId: 'class-delete-again-0001',
    },
  });
  assert.equal(deleteAgain.res.status, 200);
  assert.equal(
    deleteAgain.json.schedule.sheets[0].classes.some((cls) => cls.name === '1В'),
    false
  );
});

test('ненужный снимок истории можно удалить, не меняя расписание', async () => {
  const scheduleBefore = await request('/api/schedule?program=junior');
  const historyBefore = await request('/api/schedule/history?program=junior');
  assert.ok(historyBefore.json.length > 0);

  const victim = historyBefore.json[0];
  const payload = {
    program: 'junior',
    id: victim.id,
    operationId: 'delete-history-0001',
  };
  const deleted = await request('/api/schedule/history', {
    method: 'DELETE',
    body: payload,
  });
  assert.equal(deleted.res.status, 200);
  assert.equal(deleted.json.id, victim.id);
  assert.equal(deleted.json.program, 'junior');

  const historyAfter = await request('/api/schedule/history?program=junior');
  assert.equal(historyAfter.json.length, historyBefore.json.length - 1);
  assert.equal(historyAfter.json.some((entry) => entry.id === victim.id), false);

  const scheduleAfter = await request('/api/schedule?program=junior');
  assert.deepEqual(scheduleAfter.json.schedule, scheduleBefore.json.schedule);
  assert.equal(scheduleAfter.json.revision, scheduleBefore.json.revision);

  const replay = await request('/api/schedule/history', {
    method: 'DELETE',
    body: payload,
  });
  assert.equal(replay.res.status, 200);
  assert.equal(replay.json.replayed, true);
  assert.equal(replay.json.id, victim.id);

  const rollbackDeleted = await request('/api/schedule/rollback', {
    method: 'POST',
    body: {
      program: 'junior',
      id: victim.id,
      operationId: 'rollback-deleted-history-0001',
    },
  });
  assert.equal(rollbackDeleted.res.status, 404);

  const remaining = await request('/api/schedule/history?program=junior');
  assert.ok(remaining.json.length > 0);
  const wrongProgram = await request('/api/schedule/history', {
    method: 'DELETE',
    body: {
      program: 'senior',
      id: remaining.json[0].id,
      operationId: 'delete-history-wrong-program-0001',
    },
  });
  assert.equal(wrongProgram.res.status, 404);

  const missing = await request('/api/schedule/history', {
    method: 'DELETE',
    body: {
      program: 'junior',
      id: 'no-such-snapshot',
      operationId: 'delete-history-missing-0001',
    },
  });
  assert.equal(missing.res.status, 404);
});

test('вход разделяет два пользователя, API-ключ обязателен', async () => {
  const noApiKey = await request('/api/schedule', { actor: null, withApiKey: false });
  assert.equal(noApiKey.res.status, 401);
  const noSession = await request('/api/schedule', { actor: null });
  assert.equal(noSession.res.status, 401);

  const wrongLogin = await fetch(`${baseUrl}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-API-Key': API_KEY },
    body: JSON.stringify({ username: JUNIOR_LOGIN, password: 'wrong-password' }),
  });
  assert.equal(wrongLogin.status, 401);
  const wrongApiKey = await fetch(`${baseUrl}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-API-Key': 'wrong-api-key' },
    body: JSON.stringify({ username: JUNIOR_LOGIN, password: JUNIOR_PASSWORD }),
  });
  assert.equal(wrongApiKey.status, 401);

  const juniorSession = await request('/api/session', { actor: 'junior' });
  assert.equal(juniorSession.res.status, 200);
  assert.equal(juniorSession.json.username, JUNIOR_LOGIN);
  assert.equal(juniorSession.json.program, 'junior');
  const seniorSession = await request('/api/session', { actor: 'senior' });
  assert.equal(seniorSession.json.program, 'senior');

  const crossRead = await request('/api/schedule?program=senior', { actor: 'junior' });
  assert.equal(crossRead.res.status, 403);
  const crossWrite = await request('/api/schedule/cell', {
    method: 'PATCH',
    actor: 'junior',
    body: {
      program: 'senior',
      sheetId: 'sheet0',
      className: '5А',
      lessonNumber: '1',
      day: 'Панядзелак',
      subject: 'Запрещённое изменение',
      operationId: 'auth-cross-write-0001',
    },
  });
  assert.equal(crossWrite.res.status, 403);
});

test('расписание учителей: импорт шаблона, роли, правки ячеек и управление учителями', async () => {
  const seeded = await seedTeachersIfEmpty();
  assert.equal(seeded.seeded, true);
  assert.equal((await seedTeachersIfEmpty()).seeded, false);

  const initial = await request('/api/teachers', { actor: 'junior' });
  assert.equal(initial.res.status, 200);
  assert.deepEqual(
    initial.json.days.map((day) => [day.name, day.lessonCount]),
    [
      ['Панядзелак', 7],
      ['Аўторак', 7],
      ['Серада', 7],
      ['Чацвер', 6],
      ['Пятніца', 7],
    ]
  );
  assert.equal(initial.json.teachers.length, 36);
  assert.equal(initial.json.teachers[0].name, 'Агінская Н.М.');
  assert.equal(
    initial.json.teachers.reduce((sum, teacher) => sum + teacher.cells.length, 0),
    731
  );
  assert.equal(
    initial.json.teachers[0].cells.find((cell) => cell.dayIndex === 3 && cell.lessonNumber === 4)
      .className,
    '10'
  );

  const teacherKiosk = await request('/kiosk/teachers', { actor: null });
  assert.equal(teacherKiosk.res.status, 200);
  assert.match(teacherKiosk.text, /Расклад заняткаў настаўнікаў/);
  assert.match(teacherKiosk.text, /program-btn active" href="\/kiosk\/teachers"/);
  assert.match(teacherKiosk.text, /<table class="sched teachers">/);
  assert.match(teacherKiosk.text, /table\.sched\.teachers/);
  assert.match(teacherKiosk.text, /Агінская Н\.М\./);
  assert.match(teacherKiosk.text, /initialRevision = "/);
  assert.equal((teacherKiosk.text.match(/class="teacher-name"/g) || []).length, 36);
  assert.equal((await request('/api/teachers', { actor: null })).res.status, 401);

  const beforeAdd = await request('/api/teachers', { actor: 'senior' });
  const addPayload = {
    name: 'Тэставы Настаўнік',
    operationId: 'teacher-add-0001',
  };
  const added = await request('/api/teachers', {
    method: 'POST',
    actor: 'junior',
    body: addPayload,
  });
  assert.equal(added.res.status, 200);
  assert.equal(added.json.teachers.length, 37);
  assert.ok(added.json.teachers.some((teacher) => teacher.name === 'Тэставы Настаўнік'));
  const addedTeacher = added.json.teachers.find((teacher) => teacher.name === 'Тэставы Настаўнік');
  assert.deepEqual(addedTeacher.cells, []);
  assert.equal(Number(added.json.revision), Number(beforeAdd.json.revision) + 1);

  const duplicate = await request('/api/teachers', {
    method: 'POST',
    body: { name: 'тэставы настаўнік', operationId: 'teacher-add-duplicate-0001' },
  });
  assert.equal(duplicate.res.status, 409);
  const addReplay = await request('/api/teachers', {
    method: 'POST',
    actor: 'junior',
    body: addPayload,
  });
  assert.equal(addReplay.res.status, 200);
  assert.equal(addReplay.json.replayed, true);
  assert.equal(addReplay.json.teachers.length, 37);

  const cellPayload = {
    teacherId: addedTeacher.id,
    dayIndex: 0,
    lessonNumber: 1,
    className: '5а',
    operationId: 'teacher-cell-set-0001',
  };
  const target = { ...cellPayload, field: 'teacher' };
  cellPayload.lockToken = await acquire(target);
  const cellSaved = await request('/api/teachers/cell', {
    method: 'PATCH',
    actor: 'senior',
    body: cellPayload,
  });
  assert.equal(cellSaved.res.status, 200);
  const patchedTeacher = cellSaved.json.teachers.find((teacher) => teacher.id === addedTeacher.id);
  assert.deepEqual(patchedTeacher.cells, [{ dayIndex: 0, lessonNumber: 1, className: '5А' }]);

  const invalidCell = await request('/api/teachers/cell', {
    method: 'PATCH',
    body: {
      teacherId: addedTeacher.id,
      dayIndex: 3,
      lessonNumber: 7,
      className: '6А',
      operationId: 'teacher-cell-invalid-0001',
    },
  });
  assert.equal(invalidCell.res.status, 400);

  const clearedCell = await request('/api/teachers/cell', {
    method: 'PATCH',
    actor: 'senior',
    body: { ...cellPayload, lockToken: await acquire(target), className: '', operationId: 'teacher-cell-clear-0001' },
  });
  assert.equal(clearedCell.res.status, 200);
  assert.deepEqual(
    clearedCell.json.teachers.find((teacher) => teacher.id === addedTeacher.id).cells,
    []
  );

  const cellReplay = await request('/api/teachers/cell', {
    method: 'PATCH',
    actor: 'senior',
    body: cellPayload,
  });
  assert.equal(cellReplay.res.status, 200);
  assert.equal(cellReplay.json.replayed, true);
  assert.deepEqual(
    cellReplay.json.teachers.find((teacher) => teacher.id === addedTeacher.id).cells,
    []
  );

  const cellSetAgain = await request('/api/teachers/cell', {
    method: 'PATCH',
    actor: 'senior',
    body: { ...cellPayload, lockToken: await acquire(target), operationId: 'teacher-cell-set-0002' },
  });
  assert.equal(cellSetAgain.res.status, 200);
  assert.deepEqual(
    cellSetAgain.json.teachers.find((teacher) => teacher.id === addedTeacher.id).cells,
    [{ dayIndex: 0, lessonNumber: 1, className: '5А' }]
  );

  const deletePayload = {
    teacherId: addedTeacher.id,
    operationId: 'teacher-delete-0001',
  };
  const deleted = await request('/api/teachers', {
    method: 'DELETE',
    actor: 'junior',
    body: deletePayload,
  });
  assert.equal(deleted.res.status, 200);
  assert.equal(deleted.json.teachers.length, 36);
  assert.equal(deleted.json.teachers.some((teacher) => teacher.id === addedTeacher.id), false);

  const deleteReplay = await request('/api/teachers', {
    method: 'DELETE',
    actor: 'junior',
    body: deletePayload,
  });
  assert.equal(deleteReplay.res.status, 200);
  assert.equal(deleteReplay.json.replayed, true);
  const deleteAgain = await request('/api/teachers', {
    method: 'DELETE',
    body: { teacherId: addedTeacher.id, operationId: 'teacher-delete-again-0001' },
  });
  assert.equal(deleteAgain.res.status, 404);

  const kioskAfterDelete = await request('/kiosk/teachers', { actor: null });
  assert.equal(kioskAfterDelete.text.includes('Тэставы Настаўнік'), false);
  assert.equal((kioskAfterDelete.text.match(/class="teacher-name"/g) || []).length, 36);
});

test('импорт нового старшего Excel по API собирает классы с нескольких листов', async () => {
  const buffer = fs.readFileSync(
    path.join(__dirname, '..', 'templates', 'senior-schedule.xlsx')
  );
  const juniorBefore = await request('/api/schedule?program=junior', { actor: 'junior' });
  const seniorBefore = await request('/api/schedule', { actor: 'senior' });

  async function sendImport() {
    const form = new FormData();
    form.append(
      'file',
      new Blob([buffer], {
        type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      }),
      'senior-schedule.xlsx'
    );
    form.append('operationId', 'senior-multisheet-import-0001');
    const res = await fetch(`${baseUrl}/api/schedule/import`, {
      method: 'POST',
      headers: {
        'X-API-Key': API_KEY,
        'X-Session-Token': sessionTokens.senior,
      },
      body: form,
    });
    return { res, json: await res.json() };
  }

  const imported = await sendImport();
  assert.equal(imported.res.status, 200);
  assert.equal(imported.json.program, 'senior');
  assert.ok(Number(imported.json.revision) > Number(seniorBefore.json.revision));
  assert.deepEqual(
    imported.json.schedule.sheets.map((sheet) => sheet.label),
    ['5 класы', '6 класы', '7 класы', '8 класы', '9 класы', '10-11 класы']
  );
  assert.deepEqual(
    imported.json.schedule.sheets.map((sheet) => sheet.classes.map((cls) => cls.name)),
    [
      ['5А', '5Б', '5В'],
      ['6А', '6Б', '6В'],
      ['7А', '7Б', '7В'],
      ['8А', '8Б', '8В', '8Г'],
      ['9А', '9Б', '9В'],
      ['10', '11А', '11Б'],
    ]
  );
  assert.equal(
    imported.json.schedule.sheets
      .flatMap((sheet) => sheet.classes)
      .reduce((sum, cls) => sum + cls.lessons.length, 0),
    133
  );
  assert.equal(
    imported.json.schedule.sheets
      .flatMap((sheet) => sheet.classes)
      .filter((cls) => cls.lessons.length === 7).length,
    19
  );
  const class9v = imported.json.schedule.sheets
    .find((sheet) => sheet.id === 'sheet4')
    .classes.find((cls) => cls.name === '9В');
  assert.deepEqual(class9v.lessons[0].days[0], {
    day: 'Панядзелак',
    subject: 'біялогія',
    room: '11',
  });
  const class11b = imported.json.schedule.sheets
    .find((sheet) => sheet.id === 'sheet5')
    .classes.find((cls) => cls.name === '11Б');
  assert.deepEqual(class11b.lessons[0].days[0], {
    day: 'Панядзелак',
    subject: 'хімія',
    room: '213',
  });

  const replay = await sendImport();
  assert.equal(replay.res.status, 200);
  assert.equal(replay.json.replayed, true);
  assert.equal(replay.json.schedule.sheets[0].classes.length, 3);

  const juniorAfter = await request('/api/schedule?program=junior', { actor: 'junior' });
  assert.deepEqual(juniorAfter.json.schedule, juniorBefore.json.schedule);

  const kiosk = await request('/kiosk?program=senior', { actor: null });
  assert.equal(kiosk.res.status, 200);
  assert.match(kiosk.text, /9В/);
  assert.match(kiosk.text, /10-11 класы/);
});

function lockAction(action, params, actor = 'senior') {
  return request('/api/cell-locks', { method: 'POST', actor, body: { action, ...params } });
}

test('Одна блокировка на поле, защита от удаления, импорта и отката', async () => {
  const program = 'junior';
  const cell = { program, sheetId: 'junior-grade1', className: '1А', lessonNumber: '1',
    day: 'Панядзелак', field: 'subject' };
  const before = await dataStore.getScheduleSnapshot(program);
  assert.equal((await lockAction('acquire', { cell })).res.status, 403);
  const token = await acquire(cell);
  const room = await acquire({ ...cell, field: 'room' });
  assert.equal((await lockAction('acquire', { cell }, program)).res.status, 409);
  const listed = await request('/api/cell-locks', { actor: program });
  assert.equal(listed.json.length, 2);
  assert.equal(listed.text.includes(token), false);
  assert.deepEqual((await request('/api/cell-locks')).json, []);
  for (const type of ['class', 'lesson']) {
    const result = await request('/api/schedule/' + type, { method: 'DELETE', body: cell });
    assert.equal(result.res.status, 409);
  }
  await assert.rejects(dataStore.importSchedule(program, before.schedule), { status: 409 });
  await assert.rejects(dataStore.rollbackTo(program, 'any'), { status: 409 });
  for (const lockToken of [undefined, room]) {
    const result = await request('/api/schedule/cell', {
      method: 'PATCH', body: { ...cell, subject: 'conflict', lockToken },
    });
    assert.equal(result.res.status, 409);
  }
  assert.deepEqual(await dataStore.getScheduleSnapshot(program), before);
  await lockAction('release', { token }, program);
  await lockAction('release', { token: room }, program);
  assert.deepEqual((await request('/api/cell-locks', { actor: program })).json, []);
});

test('Блокировка учителя общая для ролей, устаревший токен не влияет на новую правку', async () => {
  const teacherId = (await request('/api/teachers')).json.teachers[0].id;
  const cell = { field: 'teacher', teacherId, dayIndex: 0, lessonNumber: 1 };
  const token = await acquire(cell);
  assert.equal((await lockAction('renew', { token })).res.status, 200);
  assert.equal((await lockAction('renew', { token }, 'junior')).res.status, 409);
  const patch = actor => request('/api/teachers/cell', {
    method: 'PATCH', actor, body: { ...cell, className: '', lockToken: token },
  });
  assert.equal((await patch('junior')).res.status, 409);
  assert.equal((await request('/api/teachers', { method: 'DELETE', body: { teacherId } })).res.status, 409);
  assert.equal((await lockAction('acquire', { cell }, 'junior')).res.status, 409);
  await pool.query('UPDATE cell_locks SET expires_at=0 WHERE token=$1', [token]);
  assert.equal((await lockAction('renew', { token })).res.status, 409);
  const next = await acquire(cell, 'junior');
  await lockAction('release', { token });
  assert.equal((await patch('senior')).res.status, 409);
  assert.equal((await lockAction('renew', { token: next }, 'junior')).res.status, 200);
  await lockAction('release', { token: next }, 'junior');
});
