CREATE TABLE teachers (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  position INTEGER NOT NULL UNIQUE
);

-- В ячейке teacher_cells хранится один класс (или пусто — строки нет).
-- Дни нумеруются с нуля, номера уроков — с единицы.
CREATE TABLE teacher_cells (
  teacher_id INTEGER NOT NULL REFERENCES teachers(id) ON DELETE CASCADE,
  day_index INTEGER NOT NULL CHECK (day_index BETWEEN 0 AND 4),
  lesson_number INTEGER NOT NULL CHECK (lesson_number BETWEEN 1 AND 7),
  class_name TEXT NOT NULL,
  PRIMARY KEY (teacher_id, day_index, lesson_number)
);

CREATE INDEX idx_teacher_cells_teacher ON teacher_cells (teacher_id);
