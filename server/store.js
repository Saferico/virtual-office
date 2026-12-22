// Tiny JSON-file persistence: accounts (scrypt password hashes), the saved
// floor plan, sign-in sessions (as hashes, never raw tokens) and chat history.
// No database, no migrations, nothing to run alongside the app.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { normalizeLayout, validateLayout } from '../shared/layout.js';
import { createLimiter } from './ratelimit.js';

// The async scrypt runs on libuv's thread pool. The sync version blocked the
// event loop for every sign-in, which froze movement and chat for everyone
// while somebody typed a password (or guessed at one).
const scrypt = promisify(crypto.scrypt);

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

export async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(password, salt, 64);
  return `scrypt$${salt.toString('base64')}$${key.toString('base64')}`;
}

export async function verifyPassword(password, stored) {
  if (typeof stored !== 'string') return false;
  const [scheme, saltPart, keyPart] = stored.split('$');
  if (scheme !== 'scrypt' || !saltPart || !keyPart) return false;
  const salt = Buffer.from(saltPart, 'base64');
  const expected = Buffer.from(keyPart, 'base64');
  if (expected.length === 0) return false;
  const actual = await scrypt(password ?? '', salt, expected.length);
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

// Five wrong passwords for one account, then one more try every 12 seconds.
// Keyed by account name, not address: behind a reverse proxy every request
// comes from the same address, and one guesser must not lock out the office.
const SIGN_IN_FAILURES = { capacity: 5, refillPerSecond: 1 / 12 };

const MAX_SAVED_SESSIONS = 5000;

export function createStore({ dataDir, defaultLayoutPath, ownerName = '', now = () => Date.now() }) {
  fs.mkdirSync(dataDir, { recursive: true });
  const usersFile = path.join(dataDir, 'users.json');
  const layoutFile = path.join(dataDir, 'office.json');
  const sessionsFile = path.join(dataDir, 'sessions.json');
  const chatFile = path.join(dataDir, 'chat.json');
  const failures = createLimiter({ ...SIGN_IN_FAILURES, now });

  const usersState = readJson(usersFile, { users: [], ownerId: null });
  const users = new Map((Array.isArray(usersState?.users) ? usersState.users : []).map((user) => [user.id, user]));
  let ownerId = usersState?.ownerId ?? null;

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

  // With OWNER_NAME set, the account with that name owns the floor plan, even
  // if someone else signed in first or the account existed before the variable
  // was set. Without it, the first account ever created is the owner.
  function isOwner(userId) {
    if (!userId) return false;
    if (ownerName) {
      const user = users.get(userId);
      return Boolean(user) && user.name.toLowerCase() === ownerName.toLowerCase();
    }
    return userId === ownerId;
  }

  // Sign in, or create the account on first use. Passwords are optional: an
  // empty password is stored as no password, so a team can try it in a minute.
  async function signIn(rawName, rawPassword) {
    const name = cleanName(rawName);
    const password = String(rawPassword ?? '');
    if (password.length > 200) throw new AuthError('That password is too long');

    let user = findByName(name);
    if (user) {
      if (user.hash) {
        const key = user.id;
        if (!failures.allowed(key)) {
          throw new AuthError('Too many wrong passwords for that name. Wait a minute and try again.', 429);
        }
        if (!(await verifyPassword(password, user.hash))) {
          failures.take(key);
          throw new AuthError(`That name is taken and the password does not match`, 401);
        }
        failures.reset(key);
      }
      if (!user.hash && password) {
        const hash = await hashPassword(password);
        // Someone else may have claimed the account while we were hashing.
        if (user.hash) throw new AuthError(`That name is taken and the password does not match`, 401);
        user.hash = hash;
        persistUsers();
      }
    } else {
      const hash = password ? await hashPassword(password) : null;
      // Hashing yields to the event loop, so two people can race for one new
      // name. Whoever lands second signs in to the account the first created.
      const raced = findByName(name);
      if (raced) return signIn(rawName, rawPassword);
      if (users.size >= 200) throw new AuthError('This office is full', 403);
      user = {
        id: crypto.randomUUID(),
        name,
        color: pickColor(),
        hash,
        createdAt: new Date().toISOString(),
      };
      users.set(user.id, user);
      if (!ownerId && !ownerName) ownerId = user.id;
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

  // Sessions are stored as SHA-256 hashes of the token, so a copy of the data
  // folder does not hand out working sign-ins.
  function loadSessions() {
    const saved = readJson(sessionsFile, []);
    if (!Array.isArray(saved)) return [];
    return saved.filter(
      (entry) =>
        entry &&
        typeof entry.hash === 'string' &&
        typeof entry.userId === 'string' &&
        Number.isFinite(entry.createdAt) &&
        users.has(entry.userId),
    );
  }

  function saveSessions(entries) {
    writeJsonAtomic(sessionsFile, entries.slice(-MAX_SAVED_SESSIONS));
  }

  function loadChat() {
    const saved = readJson(chatFile, {});
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return {};
    const result = {};
    for (const [channelId, list] of Object.entries(saved)) {
      if (typeof channelId !== 'string' || !Array.isArray(list)) continue;
      result[channelId] = list.filter(
        (message) => message && typeof message.body === 'string' && typeof message.fromId === 'string',
      );
    }
    return result;
  }

  function saveChat(byChannel) {
    writeJsonAtomic(chatFile, byChannel);
  }

  return {
    signIn,
    loadSessions,
    saveSessions,
    loadChat,
    saveChat,
    getLayout,
    saveLayout,
    resetLayout,
    isOwner,
    getUser: (id) => users.get(id) ?? null,
    userCount: () => users.size,
  };
}
