'use strict';

/**
 * Парсер исходного index.html (экспорт из Excel/LibreOffice) в JSON-модель расписания.
 * Специально написан без внешних HTML-библиотек (cheerio и т.п.), потому что
 * исходная разметка машинно-сгенерированная и очень регулярная — регулярных
 * выражений достаточно, и не нужно тянуть лишнюю зависимость.
 *
 * Модель:
 * {
 *   sheets: [
 *     {
 *       id: "sheet0",
 *       label: "5 класы",
 *       days: ["Панядзелак", "Аўторак", "Серада", "Чацвер", "Пятніца"],
 *       classes: [
 *         {
 *           name: "5А",
 *           lessons: [
 *             { number: "1", days: [ { day: "Панядзелак", subject: "...", room: "..." }, ... ] },
 *             ...
 *           ]
 *         }
 *       ]
 *     }
 *   ]
 * }
 */

function decodeEntities(str) {
  return str
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ');
}

function getAttr(tag, name) {
  const m = tag.match(new RegExp(name + '="([^"]*)"'));
  return m ? decodeEntities(m[1]) : null;
}

// Разбивает строку HTML одной таблицы на массив строк <tr>, каждая — массив ячеек с метаданными.
function parseTableRows(tableHtml) {
  const trRe = /<tr>(.*?)<\/tr>/gs;
  const cellRe = /<(td|th)([^>]*)>(.*?)<\/\1>/gs;
  const rows = [];
  let trMatch;
  while ((trMatch = trRe.exec(tableHtml))) {
    const rowHtml = trMatch[1];
    const cells = [];
    let cellMatch;
    cellRe.lastIndex = 0;
    while ((cellMatch = cellRe.exec(rowHtml))) {
      const [, tag, attrs, inner] = cellMatch;
      cells.push({
        tag,
        className: getAttr(attrs, 'class') || '',
        rowspan: getAttr(attrs, 'rowspan'),
        colspan: getAttr(attrs, 'colspan'),
        text: decodeEntities(inner.replace(/<[^>]+>/g, '')).trim(),
      });
    }
    rows.push(cells);
  }
  return rows;
}

function parseSheet(id, label, tableHtml) {
  const rows = parseTableRows(tableHtml);
  const dayHeaderRow = rows[0];
  const days = dayHeaderRow.filter((c) => c.className.includes('cell-day')).map((c) => c.text);
  const dataRows = rows.slice(2); // пропускаем строку дней и строку "Прадмет/каб."

  const classes = [];
  let currentClass = null;
  let rowspanLeft = 0;

  for (const row of dataRows) {
    const firstCell = row[0];

    // Визуальная строка-разделитель между классами: <td class="cell-class"></td> без
    // rowspan и без текста. Она существует только для красоты в оригинальной вёрстке
    // (Excel/LibreOffice export) и не несёт данных — пропускаем её целиком, а не
    // превращаем в "класс" с пустым именем.
    if (rowspanLeft === 0 && firstCell.className.includes('cell-class') && !firstCell.rowspan) {
      continue;
    }

    let idx = 0;

    if (rowspanLeft === 0) {
      const classCell = row[idx++];
      currentClass = { name: classCell.text, lessons: [] };
      classes.push(currentClass);
      rowspanLeft = parseInt(classCell.rowspan || '1', 10);
    }

    const lessonNumberCell = row[idx++];
    const lesson = { number: lessonNumberCell.text, days: [] };

    let dayIndex = 0;
    while (idx < row.length) {
      const subjectCell = row[idx++];
      const roomCell = row[idx++];
      lesson.days.push({
        day: days[dayIndex++],
        subject: subjectCell.text,
        room: roomCell.text,
      });
    }

    currentClass.lessons.push(lesson);
    rowspanLeft -= 1;
  }

  return { id, label, days, classes };
}

function parseScheduleHtml(html) {
  const tabRe = /<button class="tabbtn( active)?" data-target="(sheet\d+)">(.*?)<\/button>/g;
  const labels = {};
  let m;
  while ((m = tabRe.exec(html))) {
    labels[m[2]] = decodeEntities(m[3]);
  }

  const panelRe = /<div class="tabpanel( active)?" id="(sheet\d+)"><div class="table-wrap">(<table.*?<\/table>)<\/div><\/div>/gs;
  const sheets = [];
  let pm;
  while ((pm = panelRe.exec(html))) {
    const id = pm[2];
    const tableHtml = pm[3];
    sheets.push(parseSheet(id, labels[id] || id, tableHtml));
  }

  return { sheets };
}

module.exports = { parseScheduleHtml };
