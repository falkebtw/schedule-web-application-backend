CREATE TABLE cell_locks (
  cell_key TEXT PRIMARY KEY,
  token TEXT NOT NULL UNIQUE,
  owner_hash TEXT NOT NULL,
  original TEXT NOT NULL,
  expires_at BIGINT NOT NULL
);
