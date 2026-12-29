'use strict';

// Проверка структуры расписания. Используется при чтении, записи, импорте и
// откате, чтобы некорректные данные не попали в PostgreSQL и не сломали киоск.

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '';
}

function validateSchedule(schedule) {
  if (!isObject(schedule)) {
    return { error: 'расписание должно быть объектом' };
  }
  if (!Array.isArray(schedule.sheets)) {
    return { error: 'поле sheets должно быть массивом' };
  }

  const errors = [];
  const sheetIds = new Set();

  schedule.sheets.forEach((sheet, sheetIndex) => {
    const sheetPath = `sheets[${sheetIndex}]`;

    if (!isObject(sheet)) {
      errors.push(`${sheetPath}: должен быть объектом`);
      return;
    }

    if (!isNonEmptyString(sheet.id)) {
      errors.push(`${sheetPath}.id: должен быть непустой строкой`);
    } else if (sheetIds.has(sheet.id)) {
      errors.push(`${sheetPath}.id: повторяется ("${sheet.id}")`);
    } else {
      sheetIds.add(sheet.id);
    }

    if (!isNonEmptyString(sheet.label)) {
      errors.push(`${sheetPath}.label: должен быть непустой строкой`);
    }

    if (!Array.isArray(sheet.days) || sheet.days.length === 0) {
      errors.push(`${sheetPath}.days: должен быть непустым массивом`);
    } else if (!sheet.days.every(isNonEmptyString)) {
      errors.push(`${sheetPath}.days: все дни должны быть непустыми строками`);
    }

    if (!Array.isArray(sheet.classes)) {
      errors.push(`${sheetPath}.classes: должен быть массивом`);
      return;
    }

    const classNames = new Set();

    sheet.classes.forEach((cls, classIndex) => {
      const classPath = `${sheetPath}.classes[${classIndex}]`;

      if (!isObject(cls)) {
        errors.push(`${classPath}: должен быть объектом`);
        return;
      }

      if (!isNonEmptyString(cls.name)) {
        errors.push(`${classPath}.name: должен быть непустой строкой`);
      } else if (classNames.has(cls.name)) {
        errors.push(`${classPath}.name: повторяется ("${cls.name}")`);
      } else {
        classNames.add(cls.name);
      }

      if (!Array.isArray(cls.lessons)) {
        errors.push(`${classPath}.lessons: должен быть массивом`);
        return;
      }

      const lessonNumbers = new Set();

      cls.lessons.forEach((lesson, lessonIndex) => {
        const lessonPath = `${classPath}.lessons[${lessonIndex}]`;

        if (!isObject(lesson)) {
          errors.push(`${lessonPath}: должен быть объектом`);
          return;
        }

        const number = typeof lesson.number === 'number' ? String(lesson.number) : lesson.number;
        if (!isNonEmptyString(number)) {
          errors.push(`${lessonPath}.number: должен быть непустой строкой или числом`);
        } else if (lessonNumbers.has(number)) {
          errors.push(`${lessonPath}.number: повторяется ("${number}")`);
        } else {
          lessonNumbers.add(number);
        }

        if (!Array.isArray(lesson.days)) {
          errors.push(`${lessonPath}.days: должен быть массивом`);
          return;
        }

        if (Array.isArray(sheet.days) && lesson.days.length !== sheet.days.length) {
          errors.push(
            `${lessonPath}.days: ожидается ${sheet.days.length} дней, получено ${lesson.days.length}`
          );
        }

        lesson.days.forEach((dayEntry, dayIndex) => {
          const dayPath = `${lessonPath}.days[${dayIndex}]`;

          if (!isObject(dayEntry)) {
            errors.push(`${dayPath}: должен быть объектом`);
            return;
          }
          if (Array.isArray(sheet.days) && dayEntry.day !== sheet.days[dayIndex]) {
            errors.push(
              `${dayPath}.day: ожидается "${sheet.days[dayIndex]}", получено "${dayEntry.day}"`
            );
          }
          if (typeof dayEntry.subject !== 'string') {
            errors.push(`${dayPath}.subject: должен быть строкой`);
          }
          if (typeof dayEntry.room !== 'string') {
            errors.push(`${dayPath}.room: должен быть строкой`);
          }
        });
      });
    });
  });

  if (errors.length > 0) {
    const shown = errors.slice(0, 8).join('; ');
    return {
      error: errors.length > 8 ? `${shown}; и ещё ${errors.length - 8} ошибок` : shown,
    };
  }

  return {};
}

function assertValidSchedule(schedule) {
  const { error } = validateSchedule(schedule);
  if (error) {
    throw new Error(`Некорректная структура расписания: ${error}`);
  }
}

module.exports = { validateSchedule, assertValidSchedule };
