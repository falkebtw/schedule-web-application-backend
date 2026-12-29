-- Активное расписание в нормализованном виде.
CREATE TABLE meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE sheets (
  id TEXT PRIMARY KEY,
  label TEXT NOT NULL,
  position INTEGER NOT NULL UNIQUE
);

CREATE TABLE sheet_days (
  id SERIAL PRIMARY KEY,
  sheet_id TEXT NOT NULL REFERENCES sheets(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  name TEXT NOT NULL,
  UNIQUE (sheet_id, position),
  UNIQUE (sheet_id, name)
);

CREATE TABLE classes (
  id SERIAL PRIMARY KEY,
  sheet_id TEXT NOT NULL REFERENCES sheets(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  position INTEGER NOT NULL,
  UNIQUE (sheet_id, name),
  UNIQUE (sheet_id, position)
);

CREATE TABLE lessons (
  id SERIAL PRIMARY KEY,
  class_id INTEGER NOT NULL REFERENCES classes(id) ON DELETE CASCADE,
  number TEXT NOT NULL,
  position INTEGER NOT NULL,
  UNIQUE (class_id, number),
  UNIQUE (class_id, position)
);

CREATE TABLE lesson_days (
  lesson_id INTEGER NOT NULL REFERENCES lessons(id) ON DELETE CASCADE,
  day_id INTEGER NOT NULL REFERENCES sheet_days(id) ON DELETE CASCADE,
  subject TEXT NOT NULL DEFAULT '',
  room TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (lesson_id, day_id)
);

-- История хранит полные неизменяемые снимки. Это архив, поэтому JSON здесь
-- уместнее нормализовать: восстанавливать нужно весь документ целиком.
CREATE TABLE history (
  seq SERIAL PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  created_at TIMESTAMPTZ NOT NULL,
  reason TEXT NOT NULL,
  snapshot_json TEXT NOT NULL
);

CREATE TABLE operations (
  id VARCHAR(128) PRIMARY KEY,
  scope TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX idx_sheet_days_sheet ON sheet_days (sheet_id, position);
CREATE INDEX idx_classes_sheet ON classes (sheet_id, position);
CREATE INDEX idx_lessons_class ON lessons (class_id, position);
CREATE INDEX idx_lesson_days_day ON lesson_days (day_id);
CREATE INDEX idx_operations_created ON operations (created_at);
CREATE INDEX idx_history_created ON history (created_at);
