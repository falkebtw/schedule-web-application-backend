'use strict';

const crypto = require('node:crypto');
const { getPool, withTransaction } = require('./database');

const TTL = 30000;
const owner = session => crypto.createHash('sha256').update(session).digest('hex');
const teacherKey = p => ['teachers', p.teacherId, p.dayIndex, p.lessonNumber];
const classKey = (program, p, field) =>
  [program, p.sheetId, p.className, String(p.lessonNumber), p.day, field];

class LockError extends Error {
  constructor(message, status = 409) {
    super(message);
    this.status = status;
  }
}

async function active(client) {
  const { rows } = await client.query('SELECT cell_key FROM cell_locks WHERE expires_at > $1', [Date.now()]);
  return rows.map(row => JSON.parse(row.cell_key));
}

// All changes, including acquire/renew/release, serialize on the same row as schedule writes.
async function ensureFree(client, prefix) {
  const keys = await active(client);
  if (keys.some(key => prefix.every((part, i) => key[i] === part))) {
    throw new LockError('Ячейка занята. Дождитесь окончания редактирования и повторите попытку.');
  }
}

async function change(action, session, token, resolveCell) {
  return withTransaction(async client => {
    await client.query("SELECT value FROM meta WHERE key = 'revision' FOR UPDATE");
    await client.query('DELETE FROM cell_locks WHERE expires_at <= $1', [Date.now()]);
    if (action === 'acquire') {
      const { key, value } = await resolveCell(client);
      await ensureFree(client, key);
      const id = crypto.randomUUID();
      await client.query(
        'INSERT INTO cell_locks (cell_key, token, owner_hash, original, expires_at) VALUES ($1,$2,$3,$4,$5)',
        [JSON.stringify(key), id, owner(session), value, Date.now() + TTL]
      );
      return { token: id, value };
    }
    if (typeof token !== 'string') throw new LockError('Требуется токен блокировки', 400);
    const params = [token, owner(session)];
    if (action === 'release') {
      await client.query('DELETE FROM cell_locks WHERE token=$1 AND owner_hash=$2', params);
    } else if (action === 'renew') {
      const result = await client.query(
        'UPDATE cell_locks SET expires_at=$3 WHERE token=$1 AND owner_hash=$2 AND expires_at > $4',
        [...params, Date.now() + TTL, Date.now()]
      );
      if (!result.rowCount) throw new LockError('Блокировка истекла');
    } else throw new LockError('Неизвестное действие', 400);
    return { ok: true };
  });
}

async function consume(client, key, proof, value) {
  if (typeof proof?.token !== 'string') throw new LockError('Обновите страницу для редактирования');
  const result = await client.query(
    `DELETE FROM cell_locks WHERE cell_key=$1 AND token=$2 AND owner_hash=$3
     AND original=$4 AND expires_at > $5`,
    [JSON.stringify(key), proof.token, owner(proof.session), value, Date.now()]
  );
  if (!result.rowCount) throw new LockError('Блокировка истекла или ячейка изменилась');
}

async function teacherValue(client, p) {
  const { rows } = await client.query(
    'SELECT class_name FROM teacher_cells WHERE teacher_id=$1 AND day_index=$2 AND lesson_number=$3',
    [p.teacherId, p.dayIndex, p.lessonNumber]
  );
  return rows[0]?.class_name ?? '';
}

async function list(program) {
  return (await active(getPool())).filter(([scope]) => scope === program || scope === 'teachers');
}

module.exports = { LockError, change, consume, ensureFree, teacherValue, teacherKey, classKey, list };
