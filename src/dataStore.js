'use strict';

const locks = require('./cellLocks');

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { getPool, withTransaction } = require('./database');
const { operationStore } = require('./operationStore');
const { assertValidSchedule, validateSchedule } = require('./scheduleSchema');
const { PROGRAM_IDS, DEFAULT_PROGRAM } = require('./programs');
const { parseJuniorScheduleXlsx } = require('./parseXlsx');
const {
  DATA_DIR,
  LEGACY_SCHEDULE_PATH,
  LEGACY_HISTORY_DIR,
  LEGACY_MANIFEST_PATH,
  LEGACY_OPERATIONS_PATH,
  JUNIOR_TEMPLATE_PATH,
} = require('./paths');

const MAX_HISTORY = 20;

function nowIso() {
  return new Date().toISOString();
}

function assertProgram(program) {
  if (!PROGRAM_IDS.includes(program)) {
    throw new Error(`Неизвестный тип расписания: ${program}`);
  }
  return program;
}

function readLegacySchedule() {
  if (!fs.existsSync(LEGACY_SCHEDULE_PATH)) return null;
  const schedule = JSON.parse(fs.readFileSync(LEGACY_SCHEDULE_PATH, 'utf-8'));
  assertValidSchedule(schedule);
  return schedule;
}

function readLegacyHistory() {
  if (!fs.existsSync(LEGACY_MANIFEST_PATH)) return [];

  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(LEGACY_MANIFEST_PATH, 'utf-8'));
    if (!Array.isArray(manifest)) throw new Error('manifest.json должен содержать массив');
  } catch (err) {
    console.warn(`[db] старая история не перенесена: ${err.message}`);
    return [];
  }

  const historyRoot = path.resolve(LEGACY_HISTORY_DIR) + path.sep;
  const result = [];
  for (const entry of manifest) {
    if (
      !entry ||
      typeof entry.id !== 'string' ||
      typeof entry.timestamp !== 'string' ||
      typeof entry.reason !== 'string'
    ) {
      console.warn('[db] старая история: пропущена запись неверного формата');
      continue;
    }

    const snapshotPath = path.resolve(LEGACY_HISTORY_DIR, `${entry.id}.json`);
    if (!snapshotPath.startsWith(historyRoot) || !fs.existsSync(snapshotPath)) {
      console.warn(`[db] старая история: не найден снимок ${entry.id}`);
      continue;
    }

    try {
      const schedule = JSON.parse(fs.readFileSync(snapshotPath, 'utf-8'));
      const { error } = validateSchedule(schedule);
      if (error) {
        console.warn(`[db] старая история: снимок ${entry.id} пропущен: ${error}`);
        continue;
      }
      result.push({
        id: entry.id,
        timestamp: entry.timestamp,
        reason: entry.reason,
        snapshotJson: JSON.stringify(schedule),
      });
    } catch (err) {
      console.warn(`[db] старая история: снимок ${entry.id} пропущен: ${err.message}`);
    }
  }
  return result;
}

function readLegacyOperations() {
  if (!fs.existsSync(LEGACY_OPERATIONS_PATH)) return [];
  try {
    const entries = JSON.parse(fs.readFileSync(LEGACY_OPERATIONS_PATH, 'utf-8'));
    return Array.isArray(entries) ? entries : [];
  } catch (err) {
    console.warn(`[db] старый журнал операций не перенесён: ${err.message}`);
    return [];
  }
}

// ---------------------------------------------------------------------------
// Чтение и запись нормализованного расписания
// ---------------------------------------------------------------------------

async function readScheduleFrom(client, program) {
  assertProgram(program);
  const sheetRows = (
    await client.query('SELECT id, label FROM sheets WHERE program = $1 ORDER BY position', [
      program,
    ])
  ).rows;
  const dayRows = (
    await client.query(
      `SELECT sd.id, sd.sheet_id, sd.name
       FROM sheet_days sd
       JOIN sheets s ON s.id = sd.sheet_id
       WHERE s.program = $1
       ORDER BY sd.sheet_id, sd.position`,
      [program]
    )
  ).rows;
  const classRows = (
    await client.query(
      `SELECT c.id, c.sheet_id, c.name
       FROM classes c
       JOIN sheets s ON s.id = c.sheet_id
       WHERE s.program = $1
       ORDER BY c.sheet_id, c.position`,
      [program]
    )
  ).rows;
  const lessonRows = (
    await client.query(
      `SELECT l.id, l.class_id, l.number
       FROM lessons l
       JOIN classes c ON c.id = l.class_id
       JOIN sheets s ON s.id = c.sheet_id
       WHERE s.program = $1
       ORDER BY l.class_id, l.position`,
      [program]
    )
  ).rows;
  const lessonDayRows = (
    await client.query(
      `SELECT ld.lesson_id, ld.day_id, ld.subject, ld.room
       FROM lesson_days ld
       JOIN sheet_days sd ON sd.id = ld.day_id
       JOIN sheets s ON s.id = sd.sheet_id
       WHERE s.program = $1
       ORDER BY ld.lesson_id, sd.position`
      ,
      [program]
    )
  ).rows;

  const daysBySheet = new Map();
  for (const row of dayRows) {
    if (!daysBySheet.has(row.sheet_id)) daysBySheet.set(row.sheet_id, []);
    daysBySheet.get(row.sheet_id).push(row);
  }

  const classesBySheet = new Map();
  for (const row of classRows) {
    if (!classesBySheet.has(row.sheet_id)) classesBySheet.set(row.sheet_id, []);
    classesBySheet.get(row.sheet_id).push(row);
  }

  const lessonsByClass = new Map();
  for (const row of lessonRows) {
    if (!lessonsByClass.has(row.class_id)) lessonsByClass.set(row.class_id, []);
    lessonsByClass.get(row.class_id).push(row);
  }

  const cellsByLesson = new Map();
  for (const row of lessonDayRows) {
    if (!cellsByLesson.has(row.lesson_id)) cellsByLesson.set(row.lesson_id, new Map());
    cellsByLesson.get(row.lesson_id).set(row.day_id, row);
  }

  const sheets = sheetRows.map((sheetRow) => {
    const sheetDays = daysBySheet.get(sheetRow.id) || [];
    const classes = (classesBySheet.get(sheetRow.id) || []).map((classRow) => {
      const lessons = (lessonsByClass.get(classRow.id) || []).map((lessonRow) => {
        const cells = cellsByLesson.get(lessonRow.id) || new Map();
        return {
          number: lessonRow.number,
          days: sheetDays.map((day) => {
            const cell = cells.get(day.id);
            return {
              day: day.name,
              subject: cell ? cell.subject : '',
              room: cell ? cell.room : '',
            };
          }),
        };
      });
      return { name: classRow.name, lessons };
    });

    return {
      id: sheetRow.id,
      label: sheetRow.label,
      days: sheetDays.map((day) => day.name),
      classes,
    };
  });

  const schedule = { sheets };
  assertValidSchedule(schedule);
  return schedule;
}

async function loadSchedule(program = DEFAULT_PROGRAM, client) {
  assertProgram(program);
  if (client) return readScheduleFrom(client, program);
  return withTransaction((transactionClient) => readScheduleFrom(transactionClient, program), {
    isolation: 'REPEATABLE READ',
    readOnly: true,
  });
}

// Расписание и ревизия читаются в одном снимке транзакции, чтобы ответ API
// не смешал состояние до и после чужой записи.
async function getScheduleSnapshot(program = DEFAULT_PROGRAM) {
  assertProgram(program);
  return withTransaction(
    async (client) => ({
      program,
      schedule: await readScheduleFrom(client, program),
      revision: await getRevision(client),
    }),
    { isolation: 'REPEATABLE READ', readOnly: true }
  );
}

async function replaceSchedule(client, program, schedule) {
  assertProgram(program);
  assertValidSchedule(schedule);

  // ON DELETE CASCADE удаляет дни, классы, уроки и ячейки старого расписания.
  await client.query('DELETE FROM sheets WHERE program = $1', [program]);

  const cellRows = [];

  for (const [sheetIndex, sheet] of schedule.sheets.entries()) {
    await client.query(
      'INSERT INTO sheets (id, label, program, position) VALUES ($1, $2, $3, $4)',
      [sheet.id, sheet.label, program, sheetIndex]
    );

    const dayIds = [];
    for (const [dayIndex, day] of sheet.days.entries()) {
      const result = await client.query(
        'INSERT INTO sheet_days (sheet_id, position, name) VALUES ($1, $2, $3) RETURNING id',
        [sheet.id, dayIndex, day]
      );
      dayIds.push(result.rows[0].id);
    }

    for (const [classIndex, cls] of sheet.classes.entries()) {
      const classResult = await client.query(
        'INSERT INTO classes (sheet_id, name, position) VALUES ($1, $2, $3) RETURNING id',
        [sheet.id, cls.name, classIndex]
      );
      const classId = classResult.rows[0].id;

      for (const [lessonIndex, lesson] of cls.lessons.entries()) {
        const lessonResult = await client.query(
          'INSERT INTO lessons (class_id, number, position) VALUES ($1, $2, $3) RETURNING id',
          [classId, String(lesson.number), lessonIndex]
        );
        const lessonId = lessonResult.rows[0].id;

        lesson.days.forEach((entry, dayIndex) => {
          cellRows.push([
            lessonId,
            dayIds[dayIndex],
            String(entry.subject),
            String(entry.room),
          ]);
        });
      }
    }
  }

  // Одна вставка на все ячейки: 650 ячеек — это 2600 параметров, что ниже
  // лимита PostgreSQL в 65535 параметров.
  if (cellRows.length > 0) {
    const placeholders = [];
    const params = [];
    let parameterIndex = 1;
    for (const row of cellRows) {
      placeholders.push(
        `($${parameterIndex++}, $${parameterIndex++}, $${parameterIndex++}, $${parameterIndex++})`
      );
      params.push(...row);
    }
    await client.query(
      `INSERT INTO lesson_days (lesson_id, day_id, subject, room)
       VALUES ${placeholders.join(', ')}`,
      params
    );
  }
}

async function getRevision(executor = getPool()) {
  const { rows } = await executor.query(
    "SELECT value FROM meta WHERE key = 'revision'"
  );
  if (!rows[0]) throw new Error('В базе отсутствует ревизия расписания');
  return String(rows[0].value);
}

async function bumpRevision(client) {
  const row = (
    await client.query("SELECT value FROM meta WHERE key = 'revision' FOR UPDATE")
  ).rows[0];
  if (!row) throw new Error('В базе отсутствует ревизия расписания');

  const next = (BigInt(row.value) + 1n).toString();
  await client.query("UPDATE meta SET value = $1 WHERE key = 'revision'", [next]);
  return next;
}

// ---------------------------------------------------------------------------
// История
// ---------------------------------------------------------------------------

async function insertHistoryRow(client, program, { id, timestamp, reason, snapshotJson }) {
  await client.query(
    `INSERT INTO history (id, created_at, reason, snapshot_json, program)
     VALUES ($1, $2, $3, $4, $5)`,
    [id, timestamp, reason, snapshotJson, program]
  );

  await client.query(
    `DELETE FROM history WHERE program = $1 AND seq IN (
       SELECT seq FROM history WHERE program = $1 ORDER BY seq DESC OFFSET $2
     )`,
    [program, MAX_HISTORY]
  );
}

async function insertCurrentSnapshot(client, program, schedule, reason) {
  const timestamp = nowIso();
  const id = `${timestamp.replace(/[:.]/g, '-')}-${crypto.randomBytes(4).toString('hex')}`;
  await insertHistoryRow(client, program, {
    id,
    timestamp,
    reason,
    snapshotJson: JSON.stringify(schedule),
  });
  return { id, timestamp, reason };
}

async function listHistory(program = DEFAULT_PROGRAM, executor = getPool()) {
  assertProgram(program);
  const { rows } = await executor.query(
    'SELECT id, created_at, reason FROM history WHERE program = $1 ORDER BY seq DESC',
    [program]
  );
  return rows.map((row) => ({
    id: row.id,
    timestamp: new Date(row.created_at).toISOString(),
    reason: row.reason,
  }));
}

// Удаление снимка не меняет расписание и его ревизию. Если операция указана,
// её результат фиксируется в той же транзакции, что и удаление строки.
async function deleteHistoryEntry(program, id, { operation = null } = {}) {
  assertProgram(program);
  if (typeof id !== 'string' || id.trim() === '') {
    return { error: 'id снимка обязателен', status: 400 };
  }

  return withTransaction(async (client) => {
    const { rows } = await client.query(
      'DELETE FROM history WHERE id = $1 AND program = $2 RETURNING id',
      [id, program]
    );
    if (!rows[0]) {
      return { error: `Снимок "${id}" не найден в истории`, status: 404 };
    }
    if (operation) await operationStore.remember(operation, client);
    return { id: rows[0].id };
  });
}

// ---------------------------------------------------------------------------
// Изменения: чтение, проверка, запись, история, ревизия и operationId —
// в одной транзакции. Строка meta.revision блокируется, чтобы два запроса
// не начали изменение с одного и того же состояния.
// ---------------------------------------------------------------------------

async function withScheduleWrite(
  program,
  mutator,
  { snapshotReason = null, operation = null, guard = null } = {}
) {
  assertProgram(program);
  return withTransaction(async (client) => {
    const lock = await client.query(
      "SELECT value FROM meta WHERE key = 'revision' FOR UPDATE"
    );
    if (!lock.rows[0]) throw new Error('В базе отсутствует ревизия расписания');

    const schedule = await readScheduleFrom(client, program);
    if (guard) await guard(client, schedule);
    const originalSnapshot = snapshotReason ? JSON.stringify(schedule) : null;
    const outcome = (await mutator(schedule)) || {};
    if (outcome.error) return outcome; // ошибка до каких-либо записей

    if (snapshotReason) {
      const timestamp = nowIso();
      const id = `${timestamp.replace(/[:.]/g, '-')}-${crypto.randomBytes(4).toString('hex')}`;
      await insertHistoryRow(client, program, {
        id,
        timestamp,
        reason: snapshotReason,
        snapshotJson: originalSnapshot,
      });
    }

    await replaceSchedule(client, program, schedule);
    const revision = await bumpRevision(client);
    if (operation) await operationStore.remember(operation, client);
    return { ...outcome, program, schedule, revision };
  });
}

async function importSchedule(program, schedule, { operation = null } = {}) {
  assertProgram(program);
  assertValidSchedule(schedule);
  return withTransaction(async (client) => {
    await client.query("SELECT value FROM meta WHERE key = 'revision' FOR UPDATE");
    await locks.ensureFree(client, [program]);
    const current = await readScheduleFrom(client, program);
    await insertCurrentSnapshot(client, program, current, 'Импорт из Excel');
    await replaceSchedule(client, program, schedule);
    const revision = await bumpRevision(client);
    if (operation) await operationStore.remember(operation, client);
    return { program, schedule, revision };
  });
}

async function rollbackTo(program, id, { operation = null } = {}) {
  assertProgram(program);
  if (typeof id !== 'string' || id.trim() === '') {
    return { error: 'id снимка обязателен', status: 400 };
  }

  return withTransaction(async (client) => {
    await client.query("SELECT value FROM meta WHERE key = 'revision' FOR UPDATE");
    await locks.ensureFree(client, [program]);
    const { rows } = await client.query(
      'SELECT id, created_at, snapshot_json FROM history WHERE id = $1 AND program = $2',
      [id, program]
    );
    const row = rows[0];
    if (!row) return { error: `Снимок "${id}" не найден в истории`, status: 404 };

    let schedule;
    try {
      schedule = JSON.parse(row.snapshot_json);
    } catch (err) {
      return { error: `Снимок "${id}" повреждён: ${err.message}`, status: 422 };
    }

    const { error } = validateSchedule(schedule);
    if (error) {
      return {
        error: `Снимок "${id}" не является корректным расписанием: ${error}`,
        status: 422,
      };
    }

    const current = await readScheduleFrom(client, program);
    const sourceTime = new Date(row.created_at).toISOString();
    await insertCurrentSnapshot(client, program, current, `Откат к версии от ${sourceTime}`);
    await replaceSchedule(client, program, schedule);
    const revision = await bumpRevision(client);
    if (operation) await operationStore.remember(operation, client);
    return { program, schedule, revision };
  });
}

// ---------------------------------------------------------------------------
// Первичное заполнение из старого JSON-архива. Выполняется отдельно от
// запуска сервера (npm run db:setup) и только если база ещё не инициализирована.
// ---------------------------------------------------------------------------

async function seedIfEmpty() {
  return withTransaction(async (client) => {
    const existing = await client.query("SELECT value FROM meta WHERE key = 'revision'");
    if (existing.rows[0]) {
      return { seeded: false, revision: String(existing.rows[0].value) };
    }

    const legacySchedule = readLegacySchedule();
    const schedule = legacySchedule || { sheets: [] };
    await replaceSchedule(client, 'senior', schedule);

    const legacyHistory = readLegacyHistory();
    // manifest.json хранил новые снимки первыми. seq должен увеличиваться
    // вместе со временем, поэтому импортируем его в обратном порядке.
    for (const entry of legacyHistory.slice().reverse()) {
      await insertHistoryRow(client, 'senior', {
        id: entry.id,
        timestamp: entry.timestamp,
        reason: entry.reason,
        snapshotJson: entry.snapshotJson,
      });
    }

    await operationStore.importLegacy(readLegacyOperations(), client);
    await client.query("INSERT INTO meta (key, value) VALUES ('revision', '1')");
    return { seeded: true, revision: '1' };
  });
}

// Одноразовое первичное заполнение младших классов из приложенного шаблона.
// Работает и для существующей базы, где уже есть старшие классы. Повторный
// вызов безопасен: после первого переноса ставится отметка в meta.
async function seedJuniorIfEmpty() {
  if (!fs.existsSync(JUNIOR_TEMPLATE_PATH)) {
    return { seeded: false, reason: 'шаблон младших классов не найден' };
  }

  const schedule = parseJuniorScheduleXlsx(fs.readFileSync(JUNIOR_TEMPLATE_PATH));
  assertValidSchedule(schedule);

  return withTransaction(async (client) => {
    const marker = await client.query(
      "SELECT value FROM meta WHERE key = 'seed:junior'"
    );
    if (marker.rows[0]) {
      return { seeded: false, revision: await getRevision(client) };
    }

    const existing = await client.query(
      "SELECT COUNT(*) AS n FROM sheets WHERE program = 'junior'"
    );
    if (Number(existing.rows[0].n) > 0) {
      await client.query(
        "INSERT INTO meta (key, value) VALUES ('seed:junior', 'existing') " +
          'ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value'
      );
      return { seeded: false, revision: await getRevision(client) };
    }

    const revisionRow = await client.query(
      "SELECT value FROM meta WHERE key = 'revision' FOR UPDATE"
    );
    if (!revisionRow.rows[0]) {
      throw new Error('Сначала нужно применить миграции и заполнить основные данные');
    }

    await replaceSchedule(client, 'junior', schedule);
    const revision = await bumpRevision(client);
    await client.query(
      "INSERT INTO meta (key, value) VALUES ('seed:junior', 'done') " +
        'ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value'
    );
    return { seeded: true, program: 'junior', schedule, revision };
  });
}

// ---------------------------------------------------------------------------
// Помощники для изменения объекта расписания в памяти
// ---------------------------------------------------------------------------

function findClass(schedule, sheetId, className) {
  const sheet = schedule.sheets.find((s) => s.id === sheetId);
  if (!sheet) return { error: `Вкладка "${sheetId}" не найдена` };

  const cls = sheet.classes.find((c) => c.name === className);
  if (!cls) return { error: `Класс "${className}" не найден на вкладке "${sheetId}"` };

  return { sheet, cls };
}

function normalizeClassName(value) {
  const text = String(value ?? '')
    .trim()
    .replace(/\s+/g, ' ')
    .normalize('NFC');
  const match = text.match(/^(\d{1,2})\s*([A-Za-zА-Яа-яЁёІіЎў])?$/u);
  if (!match) return null;

  const grade = Number(match[1]);
  if (!Number.isInteger(grade) || grade < 1 || grade > 11) return null;
  return `${grade}${match[2] ? match[2].toUpperCase() : ''}`;
}

function sheetAcceptsClassName(sheet, className) {
  const grade = className.match(/^\d+/)?.[0];
  const sheetGrades = sheet.label.match(/\d+/g) || [];
  return sheetGrades.length === 0 || sheetGrades.includes(grade);
}

function addClass(schedule, { sheetId, className }) {
  const sheet = schedule.sheets.find((s) => s.id === sheetId);
  if (!sheet) return { error: `Вкладка "${sheetId}" не найдена`, status: 404 };

  const name = normalizeClassName(className);
  if (!name) {
    return {
      error: 'Название класса должно состоять из номера класса и, при необходимости, буквы: например 5Г или 10',
      status: 400,
    };
  }

  if (!sheetAcceptsClassName(sheet, name)) {
    return { error: `Класс "${name}" не относится к вкладке "${sheet.label}"`, status: 400 };
  }

  if (schedule.sheets.some((s) => s.classes.some((c) => c.name === name))) {
    return { error: `Класс "${name}" уже существует`, status: 409 };
  }

  sheet.classes.push({ name, lessons: [] });
  return { className: name };
}

function removeClass(schedule, { sheetId, className }) {
  const { sheet, cls, error } = findClass(schedule, sheetId, className);
  if (error) return { error, status: 404 };

  const index = sheet.classes.indexOf(cls);
  sheet.classes.splice(index, 1);
  return { className: cls.name };
}

function addLesson(schedule, { sheetId, className, day, subject = '', room = '' }) {
  const { sheet, cls, error } = findClass(schedule, sheetId, className);
  if (error) return { error };

  if (day && !sheet.days.includes(day)) {
    return { error: `День "${day}" не найден` };
  }

  const maxNumber = cls.lessons.reduce(
    (max, lesson) => Math.max(max, parseInt(lesson.number, 10) || 0),
    0
  );
  const number = String(maxNumber + 1);
  const days = sheet.days.map((d) => ({
    day: d,
    subject: d === day ? String(subject ?? '').trim() : '',
    room: d === day ? String(room ?? '').trim() : '',
  }));

  cls.lessons.push({ number, days });
  return { lessonNumber: number };
}

function removeLesson(schedule, { sheetId, className, lessonNumber }) {
  const { cls, error } = findClass(schedule, sheetId, className);
  if (error) return { error };

  const index = cls.lessons.findIndex((l) => l.number === String(lessonNumber));
  if (index === -1) {
    return { error: `Урок номер "${lessonNumber}" не найден у класса "${className}"` };
  }

  cls.lessons.splice(index, 1);
  cls.lessons.forEach((lesson, i) => {
    lesson.number = String(i + 1);
  });

  return { removedNumber: String(lessonNumber) };
}

function findCell(schedule, { sheetId, className, lessonNumber, day }) {
  const { cls, error } = findClass(schedule, sheetId, className);
  if (error) return { error };

  const lesson = cls.lessons.find((l) => l.number === String(lessonNumber));
  if (!lesson) {
    return { error: `Урок номер "${lessonNumber}" не найден у класса "${className}"` };
  }

  const dayEntry = lesson.days.find((d) => d.day === day);
  if (!dayEntry) return { error: `День "${day}" не найден` };

  return { dayEntry };
}

module.exports = {
  DATA_DIR,
  loadSchedule,
  getScheduleSnapshot,
  withScheduleWrite,
  importSchedule,
  rollbackTo,
  listHistory,
  deleteHistoryEntry,
  seedIfEmpty,
  seedJuniorIfEmpty,
  findCell,
  normalizeClassName,
  addClass,
  removeClass,
  addLesson,
  removeLesson,
  getRevision,
  bumpRevision,
};
