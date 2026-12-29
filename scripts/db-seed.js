'use strict';

require('dotenv').config();

const { seedIfEmpty, seedJuniorIfEmpty } = require('../src/dataStore');
const { seedTeachersIfEmpty } = require('../src/teacherStore');
const { closeDatabase } = require('../src/database');

(async () => {
  try {
    const result = await seedIfEmpty();
    if (result.seeded) {
      console.log('[db] начальные данные импортированы из старого JSON-архива');
    } else {
      console.log('[db] данные уже есть, импорт не требуется');
    }

    const junior = await seedJuniorIfEmpty();
    if (junior.seeded) {
      console.log('[db] расписание младших классов импортировано из шаблона');
    }

    const teachers = await seedTeachersIfEmpty();
    if (teachers.seeded) {
      console.log('[db] расписание учителей импортировано из шаблона');
    }
  } catch (err) {
    console.error(`[db] не удалось заполнить базу: ${err.message}`);
    process.exitCode = 1;
  } finally {
    await closeDatabase().catch((err) => {
      console.error(`[db] не удалось закрыть пул: ${err.message}`);
    });
  }
})();
