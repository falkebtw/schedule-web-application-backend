'use strict';

const path = require('path');

// SCHEDULE_DATA_DIR используется тестами и нестандартными установками.
// В обычном запуске данные лежат рядом с приложением, в schedule-backend/data.
const DATA_DIR = process.env.SCHEDULE_DATA_DIR
  ? path.resolve(process.env.SCHEDULE_DATA_DIR)
  : path.join(__dirname, '..', 'data');

const LEGACY_SCHEDULE_PATH = path.join(DATA_DIR, 'schedule.json');
const LEGACY_HISTORY_DIR = path.join(DATA_DIR, 'history');
const LEGACY_MANIFEST_PATH = path.join(LEGACY_HISTORY_DIR, 'manifest.json');
const LEGACY_OPERATIONS_PATH = path.join(DATA_DIR, 'operations.json');
const JUNIOR_TEMPLATE_PATH = path.join(__dirname, '..', 'templates', 'junior-schedule.xlsx');
const TEACHER_TEMPLATE_PATH = path.join(__dirname, '..', 'templates', 'teachers.xlsx');

module.exports = {
  DATA_DIR,
  LEGACY_SCHEDULE_PATH,
  LEGACY_HISTORY_DIR,
  LEGACY_MANIFEST_PATH,
  LEGACY_OPERATIONS_PATH,
  JUNIOR_TEMPLATE_PATH,
  TEACHER_TEMPLATE_PATH,
};
