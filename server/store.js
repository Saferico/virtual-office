// Tiny JSON-file persistence: accounts (scrypt password hashes) and the saved
// floor plan. No database, no migrations, nothing to run alongside the app.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { normalizeLayout, validateLayout } from '../shared/layout.js';

const COLORS = [
  '#4f7cff', '#ff8a4f', '#3ecf8e', '#c77dff',
  '#ffd166', '#4fd1c5', '#f6709b', '#8fb8ff',
];

export class AuthError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

export function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(password, salt, 64);
  return `scrypt$${salt.toString('base64')}$${key.toString('base64')}`;
}

export function verifyPassword(password, stored) {
  if (typeof stored !== 'string') return false;
  const [scheme, saltPart, keyPart] = stored.split('$');
  if (scheme !== 'scrypt' || !saltPart || !keyPart) return false;
  const salt = Buffer.from(saltPart, 'base64');
  const expected = Buffer.from(keyPart, 'base64');
  const actual = crypto.scryptSync(password ?? '', salt, expected.length);
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

function cleanName(name) {
  const trimmed = String(name ?? '').trim().replace(/\s+/g, ' ');
  if (trimmed.length < 1 || trimmed.length > 32) {
    throw new AuthError('Pick a name between 1 and 32 characters');
  }
  if (!/^[\p{L}\p{N} .'_-]+$/u.test(trimmed)) {
    throw new AuthError('Names can use letters, numbers, spaces and . \' _ -');
  }
  return trimmed;
}

export function createStore({ dataDir, defaultLayoutPath, ownerName = '' }) {
  fs.mkdirSync(dataDir, { recursive: true });
  const usersFile = path.join(dataDir, 'users.json');
  const layoutFile = path.join(dataDir, 'office.json');

  const usersState = readJson(usersFile, { users: [], ownerId: null });
  const users = new Map(usersState.users.map((user) => [user.id, user]));
  let ownerId = usersState.ownerId ?? null;

  const defaultLayout = normalizeLayout(readJson(defaultLayoutPath, {}));
  const savedLayout = readJson(layoutFile, null);
  let layout = savedLayout && validateLayout(savedLayout).ok ? normalizeLayout(savedLayout) : defaultLayout;

  function persistUsers() {
    writeJsonAtomic(usersFile, { users: [...users.values()], ownerId });
  }

  function pickColor() {
    const used = [...users.values()].map((user) => user.color);
    return COLORS.find((color) => !used.includes(color)) ?? COLORS[users.size % COLORS.length];
  }

  function findByName(name) {
    const target = name.toLowerCase();
    return [...users.values()].find((user) => user.name.toLowerCase() === target) ?? null;
  }

  function isOwner(userId) {
    return Boolean(userId) && userId === ownerId;
  }

  // Sign in, or create the account on first use. Passwords are optional: an
  // empty password is stored as no password, so a team can try it in a minute.
  function signIn(rawName, rawPassword) {
    const name = cleanName(rawName);
    const password = String(rawPassword ?? '');
    if (password.length > 200) throw new AuthError('That password is too long');

    let user = findByName(name);
    if (user) {
      if (user.hash && !verifyPassword(password, user.hash)) {
        throw new AuthError(`That name is taken and the password does not match`, 401);
      }
      if (!user.hash && password) {
        user.hash = hashPassword(password);
        persistUsers();
      }
    } else {
      if (users.size >= 200) throw new AuthError('This office is full', 403);
      user = {
        id: crypto.randomUUID(),
        name,
        color: pickColor(),
        hash: password ? hashPassword(password) : null,
        createdAt: new Date().toISOString(),
      };
      users.set(user.id, user);
      if (!ownerId) ownerId = user.id;
      if (ownerName && name.toLowerCase() === ownerName.toLowerCase()) ownerId = user.id;
      persistUsers();
    }

    return { id: user.id, name: user.name, color: user.color, isOwner: isOwner(user.id) };
  }

  function getLayout() {
    return layout;
  }

  function saveLayout(candidate) {
    const result = validateLayout(candidate);
    if (!result.ok) {
      const error = new AuthError(result.errors.slice(0, 4).join('; '), 422);
      error.errors = result.errors;
      throw error;
    }
    layout = normalizeLayout(candidate);
    writeJsonAtomic(layoutFile, layout);
    return layout;
  }

  function resetLayout() {
    layout = defaultLayout;
    writeJsonAtomic(layoutFile, layout);
    return layout;
  }

  return {
    signIn,
    getLayout,
    saveLayout,
    resetLayout,
    isOwner,
    getUser: (id) => users.get(id) ?? null,
    userCount: () => users.size,
  };
}
