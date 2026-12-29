'use strict';

const XLSX = require('xlsx');

// Полные названия дней в том же порядке, в котором их ждут модель и киоск.
const DAY_ORDER_FULL = ['Панядзелак', 'Аўторак', 'Серада', 'Чацвер', 'Пятніца'];
const DAY_ORDER_LOWER = DAY_ORDER_FULL.map((day) => day.toLowerCase());
const DAY_ALIASES = new Map([
  ['пн', 0],
  ['пнд', 0],
  ['понедельник', 0],
  ['вт', 1],
  ['вторник', 1],
  ['ср', 2],
  ['среда', 2],
  ['чт', 3],
  ['четверг', 3],
  ['пт', 4],
  ['пятница', 4],
]);

// К какой вкладке (параллели) относится класс старшей школы.
const GRADE_TO_SHEET = {
  5: { id: 'sheet0', label: '5 класы' },
  6: { id: 'sheet1', label: '6 класы' },
  7: { id: 'sheet2', label: '7 класы' },
  8: { id: 'sheet3', label: '8 класы' },
  9: { id: 'sheet4', label: '9 класы' },
  10: { id: 'sheet5', label: '10-11 класы' },
  11: { id: 'sheet5', label: '10-11 класы' },
};
const SHEET_ORDER = ['sheet0', 'sheet1', 'sheet2', 'sheet3', 'sheet4', 'sheet5'];
const JUNIOR_GRADE_ORDER = [1, 2, 3, 4];

function normalizeText(value) {
  return String(value ?? '')
    .replace(/\u00a0/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeRoom(room) {
  return normalizeText(room).replace(/\s*\/\s*/g, '/');
}

function normalizeBaseRoom(value) {
  return normalizeText(value)
    .replace(/^(?:каб\.?|кабінет)\s*/iu, '')
    .trim();
}

// ---------------------------------------------------------------------------
// Старшие классы: два столбца на класс (предмет и кабинет), "День"/"#".
// ---------------------------------------------------------------------------

// Ищем строку заголовка по содержимому: "День"/"Дзень" в первой колонке и "#"
// во второй. -1 означает, что это не старший шаблон.
function findHeaderRowIndex(grid) {
  const limit = Math.min(grid.length, 20);
  for (let r = 0; r < limit; r++) {
    const row = grid[r] || [];
    const first = (row[0] || '').toString().trim().toLowerCase();
    const second = (row[1] || '').toString().trim();
    if ((first === 'день' || first === 'дзень') && second === '#') return r;
  }
  return -1;
}

function parseSeniorGridRecords(grid) {
  const foundHeaderRow = findHeaderRowIndex(grid);
  const headerRowIndex = foundHeaderRow >= 0 ? foundHeaderRow : 3;
  const headerRow = grid[headerRowIndex] || [];
  const classColumns = []; // [{ name, subjectCol, roomCol }]
  const seenClassNames = new Set();
  for (let col = 2; col < headerRow.length; col += 2) {
    const rawName = (headerRow[col] || '').toString().trim();
    if (!rawName) continue;
    const name = rawName.toUpperCase();
    if (seenClassNames.has(name)) {
      throw new Error(`класс "${name}" встречается на листе несколько раз`);
    }
    seenClassNames.add(name);
    classColumns.push({ name, subjectCol: col, roomCol: col + 1 });
  }

  if (classColumns.length === 0) {
    throw new Error(
      `не найдена строка с названиями классов (ожидалась строка ${headerRowIndex + 1} со столбцами "День" и "#")`
    );
  }

  const records = []; // { className, day, lessonNumber, subject, room }
  let dayIndex = -1;
  // После заголовка обычно идёт строка подписей "Прадмет"/"каб." — пропускаем её.
  const nextRow = grid[headerRowIndex + 1] || [];
  const hasSubheader = nextRow.some((cell) => /прадмет|предмет/i.test(String(cell || '')));
  const dataStartRow = headerRowIndex + (hasSubheader ? 2 : 1);

  for (let r = dataStartRow; r < grid.length; r++) {
    const row = grid[r] || [];
    const dayCell = (row[0] || '').toString().trim();
    const lessonCell = (row[1] || '').toString().trim();

    if (dayCell) {
      // В новых старших шаблонах дни сокращены: Пн, Вт, Ср, Чт, Пт.
      const byName = findDayIndex(dayCell);
      dayIndex = byName !== -1 ? byName : dayIndex + 1;
    }
    if (dayIndex < 0 || dayIndex >= DAY_ORDER_FULL.length) continue;
    if (!lessonCell) continue;

    const day = DAY_ORDER_FULL[dayIndex];
    for (const { name, subjectCol, roomCol } of classColumns) {
      const subject = normalizeText(row[subjectCol]);
      const room = normalizeText(row[roomCol]);
      records.push({ className: name, day, lessonNumber: lessonCell, subject, room });
    }
  }

  return { classColumns, records };
}

function buildSeniorSchedule(records) {
  const sheetsById = {};
  for (const id of SHEET_ORDER) sheetsById[id] = null;

  const classesByName = {};
  for (const rec of records) {
    const gradeMatch = rec.className.match(/^(\d+)/);
    const grade = gradeMatch ? gradeMatch[1] : null;
    const sheetInfo = grade ? GRADE_TO_SHEET[grade] : null;
    if (!sheetInfo) continue;

    if (!sheetsById[sheetInfo.id]) {
      sheetsById[sheetInfo.id] = {
        id: sheetInfo.id,
        label: sheetInfo.label,
        days: DAY_ORDER_FULL.slice(),
        classes: [],
      };
    }

    if (!classesByName[rec.className]) {
      classesByName[rec.className] = { sheetId: sheetInfo.id, lessonMap: new Map() };
    }
    const cls = classesByName[rec.className];
    if (!cls.lessonMap.has(rec.lessonNumber)) {
      cls.lessonMap.set(rec.lessonNumber, new Map());
    }
    cls.lessonMap.get(rec.lessonNumber).set(rec.day, {
      subject: rec.subject,
      room: rec.room,
    });
  }

  for (const className of Object.keys(classesByName).sort((a, b) => a.localeCompare(b, 'ru'))) {
    const { sheetId, lessonMap } = classesByName[className];
    const sheet = sheetsById[sheetId];
    const lessonNumbers = Array.from(lessonMap.keys()).sort((a, b) => parseInt(a, 10) - parseInt(b, 10));
    const lessons = lessonNumbers.map((number) => {
      const dayMap = lessonMap.get(number);
      return {
        number,
        days: DAY_ORDER_FULL.map((day) => ({
          day,
          ...(dayMap.get(day) || { subject: '', room: '' }),
        })),
      };
    });
    sheet.classes.push({ name: className, lessons });
  }

  return { sheets: SHEET_ORDER.map((id) => sheetsById[id]).filter(Boolean) };
}

function parseSeniorScheduleGrid(grid) {
  return buildSeniorSchedule(parseSeniorGridRecords(grid).records);
}

// Старший шаблон может состоять из нескольких листов. На каждом листе до трёх
// классов, причём классы на одном листе могут относиться к разным параллелям.
// Поэтому собираем классы со всех листов и раскладываем их по шести вкладкам
// (5, 6, 7, 8, 9, 10-11) по номеру класса.
function parseSeniorWorkbookSheets(sheetEntries) {
  const mergedSheets = new Map();
  const seenClasses = new Map();

  for (const { sheetName, grid } of sheetEntries) {
    const { classColumns, records } = parseSeniorGridRecords(grid);
    for (const { name } of classColumns) {
      if (seenClasses.has(name)) {
        throw new Error(
          `класс "${name}" встречается в файле несколько раз: листы "${seenClasses.get(
            name
          )}" и "${sheetName}"`
        );
      }
      seenClasses.set(name, sheetName);
    }

    const part = buildSeniorSchedule(records);
    for (const sheet of part.sheets) {
      if (!mergedSheets.has(sheet.id)) {
        mergedSheets.set(sheet.id, {
          id: sheet.id,
          label: sheet.label,
          days: sheet.days.slice(),
          classes: [],
        });
      }
      mergedSheets.get(sheet.id).classes.push(...sheet.classes);
    }
  }

  return {
    sheets: SHEET_ORDER.map((id) => mergedSheets.get(id))
      .filter(Boolean)
      .map((sheet) => ({
        ...sheet,
        classes: sheet.classes.slice().sort((a, b) => a.name.localeCompare(b.name, 'ru')),
      })),
  };
}

function parseSeniorWorkbook(buffer) {
  const nonEmptySheets = readNonEmptyGrids(buffer);
  const seniorSheets = nonEmptySheets.filter(({ grid }) => findHeaderRowIndex(grid) >= 0);
  if (seniorSheets.length === 0) {
    throw new Error('не найдена строка с названиями классов старших классов');
  }
  return parseSeniorWorkbookSheets(seniorSheets);
}

// ---------------------------------------------------------------------------
// Младшие классы: один столбец на класс, общий кабинет класса на строке под
// заголовком, дни — в первой колонке, номера уроков — во второй.
// ---------------------------------------------------------------------------

function parseJuniorClassName(header) {
  const value = normalizeText(header);
  const match = value.match(/^(\d+)\s*["«»„“”']?\s*([А-ЯЁA-Z])/iu);
  if (!match) return null;
  return `${match[1]}${match[2].toUpperCase()}`;
}

function findJuniorHeaderRowIndex(grid) {
  let bestIndex = -1;
  let bestCount = 0;
  const limit = Math.min(grid.length, 30);

  for (let r = 0; r < limit; r++) {
    const row = grid[r] || [];
    let count = 0;
    for (let c = 2; c < row.length; c++) {
      if (parseJuniorClassName(row[c])) count++;
    }
    if (count > bestCount) {
      bestIndex = r;
      bestCount = count;
    }
  }
  return bestCount >= 2 ? bestIndex : -1;
}

function findDayIndex(value) {
  const normalized = normalizeText(value).toLowerCase().replace(/\.+$/, '');
  const fullIndex = DAY_ORDER_LOWER.indexOf(normalized);
  if (fullIndex >= 0) return fullIndex;
  return DAY_ALIASES.has(normalized) ? DAY_ALIASES.get(normalized) : -1;
}

// В одной ячейке младшего шаблона может быть указан кабинет:
//   "музыка, каб.331", "музыка, 331 каб.",
//   "англ.мова 231/ 236 каб.", "англ. мова - 221/321",
//   "кітайская - 221 / англ. мова - 321".
// Возвращаем предмет и кабинет раздельно, чтобы модель и киоск выглядели
// так же, как для старших классов. Если кабинет не указан — действует
// общий кабинет класса из строки под заголовком.
function splitJuniorCell(rawValue, baseRoom) {
  const text = normalizeText(rawValue);
  if (!text) return { subject: '', room: '' };

  // Две языковые подгруппы в одной ячейке: "кітайская - 221 / англ. мова - 321".
  let match = text.match(/^(.+?)\s*-\s*(\d+)\s*\/\s*(.+?)\s*-\s*(\d+)\s*$/u);
  if (match) {
    const firstSubject = normalizeText(match[1]);
    const secondSubject = normalizeText(match[3]);
    return {
      subject: `${firstSubject} / ${secondSubject}`,
      room: `${match[2]}/${match[4]}`,
    };
  }

  // "музыка, каб.331"
  match = text.match(/^(.+?),\s*(?:каб\.?|кабінет)\s*(\d+(?:\s*\/\s*\d+)?)\s*$/iu);
  if (match) {
    return { subject: normalizeText(match[1]), room: normalizeRoom(match[2]) };
  }

  // "музыка, 331 каб."
  match = text.match(/^(.+?),\s*(\d+(?:\s*\/\s*\d+)?)\s*(?:каб\.?|кабінет)\s*$/iu);
  if (match) {
    return { subject: normalizeText(match[1]), room: normalizeRoom(match[2]) };
  }

  // "англ.мова - 221/321" или "англ.мова - 221/321 каб."
  match = text.match(/^(.+?)\s*-\s*(\d+(?:\s*\/\s*\d+)?)\s*(?:каб\.?|кабінет)?\s*$/iu);
  if (match) {
    return { subject: normalizeText(match[1]), room: normalizeRoom(match[2]) };
  }

  // "англ.мова 231/ 236 каб." / "англ. мова 231/236"
  match = text.match(/^(.+?)\s+(\d+(?:\s*\/\s*\d+)?)\s*(?:каб\.?|кабінет)?\s*$/iu);
  if (match) {
    return { subject: normalizeText(match[1]), room: normalizeRoom(match[2]) };
  }

  return { subject: text, room: normalizeBaseRoom(baseRoom) };
}

function parseJuniorScheduleGrid(grid) {
  const headerIndex = findJuniorHeaderRowIndex(grid);
  if (headerIndex < 0) {
    throw new Error('не найдена строка с названиями классов младших классов');
  }

  const headerRow = grid[headerIndex] || [];
  const roomRow = grid[headerIndex + 1] || [];
  const classColumns = [];
  const seenNames = new Set();

  for (let col = 2; col < headerRow.length; col++) {
    const name = parseJuniorClassName(headerRow[col]);
    if (!name) continue;
    if (seenNames.has(name)) {
      throw new Error(`класс "${name}" встречается в шаблоне несколько раз`);
    }
    seenNames.add(name);
    classColumns.push({
      name,
      col,
      baseRoom: normalizeBaseRoom(roomRow[col]),
    });
  }
  if (classColumns.length === 0) {
    throw new Error('в шаблоне младших классов не найдено ни одного класса');
  }

  const dataByClass = new Map(
    classColumns.map(({ name }) => [name, new Map()]) // lessonNumber -> Map(dayIndex -> entry)
  );
  const lessonUnion = new Set();
  let currentDay = -1;

  for (let r = headerIndex + 1; r < grid.length; r++) {
    const row = grid[r] || [];
    const dayIndex = findDayIndex(row[0]);
    if (dayIndex >= 0) currentDay = dayIndex;

    const lessonNumber = normalizeText(row[1]);
    if (currentDay < 0 || !lessonNumber) continue;
    lessonUnion.add(lessonNumber);

    for (const { name, col, baseRoom } of classColumns) {
      const parsed = splitJuniorCell(row[col], baseRoom);
      const classData = dataByClass.get(name);
      if (!classData.has(lessonNumber)) classData.set(lessonNumber, new Map());
      classData.get(lessonNumber).set(DAY_ORDER_FULL[currentDay], parsed);
    }
  }

  const lessonNumbers = Array.from(lessonUnion).sort(
    (a, b) => parseInt(a, 10) - parseInt(b, 10)
  );

  const classesByGrade = new Map();
  for (const { name } of classColumns) {
    const grade = parseInt(name, 10);
    if (!classesByGrade.has(grade)) classesByGrade.set(grade, []);

    const classData = dataByClass.get(name);
    const lessons = lessonNumbers.map((number) => ({
      number,
      days: DAY_ORDER_FULL.map((day) => ({
        day,
        ...(classData.get(number)?.get(day) || { subject: '', room: '' }),
      })),
    }));
    classesByGrade.get(grade).push({ name, lessons });
  }

  const grades = Array.from(classesByGrade.keys()).sort((a, b) => a - b);
  const sortedGrades = [
    ...JUNIOR_GRADE_ORDER.filter((grade) => classesByGrade.has(grade)),
    ...grades.filter((grade) => !JUNIOR_GRADE_ORDER.includes(grade)),
  ];

  const sheets = sortedGrades.map((grade) => ({
    id: `junior-grade${grade}`,
    label: `${grade} класы`,
    days: DAY_ORDER_FULL.slice(),
    classes: classesByGrade.get(grade),
  }));

  return { sheets };
}

// ---------------------------------------------------------------------------
// Определение шаблона по содержимому файла
// ---------------------------------------------------------------------------

function readNonEmptyGrids(buffer) {
  const workbook = XLSX.read(buffer, { type: 'buffer' });
  if (!workbook.SheetNames.length) throw new Error('в файле нет ни одного листа');

  const result = [];
  for (const sheetName of workbook.SheetNames) {
    const ws = workbook.Sheets[sheetName];
    if (!ws) continue;
    const grid = XLSX.utils.sheet_to_json(ws, {
      header: 1,
      defval: '',
      raw: false,
    });
    if (grid.some((row) => row.some((cell) => normalizeText(cell) !== ''))) {
      result.push({ sheetName, grid });
    }
  }
  if (result.length === 0) throw new Error('в файле нет ни одного заполненного листа');
  return result;
}

function readFirstNonEmptyGrid(buffer) {
  return readNonEmptyGrids(buffer)[0].grid;
}

// Старый экспорт для старшего шаблона и тестов парсера.
function parseScheduleGrid(grid) {
  return parseSeniorScheduleGrid(grid);
}

function parseScheduleXlsx(buffer) {
  return parseSeniorWorkbook(buffer);
}

function parseJuniorScheduleXlsx(buffer) {
  return parseJuniorScheduleGrid(readFirstNonEmptyGrid(buffer));
}

// Возвращает тип расписания и разобранную модель.
function parseScheduleImport(buffer) {
  const nonEmptySheets = readNonEmptyGrids(buffer);
  const seniorSheets = nonEmptySheets.filter(({ grid }) => findHeaderRowIndex(grid) >= 0);
  if (seniorSheets.length > 0) {
    return { program: 'senior', schedule: parseSeniorWorkbookSheets(seniorSheets) };
  }
  return { program: 'junior', schedule: parseJuniorScheduleGrid(nonEmptySheets[0].grid) };
}

module.exports = {
  parseScheduleGrid,
  parseScheduleXlsx,
  parseJuniorScheduleXlsx,
  parseScheduleImport,
  parseSeniorScheduleGrid,
  parseSeniorWorkbook,
  parseJuniorScheduleGrid,
  DAY_ORDER_FULL,
  GRADE_TO_SHEET,
};
