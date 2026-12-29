'use strict';

const fs = require('fs');
const path = require('path');

// Страница киоска самодостаточна: CSS встраивается в HTML, поэтому ей не
// нужны ни внешние файлы рядом, ни отдельные маршруты для стилей.
function readStylesheet(name) {
  return fs.readFileSync(
    path.join(__dirname, '..', '..', 'schedule-frontend', 'src', name),
    'utf-8'
  );
}

const KIOSK_STYLES = `${readStylesheet('styles.css')}\n${readStylesheet('colwidths.css')}`;

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

const COLGROUP =
  '<colgroup><col class="c1"><col class="c2"><col class="c3"><col class="c4">' +
  '<col class="c5"><col class="c6"><col class="c7"><col class="c8">' +
  '<col class="c9"><col class="c10"><col class="c11"><col class="c12"></colgroup>';

function formatSubjectHtml(subject, isJunior) {
  const html = escapeHtml(subject);
  // В младших классах уточнение в скобках переносим на новую строку.
  return isJunior ? html.replace(/\s+(?=\()/g, '<br> ') : html;
}

function renderSheetTable(sheet, isJunior = false) {
  const { id, days, classes } = sheet;

  const dayHeaderCells = days
    .map((d) => `<th colspan="2" class="cell-header cell-day" title="${escapeHtml(d)}">${escapeHtml(d)}</th>`)
    .join('');
  const row1 =
    `<tr><th class="cell-header cell-topleft" title="Клас">Клас</th>` +
    `<th class="cell-header cell-topleft" title="Урок">Урок</th>${dayHeaderCells}</tr>`;

  const subheadCells = days
    .map(
      () =>
        `<th class="cell-header cell-subhead" title="Прадмет">Прадмет</th>` +
        `<th class="cell-header cell-subhead" title="каб.">каб.</th>`
    )
    .join('');
  const row2 = `<tr><th colspan="2" class="cell-header cell-subhead"></th>${subheadCells}</tr>`;

  const bodyRows = [];
  classes.forEach((cls, classIndex) => {
    if (classIndex > 0) {
      // Пустая строка-разделитель между классами — только для вида, как в оригинале.
      const spacerCells = [
        '<td class="cell-class"></td>',
        '<td class="cell-lesson"></td>',
      ];
      for (let i = 0; i < days.length; i++) {
        spacerCells.push('<td class="cell-subject"></td>', '<td class="cell-room"></td>');
      }
      bodyRows.push(`<tr>${spacerCells.join('')}</tr>`);
    }

    cls.lessons.forEach((lesson, i) => {
      const cells = [];
      if (i === 0) {
        cells.push(
          `<td rowspan="${cls.lessons.length}" class="cell-class" title="${escapeHtml(cls.name)}">${escapeHtml(
            cls.name
          )}</td>`
        );
      }
      cells.push(
        `<td class="cell-lesson" title="${escapeHtml(lesson.number)}">${escapeHtml(lesson.number)}</td>`
      );
      for (const d of lesson.days) {
        cells.push(
          `<td class="cell-subject bg-subject" title="${escapeHtml(d.subject)}">${formatSubjectHtml(
            d.subject,
            isJunior
          )}</td>`
        );
        cells.push(`<td class="cell-room bg-room" title="${escapeHtml(d.room)}">${escapeHtml(d.room)}</td>`);
      }
      bodyRows.push(`<tr>${cells.join('')}</tr>`);
    });

    // Класс без уроков всё равно должен быть виден на киоске — иначе он
    // просто исчезнет из таблицы. Рисуем одну пустую строку с названием класса.
    if (cls.lessons.length === 0) {
      const cells = [
        `<td class="cell-class" title="${escapeHtml(cls.name)}">${escapeHtml(cls.name)}</td>`,
        '<td class="cell-lesson"></td>',
      ];
      for (let i = 0; i < days.length; i++) {
        cells.push('<td class="cell-subject bg-subject"></td>', '<td class="cell-room bg-room"></td>');
      }
      bodyRows.push(`<tr>${cells.join('')}</tr>`);
    }
  });

  return `<table class="sched ${id}">${COLGROUP}<tbody>${row1}${row2}${bodyRows.join('')}</tbody></table>`;
}

function renderViewSwitch(activeView, programs) {
  if (!Array.isArray(programs) || programs.length === 0) return '';
  const items = programs.map((item) => ({
    id: item.id,
    label: item.label,
    href: `/kiosk?program=${encodeURIComponent(item.id)}`,
  }));
  items.push({ id: 'teachers', label: 'Учителя', href: '/kiosk/teachers' });

  return `<nav class="program-switch" aria-label="Тип расписания">${items
    .map(
      (item) =>
        `<a class="program-btn${item.id === activeView ? ' active' : ''}" href="${item.href}">${escapeHtml(
          item.label
        )}</a>`
    )
    .join('')}</nav>`;
}

function generateScheduleHtml(schedule, { revision, program, programs } = {}) {
  const heading =
    program === 'junior'
      ? 'Расклад заняткаў пачатковай школы'
      : 'Расклад заняткаў старшай школы';

  const programSwitch = renderViewSwitch(program, programs);

  const tabButtons = schedule.sheets
    .map(
      (s, i) =>
        `<button class="tabbtn${i === 0 ? ' active' : ''}" data-target="${s.id}">${escapeHtml(s.label)}</button>`
    )
    .join('');

  const panels = schedule.sheets
    .map(
      (s, i) =>
        `<div class="tabpanel${i === 0 ? ' active' : ''}" id="${s.id}"><div class="table-wrap">${renderSheetTable(
          s,
          program === 'junior'
        )}</div></div>`
    )
    .join('\n');

  const autoRefreshScript =
    revision === undefined
      ? ''
      : `
<script>
  (function () {
    var initialRevision = ${JSON.stringify(String(revision))};
    async function checkForUpdates() {
      try {
        var response = await fetch('/kiosk/revision', { cache: 'no-store' });
        if (!response.ok) return;
        var data = await response.json();
        if (String(data.revision) !== initialRevision) window.location.reload();
      } catch (err) {
        // Если сервер временно недоступен, оставляем текущее расписание на экране.
      }
    }
    window.setInterval(checkForUpdates, 5000);
    document.addEventListener('visibilitychange', function () {
      if (!document.hidden) checkForUpdates();
    });
  })();
</script>`;

  return `<!DOCTYPE html>
<html lang="be">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${heading}</title>
<style>
${KIOSK_STYLES}
</style>
</head>
<body>
<h1>${heading}</h1>
${programSwitch}
<div class="tabs">
${tabButtons}
</div>
${panels}
<script>
  document.querySelectorAll('.tabbtn').forEach(function (btn) {
    btn.addEventListener('click', function () {
      document.querySelectorAll('.tabbtn').forEach(b => b.classList.remove('active'));
      document.querySelectorAll('.tabpanel').forEach(p => p.classList.remove('active'));
      btn.classList.add('active');
      document.getElementById(btn.dataset.target).classList.add('active');
    });
  });
</script>
${autoRefreshScript}
</body>
</html>
  `;
}

function generateTeachersHtml({ days, teachers }, { revision, programs } = {}) {
  const heading = 'Расклад заняткаў настаўнікаў';
  const viewSwitch = renderViewSwitch('teachers', programs);
  const totalColumns = 2 + days.reduce((sum, day) => sum + day.lessonCount, 0);

  const colgroup = `<colgroup><col class="t-num"><col class="t-name">${days
    .map((day) => '<col class="t-cell">'.repeat(day.lessonCount))
    .join('')}</colgroup>`;

  const dayHeaders = days
    .map(
      (day) =>
        `<th colspan="${day.lessonCount}" class="cell-header cell-day teacher-day">${escapeHtml(
          day.name
        )}</th>`
    )
    .join('');

  const lessonHeaders = days
    .flatMap((day) =>
      Array.from(
        { length: day.lessonCount },
        (_, index) =>
          `<th class="cell-header cell-subhead teacher-lesson-head">${index + 1}</th>`
      )
    )
    .join('');

  const teacherRows = teachers
    .map((teacher, teacherIndex) => {
      const cells = new Map(
        teacher.cells.map((cell) => [`${cell.dayIndex}-${cell.lessonNumber}`, cell.className])
      );
      const lessonCells = days
        .flatMap((day, dayIndex) =>
          Array.from({ length: day.lessonCount }, (_, lessonIndex) => {
            const lessonNumber = lessonIndex + 1;
            const value = cells.get(`${dayIndex}-${lessonNumber}`) || '';
            return `<td class="teacher-cell${value ? ' has-class' : ''}" title="${escapeHtml(
              value
            )}">${value ? escapeHtml(value) : '&nbsp;'}</td>`;
          })
        )
        .join('');

      return (
        `<tr><td class="teacher-number">${teacherIndex + 1}</td>` +
        `<td class="teacher-name">${escapeHtml(teacher.name)}</td>${lessonCells}</tr>`
      );
    })
    .join('');

  const emptyRow =
    teachers.length === 0
      ? `<tr><td colspan="${totalColumns}" class="teacher-empty">Учителей пока нет</td></tr>`
      : '';

  const autoRefreshScript =
    revision === undefined
      ? ''
      : `
<script>
  (function () {
    var initialRevision = ${JSON.stringify(String(revision))};
    async function checkForUpdates() {
      try {
        var response = await fetch('/kiosk/revision', { cache: 'no-store' });
        if (!response.ok) return;
        var data = await response.json();
        if (String(data.revision) !== initialRevision) window.location.reload();
      } catch (err) {
        // Оставляем последнюю загруженную таблицу, пока сервер недоступен.
      }
    }
    window.setInterval(checkForUpdates, 5000);
  })();
</script>`;

  return `<!DOCTYPE html>
<html lang="be">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${heading}</title>
<style>
${KIOSK_STYLES}
</style>
</head>
<body>
<h1>${heading}</h1>
${viewSwitch}
<div class="table-wrap teachers-wrap">
<table class="sched teachers">${colgroup}<tbody>
<tr><th rowspan="2" class="cell-header teacher-num-head" title="#">#</th><th rowspan="2" class="cell-header teacher-name-head" title="Настаўнік">Настаўнік</th>${dayHeaders}</tr>
<tr>${lessonHeaders}</tr>
${teacherRows}${emptyRow}
</tbody></table>
</div>
${autoRefreshScript}
</body>
</html>
`;
}

module.exports = { generateScheduleHtml, generateTeachersHtml };
