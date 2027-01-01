'use strict';

require('dotenv').config();

const crypto = require('crypto');
const express = require('express');
const cors = require('cors');
const multer = require('multer');
const {
  loadSchedule,
  getScheduleSnapshot,
  withScheduleWrite,
  importSchedule,
  listHistory,
  deleteHistoryEntry,
  rollbackTo,
  findCell,
  addClass,
  removeClass,
  addLesson,
  removeLesson,
  getRevision,
} = require('./dataStore');
const { parseScheduleImport } = require('./parseXlsx');
const { generateScheduleHtml, generateTeachersHtml } = require('./generateHtml');
const { operationStore, fingerprintPayload } = require('./operationStore');
const { getPool, closeDatabase } = require('./database');
const { PROGRAMS, DEFAULT_PROGRAM, isProgram } = require('./programs');
const {
  isValidCellPosition,
  getTeachersSnapshot,
  addTeacher,
  deleteTeacher,
  setTeacherCell,
} = require('./teacherStore');
const {
  authenticate,
  createSession,
  getSession,
  revokeSession,
  getConfiguredUsers,
} = require('./auth');

const locks = require('./cellLocks');
const app = express();

const API_KEY = (process.env.API_KEY || '').trim();
const REQUESTED_HOST = process.env.HOST || '0.0.0.0';
const IS_LOOPBACK_HOST =
  REQUESTED_HOST === '127.0.0.1' || REQUESTED_HOST === 'localhost' || REQUESTED_HOST === '::1';

// Без токена не выставляем API в локальную сеть: если HOST указан как 0.0.0.0
// (или конкретный интерфейс), принудительно слушаем только loopback.
// Для доступа с других компьютеров нужно задать API_KEY.
const HOST = API_KEY || IS_LOOPBACK_HOST ? REQUESTED_HOST : '127.0.0.1';

// ---------------------------------------------------------------------------
// CORS
// ---------------------------------------------------------------------------
// Разрешаем запросы без Origin (curl, nginx-proxy, same-origin), локальный
// Vite, тот же хост и явно перечисленные CORS_ORIGINS. В Docker браузер
// обращается к API через nginx того же frontend-контейнера, поэтому запросы
// для браузера выглядят same-origin.
const DEFAULT_CORS_ORIGINS = [
  'http://localhost:5173',
  'http://127.0.0.1:5173',
  'http://localhost:4173',
  'http://127.0.0.1:4173',
];

const configuredCorsOrigins = (process.env.CORS_ORIGINS || '')
  .split(',')
  .map((value) => value.trim())
  .filter(Boolean);
const allowedCorsOrigins = new Set([...DEFAULT_CORS_ORIGINS, ...configuredCorsOrigins]);

function isSameHostOrigin(origin, req) {
  try {
    const url = new URL(origin);
    const requestHost = (req.headers.host || '').replace(/:\d+$/, '');
    return (
      url.hostname === requestHost ||
      url.hostname === 'localhost' ||
      url.hostname === '127.0.0.1'
    );
  } catch (err) {
    return false;
  }
}

function isOriginAllowed(origin, req) {
  if (!origin) return true;
  return allowedCorsOrigins.has(origin) || isSameHostOrigin(origin, req);
}

app.use((req, res, next) => {
  cors({
    origin(origin, callback) {
      if (!origin) return callback(null, false);
      callback(null, isOriginAllowed(origin, req) ? origin : false);
    },
    methods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'X-API-Key', 'X-Session-Token'],
    maxAge: 600,
  })(req, res, next);
});

app.options('*', (req, res) => {
  res.sendStatus(204);
});

const asyncHandler = (handler) => (req, res, next) =>
  Promise.resolve(handler(req, res, next)).catch(next);

// Health-check доступен без API-ключа и сессии. Он проверяет и HTTP-сервер,
// и соединение с PostgreSQL.
app.get(
  '/api/health',
  asyncHandler(async (req, res) => {
    try {
      await getPool().query('SELECT 1');
      res.json({ ok: true, apiKeyRequired: Boolean(API_KEY), sessionRequired: true, database: 'ok' });
    } catch (err) {
      console.error(`[health] PostgreSQL недоступен: ${err.message}`);
      res.status(503).json({
        ok: false,
        apiKeyRequired: Boolean(API_KEY),
        sessionRequired: true,
        database: 'unavailable',
      });
    }
  })
);

// ---------------------------------------------------------------------------
// Авторизация
// ---------------------------------------------------------------------------
function tokensEqual(a, b) {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

app.use(express.json({ limit: '1mb' }));

// API-ключ приходит из .env frontend в заголовке X-API-Key. Он не вводится
// пользователем на странице входа. Ключ не заменяет логин/пароль: после него
// всё равно нужна сессия конкретного пользователя.
if (API_KEY) {
  app.use('/api', (req, res, next) => {
    const provided = req.get('X-API-Key') || '';
    if (!provided || !tokensEqual(provided, API_KEY)) {
      return res.status(401).json({ error: 'Неверный или отсутствующий API-ключ' });
    }
    next();
  });
}

app.post(
  '/api/login',
  asyncHandler(async (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const user = authenticate(body.username, body.password);
    if (!user) {
      return res.status(401).json({ error: 'Неверный логин или пароль' });
    }
    res.json({ ok: true, ...createSession(user) });
  })
);

// Для всех остальных /api-методов нужна действующая сессия. Она выдаётся
// после логина и хранится только в sessionStorage вкладки.
app.use('/api', (req, res, next) => {
  const token = req.get('X-Session-Token') || '';
  const user = getSession(token);
  if (!user) {
    return res.status(401).json({ error: 'Требуется вход в систему' });
  }
  req.user = user;
  req.sessionToken = token;
  next();
});

app.get('/api/session', (req, res) => {
  res.json({ username: req.user.username, program: req.user.program });
});

app.post('/api/logout', (req, res) => {
  revokeSession(req.sessionToken);
  res.json({ ok: true });
});

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024, files: 1 },
  fileFilter(req, file, callback) {
    if (!/\.xlsx$/i.test(file.originalname)) {
      return callback(new Error('Ожидается файл Excel с расширением .xlsx'));
    }
    callback(null, true);
  },
});

// ---------------------------------------------------------------------------
// Идемпотентность и общие ответы
// ---------------------------------------------------------------------------

const OPERATION_ID_RE = /^[A-Za-z0-9_-]{8,128}$/;

function readProgram(value, fallback = DEFAULT_PROGRAM) {
  if (value === undefined || value === null || value === '') {
    return { program: fallback };
  }
  if (typeof value !== 'string' || !isProgram(value)) {
    return { error: `Неизвестный тип расписания "${String(value)}"` };
  }
  return { program: value };
}

// Пользователь может работать только со своей программой. Если клиент явно
// передал другую — сразу отказываем, а не молча подменяем.
function programForRequest(req, res, requested) {
  if (
    requested !== undefined &&
    requested !== null &&
    requested !== '' &&
    requested !== req.user.program
  ) {
    res.status(403).json({ error: 'Нет доступа к расписанию другого раздела' });
    return null;
  }
  return req.user.program;
}

function readOperationId(value) {
  if (value === undefined || value === null || value === '') {
    return { operationId: null };
  }
  if (typeof value !== 'string' || !OPERATION_ID_RE.test(value)) {
    return {
      error:
        'operationId должен быть строкой из 8–128 латинских букв, цифр, дефисов или подчёркиваний',
    };
  }
  return { operationId: value };
}

// Возвращает true, если запрос уже был успешно выполнен ранее и ответ отправлен.
// Повтор с тем же operationId не применяет изменение второй раз.
async function replayCompletedOperation(res, { operationId, scope, fingerprint, program }) {
  if (!operationId) return false;
  const previous = await operationStore.get(operationId);
  if (!previous) return false;

  if (previous.scope !== scope || previous.fingerprint !== fingerprint) {
    res.status(409).json({
      error: 'operationId уже использован для другой операции',
    });
    return true;
  }

  const snapshot = await getScheduleSnapshot(program);
  res.json({
    ok: true,
    program: snapshot.program,
    schedule: snapshot.schedule,
    revision: snapshot.revision,
    operationId,
    replayed: true,
  });
  return true;
}

function sendMutationSuccess(res, { program, schedule, revision }, extra = {}) {
  res.json({ ok: true, program, schedule, revision, ...extra });
}

function operationFor(operationId, scope, fingerprint) {
  return operationId ? { id: operationId, scope, fingerprint } : null;
}

async function replayTeacherOperation(res, { operationId, scope, fingerprint }) {
  if (!operationId) return false;
  const previous = await operationStore.get(operationId);
  if (!previous) return false;

  if (previous.scope !== scope || previous.fingerprint !== fingerprint) {
    res.status(409).json({
      error: 'operationId уже использован для другой операции',
    });
    return true;
  }

  const snapshot = await getTeachersSnapshot();
  res.json({
    ok: true,
    days: snapshot.days,
    teachers: snapshot.teachers,
    revision: snapshot.revision,
    operationId,
    replayed: true,
  });
  return true;
}

// ---------------------------------------------------------------------------
// API расписания
// ---------------------------------------------------------------------------

app.get(
  '/api/schedule',
  asyncHandler(async (req, res) => {
    const program = programForRequest(req, res, req.query.program);
    if (!program) return;
    try {
      const snapshot = await getScheduleSnapshot(program);
      res.json(snapshot);
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Не удалось прочитать расписание' });
    }
  })
);

app.get('/api/cell-locks', asyncHandler(async (req, res) => {
  res.set('Cache-Control', 'no-store').json(await locks.list(req.user.program));
}));

app.post('/api/cell-locks', asyncHandler(async (req, res) => {
  const { action, token, cell = {} } = req.body || {};
  const result = await locks.change(action, req.sessionToken, token, async client => {
    if (cell?.field === 'teacher') {
      if (!Number.isInteger(cell.teacherId) || !isValidCellPosition(cell.dayIndex, cell.lessonNumber)) {
        throw new locks.LockError('Недопустимая ячейка учителя', 400);
      }
      const teacher = await client.query('SELECT id FROM teachers WHERE id=$1', [cell.teacherId]);
      if (!teacher.rows.length) throw new locks.LockError('Учитель не найден', 404);
      return { key: locks.teacherKey(cell), value: await locks.teacherValue(client, cell) };
    }
    if (!['subject', 'room'].includes(cell?.field)) throw new locks.LockError('Укажите поле', 400);
    if (cell.program !== req.user.program) throw new locks.LockError('Нет доступа к разделу', 403);
    const schedule = await loadSchedule(cell.program, client);
    const { dayEntry, error } = findCell(schedule, cell);
    if (error) throw new locks.LockError(error, 404);
    return { key: locks.classKey(cell.program, cell, cell.field), value: dayEntry[cell.field] };
  });
  res.json(result);
}));

app.patch(
  '/api/schedule/cell',
  asyncHandler(async (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const { sheetId, className, lessonNumber, day, subject, room } = body;

    const program = programForRequest(req, res, body.program);
    if (!program) return;

    const operation = readOperationId(body.operationId);
    if (operation.error) return res.status(400).json({ error: operation.error });

    const scope = 'PATCH /api/schedule/cell';
    const fingerprint = fingerprintPayload({
      program,
      sheetId,
      className,
      lessonNumber,
      day,
      subject,
      room,
    });
    if (
      await replayCompletedOperation(res, {
        operationId: operation.operationId,
        scope,
        fingerprint,
        program,
      })
    ) {
      return;
    }

    if (!sheetId || !className || lessonNumber === undefined || !day) {
      return res.status(400).json({ error: 'sheetId, className, lessonNumber и day обязательны' });
    }
    if (subject !== undefined && typeof subject !== 'string') {
      return res.status(400).json({ error: 'subject должен быть строкой' });
    }
    if (room !== undefined && typeof room !== 'string') {
      return res.status(400).json({ error: 'room должен быть строкой' });
    }

    if ((subject === undefined) === (room === undefined)) {
      return res.status(400).json({ error: 'Изменяйте только одно поле за раз' });
    }
    const field = subject !== undefined ? 'subject' : 'room';
    try {
      const result = await withScheduleWrite(
        program,
        (schedule) => {
          const { dayEntry, error } = findCell(schedule, {
            sheetId,
            className,
            lessonNumber,
            day,
          });
          if (error) return { error };
          if (subject !== undefined) dayEntry.subject = subject;
          if (room !== undefined) dayEntry.room = room;
          return {};
        },
        {
          operation: operationFor(operation.operationId, scope, fingerprint),
          guard: async (client, schedule) => {
            const { dayEntry, error } = findCell(schedule, body);
            if (error) throw new locks.LockError(error, 404);
            await locks.consume(client, locks.classKey(program, body, field),
              { token: body.lockToken, session: req.sessionToken }, dayEntry[field]);
          },
        }
      );

      if (result.error) {
        return res.status(404).json({ error: result.error });
      }
      sendMutationSuccess(res, result, { operationId: operation.operationId });
    } catch (err) {
      if (err instanceof locks.LockError) throw err;
      console.error(err);
      res.status(500).json({ error: 'Не удалось сохранить изменения' });
    }
  })
);

app.post(
  '/api/schedule/class',
  asyncHandler(async (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const { sheetId, className } = body;

    const program = programForRequest(req, res, body.program);
    if (!program) return;

    const operation = readOperationId(body.operationId);
    if (operation.error) return res.status(400).json({ error: operation.error });

    const scope = 'POST /api/schedule/class';
    const fingerprint = fingerprintPayload({ program, sheetId, className });
    if (
      await replayCompletedOperation(res, {
        operationId: operation.operationId,
        scope,
        fingerprint,
        program,
      })
    ) {
      return;
    }

    if (!sheetId || !className) {
      return res.status(400).json({ error: 'sheetId и className обязательны' });
    }

    try {
      const result = await withScheduleWrite(
        program,
        (schedule) => addClass(schedule, { sheetId, className }),
        { operation: operationFor(operation.operationId, scope, fingerprint) }
      );
      if (result.error) {
        return res.status(result.status || 400).json({ error: result.error });
      }
      sendMutationSuccess(res, result, {
        operationId: operation.operationId,
        className: result.className,
      });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Не удалось добавить класс' });
    }
  })
);

app.delete(
  '/api/schedule/class',
  asyncHandler(async (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const { sheetId, className } = body;

    const program = programForRequest(req, res, body.program);
    if (!program) return;

    const operation = readOperationId(body.operationId);
    if (operation.error) return res.status(400).json({ error: operation.error });

    const scope = 'DELETE /api/schedule/class';
    const fingerprint = fingerprintPayload({ program, sheetId, className });
    if (
      await replayCompletedOperation(res, {
        operationId: operation.operationId,
        scope,
        fingerprint,
        program,
      })
    ) {
      return;
    }

    if (!sheetId || !className) {
      return res.status(400).json({ error: 'sheetId и className обязательны' });
    }

    try {
      const result = await withScheduleWrite(
        program,
        (schedule) => removeClass(schedule, { sheetId, className }),
        {
          guard: client => locks.ensureFree(client, [program, sheetId, className]),
          snapshotReason: `Удаление класса «${className}»`,
          operation: operationFor(operation.operationId, scope, fingerprint),
        }
      );
      if (result.error) {
        return res.status(result.status || 404).json({ error: result.error });
      }
      sendMutationSuccess(res, result, { operationId: operation.operationId });
    } catch (err) {
      if (err instanceof locks.LockError) throw err;
      console.error(err);
      res.status(500).json({ error: 'Не удалось удалить класс' });
    }
  })
);

app.post(
  '/api/schedule/lesson',
  asyncHandler(async (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const { sheetId, className, day, subject, room } = body;

    const program = programForRequest(req, res, body.program);
    if (!program) return;

    const operation = readOperationId(body.operationId);
    if (operation.error) return res.status(400).json({ error: operation.error });

    const scope = 'POST /api/schedule/lesson';
    const fingerprint = fingerprintPayload({
      program,
      sheetId,
      className,
      day,
      subject,
      room,
    });
    if (
      await replayCompletedOperation(res, {
        operationId: operation.operationId,
        scope,
        fingerprint,
        program,
      })
    ) {
      return;
    }

    if (!sheetId || !className) {
      return res.status(400).json({ error: 'sheetId и className обязательны' });
    }

    try {
      const result = await withScheduleWrite(
        program,
        (schedule) => addLesson(schedule, { sheetId, className, day, subject, room }),
        { operation: operationFor(operation.operationId, scope, fingerprint) }
      );
      if (result.error) return res.status(404).json({ error: result.error });
      sendMutationSuccess(res, result, { operationId: operation.operationId });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Не удалось добавить урок' });
    }
  })
);

app.delete(
  '/api/schedule/lesson',
  asyncHandler(async (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const { sheetId, className, lessonNumber } = body;

    const program = programForRequest(req, res, body.program);
    if (!program) return;

    const operation = readOperationId(body.operationId);
    if (operation.error) return res.status(400).json({ error: operation.error });

    const scope = 'DELETE /api/schedule/lesson';
    const fingerprint = fingerprintPayload({ program, sheetId, className, lessonNumber });
    if (
      await replayCompletedOperation(res, {
        operationId: operation.operationId,
        scope,
        fingerprint,
        program,
      })
    ) {
      return;
    }

    if (!sheetId || !className || lessonNumber === undefined) {
      return res.status(400).json({ error: 'sheetId, className и lessonNumber обязательны' });
    }

    try {
      const result = await withScheduleWrite(
        program,
        (schedule) => removeLesson(schedule, { sheetId, className, lessonNumber }),
        {
          guard: client => locks.ensureFree(client, [program, sheetId, className]),
          snapshotReason: `Удаление урока №${lessonNumber} (${className})`,
          operation: operationFor(operation.operationId, scope, fingerprint),
        }
      );
      if (result.error) return res.status(404).json({ error: result.error });
      sendMutationSuccess(res, result, { operationId: operation.operationId });
    } catch (err) {
      if (err instanceof locks.LockError) throw err;
      console.error(err);
      res.status(500).json({ error: 'Не удалось удалить урок' });
    }
  })
);

app.post(
  '/api/schedule/import',
  upload.single('file'),
  asyncHandler(async (req, res) => {
    if (!req.file) {
      return res
        .status(400)
        .json({ error: 'Файл не получен (поле формы должно называться "file")' });
    }

    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const operation = readOperationId(body.operationId);
    if (operation.error) return res.status(400).json({ error: operation.error });

    let parsed;
    try {
      parsed = parseScheduleImport(req.file.buffer);
    } catch (err) {
      console.error(err);
      return res.status(422).json({ error: 'Не удалось разобрать файл: ' + err.message });
    }

    const { program, schedule } = parsed;
    if (program !== req.user.program) {
      return res.status(403).json({
        error: 'Этот пользователь может импортировать только своё расписание',
      });
    }
    if (!schedule.sheets.length) {
      return res.status(422).json({
        error: 'Не удалось найти ни одной параллели в файле — проверьте структуру таблицы',
      });
    }

    const scope = 'POST /api/schedule/import';
    const fileSha256 = crypto.createHash('sha256').update(req.file.buffer).digest('hex');
    const fingerprint = fingerprintPayload({ program, fileSha256 });
    if (
      await replayCompletedOperation(res, {
        operationId: operation.operationId,
        scope,
        fingerprint,
        program,
      })
    ) {
      return;
    }

    try {
      const result = await importSchedule(program, schedule, {
        operation: operationFor(operation.operationId, scope, fingerprint),
      });
      sendMutationSuccess(res, result, { operationId: operation.operationId });
    } catch (err) {
      if (err instanceof locks.LockError) throw err;
      console.error(err);
      res.status(500).json({ error: 'Не удалось сохранить импортированное расписание' });
    }
  })
);

app.get(
  '/api/schedule/history',
  asyncHandler(async (req, res) => {
    const program = programForRequest(req, res, req.query.program);
    if (!program) return;
    try {
      res.json(await listHistory(program));
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Не удалось прочитать историю версий' });
    }
  })
);

app.delete(
  '/api/schedule/history',
  asyncHandler(async (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const { id } = body;

    const program = programForRequest(req, res, body.program);
    if (!program) return;

    const operation = readOperationId(body.operationId);
    if (operation.error) return res.status(400).json({ error: operation.error });

    const scope = 'DELETE /api/schedule/history';
    const fingerprint = fingerprintPayload({ program, id });
    if (operation.operationId) {
      const previous = await operationStore.get(operation.operationId);
      if (previous) {
        if (previous.scope !== scope || previous.fingerprint !== fingerprint) {
          return res.status(409).json({
            error: 'operationId уже использован для другой операции',
          });
        }
        return res.json({
          ok: true,
          program,
          id,
          operationId: operation.operationId,
          replayed: true,
        });
      }
    }

    if (!id) return res.status(400).json({ error: 'id обязателен' });

    try {
      const result = await deleteHistoryEntry(program, id, {
        operation: operationFor(operation.operationId, scope, fingerprint),
      });
      if (result.error) {
        return res.status(result.status || 404).json({ error: result.error });
      }
      res.json({
        ok: true,
        program,
        id: result.id,
        operationId: operation.operationId,
      });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Не удалось удалить снимок истории' });
    }
  })
);

app.post(
  '/api/schedule/rollback',
  asyncHandler(async (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const { id } = body;

    const program = programForRequest(req, res, body.program);
    if (!program) return;

    const operation = readOperationId(body.operationId);
    if (operation.error) return res.status(400).json({ error: operation.error });

    const scope = 'POST /api/schedule/rollback';
    const fingerprint = fingerprintPayload({ program, id });
    if (
      await replayCompletedOperation(res, {
        operationId: operation.operationId,
        scope,
        fingerprint,
        program,
      })
    ) {
      return;
    }

    if (!id) return res.status(400).json({ error: 'id обязателен' });

    try {
      const result = await rollbackTo(program, id, {
        operation: operationFor(operation.operationId, scope, fingerprint),
      });
      if (result.error) {
        return res.status(result.status || 404).json({ error: result.error });
      }
      sendMutationSuccess(res, result, { operationId: operation.operationId });
    } catch (err) {
      if (err instanceof locks.LockError) throw err;
      console.error(err);
      res.status(500).json({ error: 'Не удалось откатить расписание' });
    }
  })
);

// ---------------------------------------------------------------------------
// Расписание учителей (общая вкладка для обоих пользователей)
// ---------------------------------------------------------------------------

app.get(
  '/api/teachers',
  asyncHandler(async (req, res) => {
    try {
      res.json(await getTeachersSnapshot());
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Не удалось прочитать расписание учителей' });
    }
  })
);

app.post(
  '/api/teachers',
  asyncHandler(async (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const operation = readOperationId(body.operationId);
    if (operation.error) return res.status(400).json({ error: operation.error });

    const scope = 'POST /api/teachers';
    const fingerprint = fingerprintPayload({ name: body.name });
    if (
      await replayTeacherOperation(res, {
        operationId: operation.operationId,
        scope,
        fingerprint,
      })
    ) {
      return;
    }

    if (typeof body.name !== 'string' || body.name.trim() === '') {
      return res.status(400).json({ error: 'Имя учителя обязательно' });
    }

    try {
      const result = await addTeacher(body.name, {
        operation: operationFor(operation.operationId, scope, fingerprint),
      });
      if (result.error) {
        return res.status(result.status || 400).json({ error: result.error });
      }
      res.json({ ok: true, ...result, operationId: operation.operationId });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Не удалось добавить учителя' });
    }
  })
);

app.delete(
  '/api/teachers',
  asyncHandler(async (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const { teacherId } = body;
    const operation = readOperationId(body.operationId);
    if (operation.error) return res.status(400).json({ error: operation.error });

    const scope = 'DELETE /api/teachers';
    const fingerprint = fingerprintPayload({ teacherId });
    if (
      await replayTeacherOperation(res, {
        operationId: operation.operationId,
        scope,
        fingerprint,
      })
    ) {
      return;
    }

    if (!Number.isInteger(teacherId)) {
      return res.status(400).json({ error: 'teacherId должен быть целым числом' });
    }

    try {
      const result = await deleteTeacher(teacherId, {
        operation: operationFor(operation.operationId, scope, fingerprint),
      });
      if (result.error) {
        return res.status(result.status || 404).json({ error: result.error });
      }
      res.json({ ok: true, ...result, operationId: operation.operationId });
    } catch (err) {
      if (err instanceof locks.LockError) throw err;
      console.error(err);
      res.status(500).json({ error: 'Не удалось удалить учителя' });
    }
  })
);

app.patch(
  '/api/teachers/cell',
  asyncHandler(async (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const operation = readOperationId(body.operationId);
    if (operation.error) return res.status(400).json({ error: operation.error });

    const scope = 'PATCH /api/teachers/cell';
    const fingerprint = fingerprintPayload({
      teacherId: body.teacherId,
      dayIndex: body.dayIndex,
      lessonNumber: body.lessonNumber,
      className: body.className,
    });
    if (
      await replayTeacherOperation(res, {
        operationId: operation.operationId,
        scope,
        fingerprint,
      })
    ) {
      return;
    }

    try {
      const result = await setTeacherCell(
        {
          teacherId: body.teacherId,
          dayIndex: body.dayIndex,
          lessonNumber: body.lessonNumber,
          className: body.className,
        },
        {
          operation: operationFor(operation.operationId, scope, fingerprint),
          proof: { token: body.lockToken, session: req.sessionToken },
        }
      );
      if (result.error) {
        return res.status(result.status || 400).json({ error: result.error });
      }
      res.json({ ok: true, ...result, operationId: operation.operationId });
    } catch (err) {
      if (err instanceof locks.LockError) throw err;
      console.error(err);
      res.status(500).json({ error: 'Не удалось сохранить класс в ячейке' });
    }
  })
);

// ---------------------------------------------------------------------------
// Страница киоска
// ---------------------------------------------------------------------------

app.get(
  '/kiosk',
  asyncHandler(async (req, res) => {
    const selected = readProgram(req.query.program);
    if (selected.error) {
      return res.status(400).type('text/plain').send(selected.error);
    }
    try {
      const snapshot = await getScheduleSnapshot(selected.program);
      const html = generateScheduleHtml(snapshot.schedule, {
        revision: snapshot.revision,
        program: snapshot.program,
        programs: PROGRAMS,
      });
      res.set('Cache-Control', 'no-store, max-age=0');
      res.type('html').send(html);
    } catch (err) {
      console.error(err);
      res.status(500).type('text/plain').send('Не удалось загрузить расписание');
    }
  })
);

app.get(
  '/kiosk/revision',
  asyncHandler(async (req, res) => {
    try {
      res.set('Cache-Control', 'no-store, max-age=0');
      res.json({ revision: await getRevision() });
    } catch (err) {
      console.error(err);
      res.status(500).json({ error: 'Не удалось прочитать ревизию расписания' });
    }
  })
);

app.get(
  '/kiosk/teachers',
  asyncHandler(async (req, res) => {
    try {
      const snapshot = await getTeachersSnapshot();
      const html = generateTeachersHtml(
        { days: snapshot.days, teachers: snapshot.teachers },
        { revision: snapshot.revision, programs: PROGRAMS }
      );
      res.set('Cache-Control', 'no-store, max-age=0');
      res.type('html').send(html);
    } catch (err) {
      console.error(err);
      res.status(500).type('text/plain').send('Не удалось загрузить расписание учителей');
    }
  })
);

// Неизвестный /api-маршрут — JSON 404, а не HTML-страница Express.
app.use('/api', (req, res) => {
  res.status(404).json({ error: 'Метод API не найден' });
});

// ---------------------------------------------------------------------------
// Обработка ошибок
// ---------------------------------------------------------------------------
app.use((err, req, res, next) => {
  if (err instanceof locks.LockError) return res.status(err.status).json({ error: err.message });
  if (err instanceof multer.MulterError) {
    const status = err.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
    return res.status(status).json({ error: 'Ошибка загрузки файла: ' + err.message });
  }

  if (err && err.message === 'Ожидается файл Excel с расширением .xlsx') {
    return res.status(400).json({ error: err.message });
  }

  console.error(err);
  if (res.headersSent) return next(err);
  res.status(500).json({ error: 'Внутренняя ошибка сервера' });
});

function describeDatabase() {
  if (process.env.DATABASE_URL) {
    try {
      const url = new URL(process.env.DATABASE_URL);
      return `${url.hostname}:${url.port || 5432}${url.pathname}`;
    } catch (err) {
      return 'DATABASE_URL';
    }
  }
  return `${process.env.PGHOST || 'localhost'}:${process.env.PGPORT || 5432}/${
    process.env.PGDATABASE || 'schedule'
  }`;
}

const PORT = process.env.PORT || 4000;

function startServer() {
  const server = app.listen(PORT, HOST, () => {
    const displayHost = HOST === '0.0.0.0' ? 'localhost' : HOST;
    const address = server.address();
    const actualPort = address && typeof address === 'object' ? address.port : PORT;
    console.log(`Schedule API запущен: http://${displayHost}:${actualPort}`);
    console.log(
      `Киоск: http://${displayHost}:${actualPort}/kiosk?program=junior | ` +
        `http://${displayHost}:${actualPort}/kiosk?program=senior | ` +
        `http://${displayHost}:${actualPort}/kiosk/teachers`
    );
    console.log(`PostgreSQL: ${describeDatabase()}`);

    if (API_KEY) {
      console.log('Проверка API-ключа из frontend .env включена');
    } else {
      console.warn(
        'ВНИМАНИЕ: API_KEY не задан — проверка ключа отключена. ' +
          `Сервер слушает только ${HOST}. Для доступа из локальной сети задайте API_KEY ` +
          'и HOST=0.0.0.0.'
      );
    }

    const users = getConfiguredUsers();
    if (users.length < 2) {
      console.warn(
        'ВНИМАНИЕ: настроены не оба пользователя (JUNIOR_*/SENIOR_*). ' +
          'Незаданный пользователь не сможет войти.'
      );
    } else {
      console.log(`Пользователи для входа: ${users.map((user) => user.username).join(', ')}`);
    }
  });
  return server;
}

if (require.main === module) {
  const server = startServer();
  let shuttingDown = false;

  async function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`Получен ${signal}, завершаю работу...`);

    const forceExit = setTimeout(() => {
      console.error('Не удалось завершить работу за 10 секунд, выхожу принудительно');
      process.exit(1);
    }, 10000);
    forceExit.unref();

    server.close(async (err) => {
      try {
        await closeDatabase();
      } catch (closeErr) {
        console.error(`Ошибка закрытия PostgreSQL: ${closeErr.message}`);
        err = err || closeErr;
      }
      process.exit(err ? 1 : 0);
    });
  }

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

module.exports = { app, startServer, operationStore, closeDatabase };
