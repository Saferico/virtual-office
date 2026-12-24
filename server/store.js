// Tiny JSON-file persistence: accounts (scrypt password hashes), the saved
// floor plan, sign-in sessions (as hashes, never raw tokens) and chat history.
// No database, no migrations, nothing to run alongside the app.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { normalizeLayout, validateLayout } from '../shared/layout.js';
import { createLimiter } from './ratelimit.js';
import { AVATAR_COLORS, STATUS_TEXT_MAX } from '../shared/profile.js';

// The async scrypt runs on libuv's thread pool. The sync version blocked the
// event loop for every sign-in, which froze movement and chat for everyone
// while somebody typed a password (or guessed at one).
const scrypt = promisify(crypto.scrypt);

const COLORS = [
  '#4f7cff', '#ff8a4f', '#3ecf8e', '#c77dff',
  '#ffd166', '#4fd1c5', '#f6709b', '#8fb8ff',
];

export { AVATAR_COLORS, STATUS_TEXT_MAX };

// A status line is shown to everyone, so keep it short, on one line and free
// of control characters.
export function cleanStatusText(value) {
  const hidden = (code) =>
    code < 0x20 || code === 0x7f || (code >= 0x200b && code <= 0x200f) ||
    (code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069);
  return Array.from(String(value ?? ''), (char) => (hidden(char.codePointAt(0)) ? ' ' : char))
    .join('')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, STATUS_TEXT_MAX);
}

function sameSecret(a, b) {
  const left = crypto.createHash('sha256').update(String(a)).digest();
  const right = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(left, right);
}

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

export function createStore({ dataDir, defaultLayoutPath, ownerName = '', inviteCode = '', now = () => Date.now() }) {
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
  // With INVITE_CODE set, a new account needs the code. Two accounts never
  // need it: the very first one (so the office can be set up) and the one
  // named in OWNER_NAME. Existing accounts sign in as before.
  function needsInvite(name) {
    if (!inviteCode) return false;
    if (users.size === 0) return false;
    if (ownerName && name.toLowerCase() === ownerName.toLowerCase()) return false;
    return true;
  }

  async function signIn(rawName, rawPassword, rawInvite = '') {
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
      if (needsInvite(name) && !sameSecret(String(rawInvite ?? '').trim(), inviteCode)) {
        throw new AuthError('This office is invite only. Ask the owner for the invite code.', 403);
      }
      const hash = password ? await hashPassword(password) : null;
      // Hashing yields to the event loop, so two people can race for one new
      // name. Whoever lands second signs in to the account the first created.
      const raced = findByName(name);
      if (raced) return signIn(rawName, rawPassword, rawInvite);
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

    return publicUser(user);
  }

  function publicUser(user) {
    return {
      id: user.id,
      name: user.name,
      color: user.color,
      statusText: user.statusText ?? '',
      deskId: user.deskId ?? null,
      isOwner: isOwner(user.id),
    };
  }

  // A person's own look and status line.
  function updateProfile(userId, { color, statusText } = {}) {
    const user = users.get(userId);
    if (!user) throw new AuthError('Unknown person', 404);
    if (color !== undefined) {
      const value = String(color).toLowerCase();
      if (!AVATAR_COLORS.includes(value)) throw new AuthError('Pick one of the offered colours');
      user.color = value;
    }
    if (statusText !== undefined) user.statusText = cleanStatusText(statusText);
    persistUsers();
    return publicUser(user);
  }

  // One desk per person and one person per desk. null gives the desk back.
  function claimDesk(userId, deskId) {
    const user = users.get(userId);
    if (!user) throw new AuthError('Unknown person', 404);
    if (deskId === null) {
      delete user.deskId;
      persistUsers();
      return publicUser(user);
    }
    const desk = layout.desks.find((candidate) => candidate.id === deskId);
    if (!desk) throw new AuthError('That desk is not on the floor plan', 404);
    const holder = [...users.values()].find((other) => other.deskId === deskId && other.id !== userId);
    if (holder) throw new AuthError(`That desk is ${holder.name}'s`, 409);
    user.deskId = deskId;
    persistUsers();
    return publicUser(user);
  }

  function deskClaims() {
    const claims = {};
    for (const user of users.values()) {
      if (user.deskId) claims[user.deskId] = { userId: user.id, name: user.name };
    }
    return claims;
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
    releaseMissingDesks();
    return layout;
  }

  function resetLayout() {
    layout = defaultLayout;
    writeJsonAtomic(layoutFile, layout);
    releaseMissingDesks();
    return layout;
  }

  // A desk taken off the floor plan is no longer anyone's.
  function releaseMissingDesks() {
    const ids = new Set(layout.desks.map((desk) => desk.id));
    let changed = false;
    for (const user of users.values()) {
      if (user.deskId && !ids.has(user.deskId)) {
        delete user.deskId;
        changed = true;
      }
    }
    if (changed) persistUsers();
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
    updateProfile,
    claimDesk,
    deskClaims,
    publicUser: (id) => (users.has(id) ? publicUser(users.get(id)) : null),
    inviteRequired: () => Boolean(inviteCode) && users.size > 0,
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
