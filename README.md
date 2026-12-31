# Schedule Backend

Node.js backend для редактирования школьного расписания и показа его на
киоске. Данные хранятся в **PostgreSQL**. Backend отдаёт JSON API, страницу
киоска `/kiosk` и больше не раздаёт React-редактор: это отдельное приложение.
В базе две независимые программы: `junior` — младшие классы (1–4) и
`senior` — старшие классы (5–11). Дополнительно хранится общее расписание
всех учителей.

Фронтенд-редактор находится в отдельном репозитории:
[falkebtw/schedule-web-application-frontend](https://github.com/falkebtw/schedule-web-application-frontend).
Для показа киоска frontend-репозиторий не нужен: его CSS лежит рядом с
backend в `src/kioskStyles.css` и `src/kioskColwidths.css` и встраивается
в HTML при генерации страницы.

## 1. Требования

- Node.js **24 или новее**.
- PostgreSQL **16+** (проверено на 17.2).
- npm-пакет `pg`; отдельный системный клиент для работы backend не нужен.
- Для ручной работы с базой — `psql`.

## 2. Установка

В `schedule-backend`:

```
npm install
```

## 3. Настройка

Скопируйте `.env.example` в `.env` и заполните подключение к PostgreSQL:

```
HOST=127.0.0.1
PORT=4000
API_KEY=длинная-случайная-строка
JUNIOR_USERNAME=junior
JUNIOR_PASSWORD=пароль-для-младших-классов
SENIOR_USERNAME=senior
SENIOR_PASSWORD=пароль-для-старших-классов
SESSION_TTL_MINUTES=720

PGHOST=127.0.0.1
PGPORT=5432
PGUSER=schedule
PGPASSWORD=пароль-пользователя-schedule
PGDATABASE=schedule
```

Вместо пяти `PG*`-переменных можно задать одну строку
`DATABASE_URL=postgresql://schedule:пароль@127.0.0.1:5432/schedule`.

`HOST=127.0.0.1` — backend доступен только на этой машине. Для доступа из
сети нужны `HOST=0.0.0.0` и заданный `API_KEY`. Без ключа сервер
принудительно слушает только loopback. `CORS_ORIGINS` — необязательный
список origin'ов через запятую; по умолчанию разрешены локальный Vite и
тот же хост.

`API_KEY` должен совпадать с `VITE_API_KEY` в `schedule-frontend/.env`: этот
ключ frontend автоматически отправляет в `X-API-Key`. Логины и пароли
хранятся только в backend `.env`; `junior` видит и редактирует только младшие
классы, `senior` — только старшие. После входа сервер выдаёт сессию
(`X-Session-Token`), которая хранится в памяти до перезапуска backend или
истечения `SESSION_TTL_MINUTES`.

Пользователь PostgreSQL должен иметь право создавать таблицы в своей базе.

## 4. Схема и миграции

Перед запуском сервера нужно применить миграции и, при первом запуске,
заполнить базу:

```
npm run db:migrate
npm run db:seed
```

Или одной командой:

```
npm run db:setup
```

`db:migrate` применяет файлы из `db/migrations` по порядку и запоминает их в
таблице `schema_migrations`. Миграции выполняются в транзакциях под
advisory-блокировкой PostgreSQL.

`db:seed` проверяет, инициализирована ли база (`meta.revision`). Если нет,
он загружает старшее расписание и старую историю из `data/schedule.json` и
`data/history`. Затем он отдельно проверяет младшие классы: если их ещё нет,
расписание импортируется из шаблона `templates/junior-schedule.xlsx` и в
`meta` ставится отметка `seed:junior`. Повторный запуск безопасен и ничего
не перезаписывает. Если старых файлов нет, создаётся пустое расписание.

После этого `db:seed` проверяет расписание учителей. Если таблица пуста,
импортируются 36 учителей и 731 занятие из `templates/teachers.xlsx`
(36×36 таблица, 34 учебных слота: по 7 уроков с понедельника по среду и в
пятницу, 6 в четверг). Повторный запуск не перезаписывает изменения.

Старые JSON-файлы и `data/history` остаются на диске архивом. После
заполнения PostgreSQL они не обновляются. Не считайте их актуальным
источником данных. Старая база SQLite удалена.

Схема:

- `sheets` — вкладки, с полем `program` (`junior`/`senior`);
- `sheet_days` — дни вкладок;
- `classes` — классы;
- `lessons` — строки уроков;
- `lesson_days` — предмет и кабинет на пару «урок + день»;
- `history` — до 20 полных снимков каждой программы с timestamp и причиной;
- `operations` — недавние `operationId`;
- `teachers` — учителя и порядок их вывода;
- `teacher_cells` — класс в ячейке «учитель + день + номер урока»;
- `meta` — текущая ревизия расписания;
- `schema_migrations` — применённые миграции.

## 5. Запуск

```
npm start
```

`prestart` автоматически вызывает `db:setup`, затем запускает сервер.
Для разработки:

```
npm run dev
```

После запуска:

- JSON API: `http://127.0.0.1:4000/api/...`;
- страница киоска: `http://127.0.0.1:4000/kiosk?program=junior` или
  `...?program=senior`; без параметра показываются старшие классы;
- расписание учителей: `http://127.0.0.1:4000/kiosk/teachers`;
- health-check: `GET /api/health` — он же проверяет соединение с PostgreSQL.

React-редактор запускается отдельно из `schedule-frontend` командой
`npm run dev` (по умолчанию `http://localhost:5173`). В production его
статику и проксирование запросов обеспечивает frontend-контейнер с nginx.

### Запуск всего стека в Docker Compose

В корне backend-репозитория лежит `compose.yaml` для трёх сервисов:

- `frontend` — собранный React и nginx, наружу открыт только порт 80;
- `backend` — Node.js API;
- `db` — PostgreSQL с named volume `pgdata`.

Обе папки должны лежать рядом. По умолчанию compose ищет frontend в
`../schedule-web-application-frontend`. Если каталог называется иначе,
добавь в `.env` backend-репозитория строку `SCHEDULE_FRONTEND_CONTEXT=../имя-каталога`.
При необходимости так же задаётся `SCHEDULE_BACKEND_CONTEXT`.

Запуск из корня backend-репозитория:

```bash
docker compose up -d --build
```

Compose сам читает `.env` этого каталога. Значения `PGUSER`, `PGPASSWORD`,
`PGDATABASE` используются для PostgreSQL, а `API_KEY` передаётся frontend
как build-аргумент `VITE_API_KEY`. Порт backend `4000` и база `5432` наружу
не публикуются. После старта nginx доступен на `http://IP-сервера/`;
страницы киоска — по путям `/kiosk...`.

Остановить стек можно командой `docker compose down`. Она не удаляет
данные, но `docker compose down -v` удалит volume `pgdata` вместе с базой.

Страница `/kiosk` не требует входа и доступна только для чтения. На ней есть
   переключатель «Младшие классы» / «Старшие классы» / «Учителя», затем обычные
   вкладки параллелей. Она строится из PostgreSQL при каждом запросе, CSS
   берётся из локальных `src/kioskStyles.css` и `src/kioskColwidths.css` и
   встраивается в HTML. Страница раз в 5 секунд проверяет `/kiosk/revision` и
перезагружается только после изменения ревизии. Таблица учителей занимает
всю ширину экрана без горизонтальной прокрутки; при необходимости прокрутка
остаётся только вертикальной.

## 6. Транзакции и целостность

Активное расписание нормализовано. Младшее и старшее расписание независимы:
у них свои вкладки, классы, история, импорт и откат. При каждом изменении
backend в одной транзакции:

1. Блокирует строку ревизии `SELECT ... FOR UPDATE`, чтобы параллельные
   изменения выполнялись последовательно и не перезаписывали друг друга.
2. Читает нормализованное расписание выбранной программы.
3. Применяет изменение в памяти.
4. При необходимости сохраняет снимок истории.
5. Перезаписывает таблицы расписания.
6. Увеличивает монотонную ревизию.
7. Записывает `operationId`, если он передан.

Ошибка на любом шаге откатывает всю транзакцию. Чтение расписания и ревизии
для ответа идёт в read-only транзакции с уровнем `REPEATABLE READ`.

Нередко используемые `operationId` — строки 8–128 латинских букв, цифр,
дефисов и подчёркиваний. Фронтенд создаёт их автоматически и повторяет
запрос с тем же id при сетевой ошибке или 5xx. Если операция уже выполнена,
сервер возвращает актуальное расписание с `replayed: true`; тот же id с
другим телом запроса получает HTTP 409. Журнал хранится 24 часа, до 500
последних записей.

## 7. API

Все `/api`-методы кроме `GET /api/health` требуют заголовок `X-API-Key`
(значение `API_KEY`). Дополнительно, кроме `POST /api/login`, нужна
действующая сессия в заголовке `X-Session-Token`. Сессию выдаёт вход:

- `POST /api/login` — `{ "username": "...", "password": "..." }`; при успехе
  возвращает `{ ok: true, sessionToken, username, program, expiresAt }`.
  Пароль проверяется по `JUNIOR_*`/`SENIOR_*` из backend `.env`.
- `GET /api/session` — логин и программу текущей сессии.
- `POST /api/logout` — завершить сессию.

`junior` может читать и изменять только программу `junior`, `senior` — только
`senior`. Если клиент явно передаст чужой `program`, сервер вернёт `403`.
Расписание учителей — общая вкладка: она доступна обоим вошедшим
пользователям.

`GET /api/schedule?program=junior|senior`; параметр необязателен, но если
указан — должен совпадать с программой пользователя:

```json
{ "program": "senior", "schedule": { "sheets": [] }, "revision": "1" }
```

Успешное изменение возвращает
`{ ok: true, program, schedule, revision, operationId }`. `revision` — строка
с целым числом, общая для обеих программ; она увеличивается при любом
изменении. `program` можно не передавать — тогда используется программа
текущего пользователя; переданный чужой `program` получает `403`.

- `PATCH /api/schedule/cell` — изменить `subject` и/или `room`. Поля:
  `program`, `sheetId`, `className`, `lessonNumber`, `day`; `operationId`
  необязателен.
- `POST /api/schedule/class` — добавить класс в конец выбранной параллели:
  `{ "program": "junior", "sheetId": "junior-grade1", "className": "1В" }`.
  Название нормализуется (`1в` → `1В`), должно соответствовать номеру
  параллели и быть уникальным внутри программы. Новый класс создаётся без
  уроков.
- `DELETE /api/schedule/class` — удалить класс целиком:
  `{ "program": "junior", "sheetId": "junior-grade1", "className": "1В" }`.
  Вместе с классом удаляются все его уроки; перед удалением автоматически
  сохраняется снимок для истории.
- `POST /api/schedule/lesson` — добавить строку: `program`, `sheetId`,
  `className`, необязательные `day`, `subject`, `room`.
- `DELETE /api/schedule/lesson` — `program`, `sheetId`, `className`,
  `lessonNumber`.
  Перед удалением сохраняется снимок; оставшиеся уроки перенумеровываются.
- `POST /api/schedule/import` — `multipart/form-data`, файл `.xlsx` в поле
  `file`, необязательный `operationId` в поле формы. Тип определяется по
  шаблону: старший или младший. Заменяет только расписание этого типа,
  сохраняя предыдущее в историю. Старший шаблон может состоять из нескольких
  листов: на каждом листе до трёх классов, причём на одном листе могут быть
  классы разных параллелей (например, `8г`, `9а`, `9б`). Импорт читает все
  листы и раскладывает классы по шести вкладкам: 5, 6, 7, 8, 9, 10-11.
  Дни в старших листах можно писать полностью или сокращённо (`Пн`, `Вт`,
  `Ср`, `Чт`, `Пт`). Эталон — `templates/senior-schedule.xlsx`. Если один
  класс встречается на нескольких листах, импорт вернёт понятную ошибку,
  а не перезапишет его.
- `GET /api/schedule/history?program=junior|senior` — до 20 снимков выбранной
  программы `{ id, timestamp, reason }`, новые первыми.
- `DELETE /api/schedule/history` — удалить один ненужный снимок:
  `{ "program": "junior", "id": "id-снимка", "operationId"? }`. Текущее
  расписание и его ревизия не меняются. Удаление ограничено выбранной
  программой; повтор с тем же `operationId` безопасен.
- `POST /api/schedule/rollback` — `{ "program": "...", "id": "id-снимка" }`;
  перед откатом сохраняет текущее состояние.

### Расписание учителей

Все методы требуют входа и `X-API-Key`.

- `GET /api/teachers` — `{ days: [{ name, lessonCount }], teachers: [{ id,
  name, cells: [{ dayIndex, lessonNumber, className }] }], revision }`.
  `dayIndex` начинается с 0, `lessonNumber` — с 1.
- `POST /api/teachers` — `{ "name": "Іванова А.А.", "operationId"? }`.
  Создаёт учителя без занятий; имя уникально без учёта регистра.
- `PATCH /api/teachers/cell` — `{ teacherId, dayIndex, lessonNumber,
  className, operationId? }`. Вписать класс; `className: ""` удаляет класс
  из ячейки. Недопустимый день/урок (например, 7-й урок в четверг) — `400`.
- `DELETE /api/teachers` — `{ teacherId, operationId? }`. Удаляет учителя и
  все его занятия.

Изменения учителей увеличивают общую ревизию и защищены `operationId`, но не
создают снимки истории классов и не откатываются вместе с ними. Перед
удалением учителя редактор спрашивает подтверждение.

Отдельные маршруты без входа:

- `GET /kiosk?program=junior|senior` — готовая HTML-страница расписания с
  переключателем программ и учителей;
- `GET /kiosk/teachers` — готовая HTML-страница расписания учителей;
- `GET /kiosk/revision` — `{ "revision": "..." }` для опроса изменений.

## 8. Резервные копии

Штатное средство PostgreSQL:

```
pg_dump -h 127.0.0.1 -p 5432 -U schedule -d schedule -Fc -f schedule.dump
```

Восстановление: `pg_restore --clean --if-exists -h 127.0.0.1 -U schedule -d schedule schedule.dump`.
Пароль можно передать через `PGPASSWORD` или `.pgpass`. Скрипты автоматизации
резервного копирования планируются следующим этапом.

## 9. Проверка

```
npm test
```

Тесты используют `pg-mem` — PostgreSQL-совместимый in-memory адаптер — и не
меняют рабочую базу. Проверяются миграции, сидирование, транзакции, история,
откат, `operationId`, импорт Excel, API, `/kiosk` и ревизии. Есть тесты входа
двух пользователей, запрета чужой программы, `X-API-Key`, CRUD учителей,
правки ячеек учительского расписания и его HTML. Отдельные тесты
проверяют шаблон младших классов: 4 параллели, 11 классов, кабинеты, единый
кабинет класса и объединённые языковые подгруппы. Сохранены тесты схемы,
Excel-парсера и генератора HTML. Новый старший шаблон проверяется по всем
листам: 7 исходных листов, 19 классов, 133 урока, 584 заполненные ячейки,
включая смешанные параллели на одном листе.

## 10. Структура

```
schedule-backend/
  db/migrations/001_initial.sql   # схема PostgreSQL
  db/migrations/002_schedule_programs.sql # junior/senior и история программ
  db/migrations/003_teachers.sql  # учителя и их ячейки
  templates/junior-schedule.xlsx  # приложенный шаблон младших классов
  templates/senior-schedule.xlsx  # новый многолистовой шаблон старших классов
  templates/teachers.xlsx         # приложенный шаблон расписания учителей
  data/                           # старый JSON-архив (SQLite удалён)
  scripts/
    db-migrate.js                 # применение миграций
    db-seed.js                    # первичное заполнение
  src/
    database.js                   # пул pg, транзакции, настройки подключения
    migrations.js                 # runner миграций
    dataStore.js                  # расписание, блокировки, история
    programs.js                   # список программ junior/senior
    operationStore.js             # operationId в PostgreSQL
    paths.js                      # пути к старому архиву
    scheduleSchema.js             # проверка структуры расписания
    parseXlsx.js                  # Excel -> модель расписания
    parseHtml.js                  # старый HTML -> JSON
    auth.js                       # пользователи, сессии, проверка пароля
    teacherConstants.js           # дни и число уроков учительской таблицы
    parseTeachersXlsx.js          # Excel -> расписание учителей
    teacherStore.js               # чтение/изменение учителей, seed
    generateHtml.js               # HTML /kiosk и автообновление
    kioskStyles.css               # локальные стили киоска (копия frontend)
    kioskColwidths.css            # локальные ширины колонок киоска
    server.js                     # Express: API, /kiosk, graceful shutdown
  test/
    schedule.test.js
    postgres-store.test.js
    server-postgres.test.js
  .env.example
  .dockerignore
  Dockerfile
  compose.yaml
  package.json
```

## 11. Текущая локальная установка PostgreSQL

Для разработки PostgreSQL 17.2 установлен без прав администратора в
`C:\Users\falke\PostgreSQL\17\pgsql`, данные — в
`C:\Users\falke\PostgreSQL\data17`, порт `5432`, база и пользователь
`schedule`. `psql` добавлен в пользовательский `PATH`; в уже открытом
терминале может понадобиться новый терминал.

Запуск/остановка кластера:

```
pg_ctl -D C:\Users\falke\PostgreSQL\data17 -l C:\Users\falke\PostgreSQL\postgres17.log start
pg_ctl -D C:\Users\falke\PostgreSQL\data17 stop
```

Подключение: `psql -h 127.0.0.1 -U schedule -d schedule`. Пароль находится в
`schedule-backend/.env` в строке `PGPASSWORD`.
