// Presence is deliberately pure: a plain state object in, plain values out.
// That keeps the room and proximity rules unit-testable without a socket.

import { buildWalls, resolveMove, clampToBounds, overlapsWall, AVATAR_RADIUS, WALL_CLEARANCE } from '../shared/collision.js';
import { roomAt, spawnPoint } from '../shared/layout.js';
import { distance } from '../shared/geometry.js';

export const STATUSES = ['available', 'busy', 'away'];
export const DEFAULT_STATUS = 'available';
export const DEFAULT_PROXIMITY_RADIUS = 130;

export function createPresence(layout, { proximityRadius = DEFAULT_PROXIMITY_RADIUS } = {}) {
  return {
    layout,
    walls: buildWalls(layout),
    proximityRadius,
    users: new Map(),
    seq: 0,
  };
}

export function setLayout(state, layout) {
  state.layout = layout;
  state.walls = buildWalls(layout);
  for (const user of state.users.values()) {
    const clamped = resolveMove(layout, state.walls, user, user);
    user.x = clamped.x;
    user.y = clamped.y;
    user.roomId = roomAt(layout, user.x, user.y)?.id ?? null;
  }
  return state;
}

// A newcomer is nudged off the spawn point so two people arriving at the same
// time do not stand inside each other.
// A known position (someone reconnecting after a blip) is used as is when it
// is still a legal place to stand, so they come back where they were.
export function isStandable(state, x, y) {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
  const clamped = clampToBounds(state.layout, x, y, AVATAR_RADIUS);
  if (Math.abs(clamped.x - x) > 1e-6 || Math.abs(clamped.y - y) > 1e-6) return false;
  return !overlapsWall(state.walls, x, y, WALL_CLEARANCE);
}

export function addUser(state, { id, name, color, status = DEFAULT_STATUS, x, y }) {
  if (state.users.has(id)) return state.users.get(id);
  const spawn = spawnPoint(state.layout);
  const offset = (state.users.size % 8) * 26;
  const placed = isStandable(state, x, y)
    ? { x, y }
    : resolveMove(state.layout, state.walls, spawn, { x: spawn.x + offset, y: spawn.y + offset }, AVATAR_RADIUS);
  const user = {
    id,
    name,
    color,
    status: STATUSES.includes(status) ? status : DEFAULT_STATUS,
    x: placed.x,
    y: placed.y,
    roomId: roomAt(state.layout, placed.x, placed.y)?.id ?? null,
    seq: (state.seq += 1),
  };
  state.users.set(id, user);
  return user;
}

export function removeUser(state, id) {
  return state.users.delete(id);
}

export function getUser(state, id) {
  return state.users.get(id) ?? null;
}

export function setStatus(state, id, status) {
  const user = state.users.get(id);
  if (!user) throw new Error(`unknown user ${id}`);
  if (!STATUSES.includes(status)) throw new Error(`unknown status ${status}`);
  user.status = status;
  return user;
}

// Move an avatar, respecting walls and the floor bounds. Returns the position
// the server actually accepted, which the client then adopts.
export function setPosition(state, id, x, y, { maxStep = 90 } = {}) {
  const user = state.users.get(id);
  if (!user) throw new Error(`unknown user ${id}`);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return { x: user.x, y: user.y };

  const step = distance(user.x, user.y, x, y);
  let target = { x, y };
  if (step > maxStep) {
    // Never let one message teleport an avatar across the office.
    const ratio = maxStep / step;
    target = { x: user.x + (x - user.x) * ratio, y: user.y + (y - user.y) * ratio };
  }

  const accepted = resolveMove(state.layout, state.walls, { x: user.x, y: user.y }, target, AVATAR_RADIUS);
  user.x = accepted.x;
  user.y = accepted.y;
  user.roomId = roomAt(state.layout, user.x, user.y)?.id ?? null;
  return accepted;
}

export function roomOf(state, id) {
  const user = state.users.get(id);
  return user ? user.roomId : null;
}

export function nearbyIds(state, id, radius = state.proximityRadius) {
  const user = state.users.get(id);
  if (!user) return [];
  const result = [];
  for (const other of state.users.values()) {
    if (other.id === id) continue;
    if (distance(user.x, user.y, other.x, other.y) <= radius) result.push(other.id);
  }
  return result.sort();
}

// Every pair of avatars close enough to hear each other, deduplicated.
export function proximityPairs(state, radius = state.proximityRadius) {
  const users = [...state.users.values()];
  const pairs = [];
  for (let i = 0; i < users.length; i += 1) {
    for (let j = i + 1; j < users.length; j += 1) {
      if (distance(users[i].x, users[i].y, users[j].x, users[j].y) <= radius) {
        const ids = [users[i].id, users[j].id].sort();
        pairs.push(ids);
      }
    }
  }
  return pairs;
}

export function snapshot(state) {
  return [...state.users.values()].map((user) => ({
    id: user.id,
    name: user.name,
    color: user.color,
    status: user.status,
    x: Math.round(user.x * 10) / 10,
    y: Math.round(user.y * 10) / 10,
    roomId: user.roomId,
  }));
}

export function onlineCount(state) {
  return state.users.size;
}
