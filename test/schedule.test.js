'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const XLSX = require('xlsx');

const { validateSchedule } = require('../src/scheduleSchema');
const { generateScheduleHtml } = require('../src/generateHtml');
const { parseScheduleHtml } = require('../src/parseHtml');
const { parseScheduleXlsx, parseScheduleImport } = require('../src/parseXlsx');

const SCHEDULE_PATH = path.join(__dirname, '..', 'data', 'schedule.json');

function loadCurrentSchedule() {
  return JSON.parse(fs.readFileSync(SCHEDULE_PATH, 'utf-8'));
}

function buildWorkbookBuffer(offsetRows = 0) {
  const grid = [];
  for (let i = 0; i < offsetRows; i++) grid.push(['']);
  grid.push(
    ['Расклад'],
    [''],
    [],
    ['День', '#', '5А', '', '6Б', ''],
    ['', '', 'Прадмет', 'каб.', 'Прадмет', 'каб.'],
    ['Панядзелак', '1', 'Матэматыка', '101', 'Фізіка', '202'],
    ['', '2', 'Беларуская', '102', '', ''],
    ['Аўторак', '1', 'Гісторыя', '103', 'Хімія', '203']
  );

  const worksheet = XLSX.utils.aoa_to_sheet(grid);
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, worksheet, 'Расклад');
  return XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' });
}

test('текущий data/schedule.json проходит проверку схемы', () => {
  const schedule = loadCurrentSchedule();
  assert.deepEqual(validateSchedule(schedule), {});
});

test('схема отклоняет урок с неверным количеством дней', () => {
  const schedule = loadCurrentSchedule();
  schedule.sheets[0].classes[0].lessons[0].days.pop();
  const { error } = validateSchedule(schedule);
  assert.match(error, /ожидается 5 дней/);
});

test('JSON -> HTML -> JSON не теряет данные', () => {
  const schedule = loadCurrentSchedule();
  const html = generateScheduleHtml(schedule);
  const parsed = parseScheduleHtml(html);
  assert.deepEqual(parsed, schedule);
});

test('Excel-парсер находит шапку по содержимому, а не только по индексу', () => {
  for (const offset of [0, 2]) {
    const schedule = parseScheduleXlsx(buildWorkbookBuffer(offset));
    const classNames = schedule.sheets.flatMap((sheet) => sheet.classes.map((cls) => cls.name));
    assert.deepEqual(classNames, ['5А', '6Б']);

    const firstDay = schedule.sheets[0].classes[0].lessons[0].days[0];
    assert.deepEqual(firstDay, {
      day: 'Панядзелак',
      subject: 'Матэматыка',
      room: '101',
    });
  }
});

test('Excel-парсер сообщает понятную ошибку, если шапки нет', () => {
  const worksheet = XLSX.utils.aoa_to_sheet([['мусор'], ['без классов']]);
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, worksheet, 'Лист1');
  const buffer = XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' });

  assert.throws(() => parseScheduleXlsx(buffer), /не найдена строка с названиями классов/);
});

test('шаблон младших классов распознаётся и разбирается в четыре параллели', () => {
  const buffer = fs.readFileSync(
    path.join(__dirname, '..', 'templates', 'junior-schedule.xlsx')
  );
  const { program, schedule } = parseScheduleImport(buffer);

  assert.equal(program, 'junior');
  assert.deepEqual(validateSchedule(schedule), {});
  assert.deepEqual(
    schedule.sheets.map((sheet) => sheet.label),
    ['1 класы', '2 класы', '3 класы', '4 класы']
  );
  assert.deepEqual(
    schedule.sheets.map((sheet) => sheet.id),
    ['junior-grade1', 'junior-grade2', 'junior-grade3', 'junior-grade4']
  );
  assert.equal(schedule.sheets.reduce((sum, sheet) => sum + sheet.classes.length, 0), 11);

  const byClass = new Map();
  for (const sheet of schedule.sheets) {
    for (const cls of sheet.classes) byClass.set(cls.name, cls);
  }
  assert.deepEqual(
    [...byClass.keys()],
    ['1А', '1Б', '2А', '2Б', '2В', '3А', '3Б', '3В', '4А', '4Б', '4В']
  );

  for (const cls of byClass.values()) {
    assert.deepEqual(cls.lessons.map((lesson) => lesson.number), ['1', '2', '3', '4', '5']);
    for (const lesson of cls.lessons) {
      assert.deepEqual(
        lesson.days.map((entry) => entry.day),
        ['Панядзелак', 'Аўторак', 'Серада', 'Чацвер', 'Пятніца']
      );
    }
  }
});

test('парсер младших классов отделяет кабинеты и объединяет языковые подгруппы', () => {
  const buffer = fs.readFileSync(
    path.join(__dirname, '..', 'templates', 'junior-schedule.xlsx')
  );
  const { schedule } = parseScheduleImport(buffer);
  const lessons = (className) =>
    schedule.sheets
      .flatMap((sheet) => sheet.classes)
      .find((cls) => cls.name === className).lessons;

  assert.deepEqual(lessons('1А')[0].days[0], {
    day: 'Панядзелак',
    subject: 'музыка',
    room: '331',
  });
  assert.deepEqual(lessons('1А')[0].days[1], {
    day: 'Аўторак',
    subject: 'фізічн. культ. і зд.',
    room: '122',
  });
  assert.deepEqual(lessons('1А')[1].days[0], {
    day: 'Панядзелак',
    subject: 'матэматыка',
    room: '122',
  });
  assert.deepEqual(lessons('4А')[1].days[0], {
    day: 'Панядзелак',
    subject: 'англ.мова',
    room: '231/236',
  });
  assert.deepEqual(lessons('3А')[1].days[0], {
    day: 'Панядзелак',
    subject: 'кітайская / англ. мова',
    room: '221/321',
  });

  const filled = schedule.sheets
    .flatMap((sheet) => sheet.classes)
    .flatMap((cls) => cls.lessons)
    .flatMap((lesson) => lesson.days)
    .filter((entry) => entry.subject);
  assert.equal(filled.length, 245);
  assert.ok(filled.every((entry) => entry.room));
  assert.ok(filled.every((entry) => !/\d/.test(entry.subject)));

  const senior = parseScheduleImport(buildWorkbookBuffer(0));
  assert.equal(senior.program, 'senior');
});

test('новый старший шаблон собирает классы с разных листов в свои параллели', () => {
  const buffer = fs.readFileSync(
    path.join(__dirname, '..', 'templates', 'senior-schedule.xlsx')
  );
  const { program, schedule } = parseScheduleImport(buffer);

  assert.equal(program, 'senior');
  assert.deepEqual(validateSchedule(schedule), {});
  assert.deepEqual(
    schedule.sheets.map((sheet) => sheet.label),
    ['5 класы', '6 класы', '7 класы', '8 класы', '9 класы', '10-11 класы']
  );
  assert.deepEqual(
    schedule.sheets.map((sheet) => sheet.id),
    ['sheet0', 'sheet1', 'sheet2', 'sheet3', 'sheet4', 'sheet5']
  );
  assert.deepEqual(
    schedule.sheets.map((sheet) => sheet.classes.map((cls) => cls.name)),
    [
      ['5А', '5Б', '5В'],
      ['6А', '6Б', '6В'],
      ['7А', '7Б', '7В'],
      ['8А', '8Б', '8В', '8Г'],
      ['9А', '9Б', '9В'],
      ['10', '11А', '11Б'],
    ]
  );

  const allClasses = schedule.sheets.flatMap((sheet) => sheet.classes);
  assert.equal(allClasses.length, 19);
  for (const cls of allClasses) {
    assert.deepEqual(cls.lessons.map((lesson) => lesson.number), [
      '1',
      '2',
      '3',
      '4',
      '5',
      '6',
      '7',
    ]);
  }

  assert.deepEqual(
    schedule.sheets.map(
      (sheet) =>
        sheet.classes
          .flatMap((cls) => cls.lessons)
          .flatMap((lesson) => lesson.days)
          .filter((entry) => entry.subject || entry.room).length
    ),
    [87, 90, 94, 124, 96, 93]
  );

  const cell = (className, dayIndex, lessonNumber) => {
    const cls = allClasses.find((item) => item.name === className);
    return cls.lessons.find((lesson) => lesson.number === lessonNumber).days[dayIndex];
  };

  // Эти классы лежат на листах 7, 8 и 9 вместе с другими параллелями.
  assert.deepEqual(cell('8Г', 0, '1'), {
    day: 'Панядзелак',
    subject: 'геаграфія',
    room: '235',
  });
  assert.deepEqual(cell('9А', 0, '1'), {
    day: 'Панядзелак',
    subject: 'англ.мова',
    room: '224/326',
  });
  assert.deepEqual(cell('9Б', 0, '1'), {
    day: 'Панядзелак',
    subject: 'матэматыка',
    room: '231',
  });
  assert.deepEqual(cell('9В', 0, '1'), {
    day: 'Панядзелак',
    subject: 'біялогія',
    room: '11',
  });
  assert.deepEqual(cell('10', 0, '1'), {
    day: 'Панядзелак',
    subject: 'англ.мова',
    room: '226/324',
  });
  assert.deepEqual(cell('11А', 0, '1'), {
    day: 'Панядзелак',
    subject: 'фіз.культура',
    room: 'спарт.зала',
  });
  assert.deepEqual(cell('11Б', 0, '1'), {
    day: 'Панядзелак',
    subject: 'хімія',
    room: '213',
  });
});
