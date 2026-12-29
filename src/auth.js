'use strict';

const crypto = require('crypto');

const DEFAULT_SESSION_TTL_MINUTES = 12 * 60;
const sessions = new Map();

function safeEqual(left, right) {
  const a = Buffer.from(String(left));
  const b = Buffer.from(String(right));
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function getConfiguredUsers() {
  return [
    {
      username: (process.env.JUNIOR_USERNAME || 'junior').trim().toLowerCase(),
      password: process.env.JUNIOR_PASSWORD || '',
      program: 'junior',
    },
    {
      username: (process.env.SENIOR_USERNAME || 'senior').trim().toLowerCase(),
      password: process.env.SENIOR_PASSWORD || '',
      program: 'senior',
    },
  ].filter((user) => user.password.length > 0);
}

function authenticate(username, password) {
  const normalized = String(username ?? '').trim().toLowerCase();
  const candidate = getConfiguredUsers().find((user) => user.username === normalized);
  const expected = candidate ? candidate.password : 'неподходящий-пароль-для-сравнения';
  const samePassword = safeEqual(String(password ?? ''), expected);
  if (!candidate || !samePassword) return null;
  return { username: candidate.username, program: candidate.program };
}

function sessionTtlMs() {
  const minutes = Number(process.env.SESSION_TTL_MINUTES);
  return (Number.isFinite(minutes) && minutes > 0
    ? minutes
    : DEFAULT_SESSION_TTL_MINUTES) * 60 * 1000;
}

function pruneSessions() {
  const now = Date.now();
  for (const [token, session] of sessions) {
    if (session.expiresAt <= now) sessions.delete(token);
  }
}

function createSession(user) {
  pruneSessions();
  const token = crypto.randomBytes(32).toString('hex');
  const expiresAt = Date.now() + sessionTtlMs();
  sessions.set(token, {
    username: user.username,
    program: user.program,
    expiresAt,
  });
  return {
    sessionToken: token,
    username: user.username,
    program: user.program,
    expiresAt: new Date(expiresAt).toISOString(),
  };
}

function getSession(token) {
  if (!token) return null;
  pruneSessions();
  const session = sessions.get(token);
  if (!session) return null;
  return { username: session.username, program: session.program };
}

function revokeSession(token) {
  if (token) sessions.delete(token);
}

module.exports = {
  authenticate,
  createSession,
  getSession,
  revokeSession,
  getConfiguredUsers,
};
