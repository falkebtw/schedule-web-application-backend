-- Сейчас в базе есть расписание старших классов. Добавляем отдельную
-- программу для младших классов: 1–4 классы.
ALTER TABLE sheets
  ADD COLUMN program TEXT NOT NULL DEFAULT 'senior';

ALTER TABLE sheets
  DROP CONSTRAINT sheets_position_key;

ALTER TABLE sheets
  ADD CONSTRAINT sheets_program_position_key UNIQUE (program, position);

ALTER TABLE sheets
  ADD CONSTRAINT sheets_program_check CHECK (program IN ('junior', 'senior'));

-- Снимки истории существуют только для старших классов. Новые снимки будут
-- относиться к той программе, расписание которой изменилось.
ALTER TABLE history
  ADD COLUMN program TEXT NOT NULL DEFAULT 'senior';

ALTER TABLE history
  ADD CONSTRAINT history_program_check CHECK (program IN ('junior', 'senior'));

CREATE INDEX idx_sheets_program_position ON sheets (program, position);
CREATE INDEX idx_history_program_seq ON history (program, seq DESC);
