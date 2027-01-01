'use strict';

const locks = require('./cellLocks');

const fs = require('fs');
const { getPool, withTransaction } = require('./database');
const { operationStore } = require('./operationStore');
const { getRevision, bumpRevision } = require('./dataStore');
const { TEACHER_DAYS } = require('./teacherConstants');
const {
  parseTeachersXlsx,
  normalizeTeacherName,
  normalizeTeacherClass,
} = require('./parseTeachersXlsx');
const { TEACHER_TEMPLATE_PATH } = require('./paths');

async function lockRevision(client) {
  const row = (
    await client.query("SELECT value FROM meta WHERE key = 'revision' FOR UPDATE")
  ).rows[0];
  if (!row) throw new Error('В базе отсутствует ревизия расписания');
  return row.value;
}

async function readTeachersData(client) {
  const teacherRows = (
    await client.query('SELECT id, name FROM teachers ORDER BY position, id')
  ).rows;
  const cellRows = (
    await client.query(
      `SELECT teacher_id, day_index, lesson_number, class_name
       FROM teacher_cells
       ORDER BY teacher_id, day_index, lesson_number`
    )
  ).rows;

  const cellsByTeacher = new Map();
  for (const row of cellRows) {
    if (!cellsByTeacher.has(row.teacher_id)) cellsByTeacher.set(row.teacher_id, []);
    cellsByTeacher.get(row.teacher_id).push({
      dayIndex: row.day_index,
      lessonNumber: row.lesson_number,
      className: row.class_name,
    });
  }

  return {
    days: TEACHER_DAYS.map((day) => ({ ...day })),
    teachers: teacherRows.map((row) => ({
      id: row.id,
      name: row.name,
      cells: cellsByTeacher.get(row.id) || [],
    })),
  };
}

async function getTeachersSnapshot() {
  return withTransaction(
    async (client) => ({
      ...(await readTeachersData(client)),
      revision: await getRevision(client),
    }),
    { isolation: 'REPEATABLE READ', readOnly: true }
  );
}

function cleanTeacherName(value) {
  const name = normalizeTeacherName(value);
  if (!name || name.length > 120) return null;
  return name;
}

function isValidCellPosition(dayIndex, lessonNumber) {
  return (
    Number.isInteger(dayIndex) &&
    dayIndex >= 0 &&
    dayIndex < TEACHER_DAYS.length &&
    Number.isInteger(lessonNumber) &&
    lessonNumber >= 1 &&
    lessonNumber <= TEACHER_DAYS[dayIndex].lessonCount
  );
}

async function rememberIfNeeded(client, operation) {
  if (operation) await operationStore.remember(operation, client);
}

async function addTeacher(name, { operation = null } = {}) {
  const cleanName = cleanTeacherName(name);
  if (!cleanName) {
    return { error: 'Имя учителя обязательно и не должно быть длиннее 120 символов', status: 400 };
  }

  return withTransaction(async (client) => {
    await lockRevision(client);

    const existing = (await client.query('SELECT name FROM teachers')).rows;
    const lowerName = cleanName.toLowerCase();
    if (existing.some((row) => row.name.toLowerCase() === lowerName)) {
      return { error: `Учитель "${cleanName}" уже существует`, status: 409 };
    }

    const nextPosition = Number(
      (
        await client.query(
          'SELECT COALESCE(MAX(position), -1) + 1 AS position FROM teachers'
        )
      ).rows[0].position
    );
    const { rows } = await client.query(
      'INSERT INTO teachers (name, position) VALUES ($1, $2) RETURNING id, name',
      [cleanName, nextPosition]
    );
    const revision = await bumpRevision(client);
    await rememberIfNeeded(client, operation);
    const data = await readTeachersData(client);
    return { teacherId: rows[0].id, teacherName: rows[0].name, ...data, revision };
  });
}

async function deleteTeacher(teacherId, { operation = null } = {}) {
  if (!Number.isInteger(teacherId)) {
    return { error: 'teacherId должен быть целым числом', status: 400 };
  }

  return withTransaction(async (client) => {
    await lockRevision(client);
    await locks.ensureFree(client, ['teachers', teacherId]);
    const { rows } = await client.query(
      'DELETE FROM teachers WHERE id = $1 RETURNING id, name',
      [teacherId]
    );
    if (!rows[0]) {
      return { error: `Учитель с id ${teacherId} не найден`, status: 404 };
    }
    const revision = await bumpRevision(client);
    await rememberIfNeeded(client, operation);
    const data = await readTeachersData(client);
    return { teacherId: rows[0].id, teacherName: rows[0].name, ...data, revision };
  });
}

async function setTeacherCell(
  { teacherId, dayIndex, lessonNumber, className },
  { operation = null, proof } = {}
) {
  if (!Number.isInteger(teacherId)) {
    return { error: 'teacherId должен быть целым числом', status: 400 };
  }
  if (!isValidCellPosition(dayIndex, lessonNumber)) {
    return { error: 'Недопустимый день или номер урока', status: 400 };
  }
  if (typeof className !== 'string') {
    return { error: 'className должен быть строкой', status: 400 };
  }

  const normalizedClass = normalizeTeacherClass(className);
  if (normalizedClass.length > 64) {
    return { error: 'Класс не должен быть длиннее 64 символов', status: 400 };
  }

  return withTransaction(async (client) => {
    await lockRevision(client);
    const teacher = (
      await client.query('SELECT id FROM teachers WHERE id = $1', [teacherId])
    ).rows[0];
    if (!teacher) {
      return { error: `Учитель с id ${teacherId} не найден`, status: 404 };
    }

    const cell = { teacherId, dayIndex, lessonNumber };
    await locks.consume(client, locks.teacherKey(cell), proof, await locks.teacherValue(client, cell));
    if (normalizedClass === '') {
      await client.query(
        `DELETE FROM teacher_cells
         WHERE teacher_id = $1 AND day_index = $2 AND lesson_number = $3`,
        [teacherId, dayIndex, lessonNumber]
      );
    } else {
      await client.query(
        `INSERT INTO teacher_cells (teacher_id, day_index, lesson_number, class_name)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (teacher_id, day_index, lesson_number)
         DO UPDATE SET class_name = EXCLUDED.class_name`,
        [teacherId, dayIndex, lessonNumber, normalizedClass]
      );
    }

    const revision = await bumpRevision(client);
    await rememberIfNeeded(client, operation);
    const data = await readTeachersData(client);
    return {
      teacherId,
      dayIndex,
      lessonNumber,
      className: normalizedClass,
      ...data,
      revision,
    };
  });
}

async function seedTeachersIfEmpty() {
  if (!fs.existsSync(TEACHER_TEMPLATE_PATH)) {
    return { seeded: false, reason: 'шаблон учителей не найден' };
  }
  const parsed = parseTeachersXlsx(fs.readFileSync(TEACHER_TEMPLATE_PATH));

  return withTransaction(async (client) => {
    const marker = await client.query(
      "SELECT value FROM meta WHERE key = 'seed:teachers'"
    );
    if (marker.rows[0]) {
      return { seeded: false, revision: await getRevision(client) };
    }

    const count = Number(
      (await client.query('SELECT COUNT(*) AS n FROM teachers')).rows[0].n
    );
    if (count > 0) {
      await client.query(
        "INSERT INTO meta (key, value) VALUES ('seed:teachers', 'existing') " +
          'ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value'
      );
      return { seeded: false, revision: await getRevision(client) };
    }

    const revisionRow = await lockRevision(client);
    if (!revisionRow) throw new Error('Сначала нужно заполнить базу расписаний');

    for (const [index, teacher] of parsed.teachers.entries()) {
      const { rows } = await client.query(
        'INSERT INTO teachers (name, position) VALUES ($1, $2) RETURNING id',
        [teacher.name, index]
      );
      for (const cell of teacher.cells) {
        await client.query(
          `INSERT INTO teacher_cells (teacher_id, day_index, lesson_number, class_name)
           VALUES ($1, $2, $3, $4)`,
          [rows[0].id, cell.dayIndex, cell.lessonNumber, cell.className]
        );
      }
    }

    const revision = await bumpRevision(client);
    await client.query(
      "INSERT INTO meta (key, value) VALUES ('seed:teachers', 'done') " +
        'ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value'
    );
    return { seeded: true, revision };
  });
}

module.exports = {
  isValidCellPosition,
  getTeachersSnapshot,
  addTeacher,
  deleteTeacher,
  setTeacherCell,
  seedTeachersIfEmpty,
};
