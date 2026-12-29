'use strict';

const XLSX = require('xlsx');
const { TEACHER_DAYS } = require('./teacherConstants');

function normalizeText(value) {
  return String(value ?? '')
    .replace(/\u00a0/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeTeacherName(value) {
  return normalizeText(value);
}

function normalizeTeacherClass(value) {
  return normalizeText(value).replace(/\s+/g, '').toUpperCase();
}

function parseTeachersGrid(grid) {
  const headerIndex = grid.findIndex((row) => {
    const first = normalizeText(row?.[0]);
    const second = normalizeText(row?.[1]);
    return first === '#' && /настаўнік|учител/i.test(second);
  });
  if (headerIndex < 0) {
    throw new Error('не найдена строка заголовка «# | Настаўнік»');
  }

  const dayRow = grid[headerIndex] || [];
  const lessonRow = grid[headerIndex + 1] || [];
  const maxColumns = grid.reduce((max, row) => Math.max(max, row?.length || 0), 0);
  const dayByName = new Map(
    TEACHER_DAYS.map((day, index) => [day.name.toLowerCase(), index])
  );
  const columns = [];
  const seenPerDay = new Map();
  let currentDayIndex = -1;

  for (let col = 2; col < maxColumns; col++) {
    const dayLabel = normalizeText(dayRow[col]);
    if (dayLabel) {
      const dayIndex = dayByName.get(dayLabel.toLowerCase());
      if (dayIndex === undefined) {
        throw new Error(`неизвестный день в шапке: "${dayLabel}"`);
      }
      currentDayIndex = dayIndex;
    }
    if (currentDayIndex < 0) continue;

    const lessonRaw = normalizeText(lessonRow[col]);
    if (!lessonRaw) continue;
    const lessonNumber = Number(lessonRaw);
    if (
      !Number.isInteger(lessonNumber) ||
      lessonNumber < 1 ||
      lessonNumber > TEACHER_DAYS[currentDayIndex].lessonCount
    ) {
      throw new Error(`некорректный номер урока: "${lessonRaw}"`);
    }
    if (!seenPerDay.has(currentDayIndex)) seenPerDay.set(currentDayIndex, new Set());
    if (seenPerDay.get(currentDayIndex).has(lessonNumber)) {
      throw new Error(
        `урок №${lessonNumber} дня "${TEACHER_DAYS[currentDayIndex].name}" указан дважды`
      );
    }
    seenPerDay.get(currentDayIndex).add(lessonNumber);
    columns.push({ col, dayIndex: currentDayIndex, lessonNumber });
  }

  for (const [dayIndex, day] of TEACHER_DAYS.entries()) {
    const seen = seenPerDay.get(dayIndex) || new Set();
    if (seen.size !== day.lessonCount) {
      throw new Error(
        `для дня "${day.name}" найдено ${seen.size} уроков вместо ${day.lessonCount}`
      );
    }
  }

  const teachers = [];
  const seenNames = new Set();
  for (let r = headerIndex + 2; r < grid.length; r++) {
    const row = grid[r] || [];
    const name = normalizeTeacherName(row[1]);
    if (!name) continue;
    if (seenNames.has(name.toLowerCase())) {
      throw new Error(`учитель "${name}" встречается в файле несколько раз`);
    }
    seenNames.add(name.toLowerCase());

    const cells = [];
    for (const { col, dayIndex, lessonNumber } of columns) {
      const className = normalizeTeacherClass(row[col]);
      if (className) cells.push({ dayIndex, lessonNumber, className });
    }
    teachers.push({ name, cells });
  }

  if (teachers.length === 0) {
    throw new Error('в файле не найдено ни одного учителя');
  }

  return {
    days: TEACHER_DAYS.map((day) => ({ ...day })),
    teachers,
  };
}

function parseTeachersXlsx(buffer) {
  const workbook = XLSX.read(buffer, { type: 'buffer' });
  if (!workbook.SheetNames.length) throw new Error('в файле нет листов');

  for (const sheetName of workbook.SheetNames) {
    const ws = workbook.Sheets[sheetName];
    if (!ws) continue;
    const grid = XLSX.utils.sheet_to_json(ws, { header: 1, defval: '', raw: true });
    if (grid.some((row) => row.some((cell) => normalizeText(cell) !== ''))) {
      return parseTeachersGrid(grid);
    }
  }

  throw new Error('в файле нет заполненного листа');
}

module.exports = {
  parseTeachersGrid,
  parseTeachersXlsx,
  normalizeTeacherName,
  normalizeTeacherClass,
};
