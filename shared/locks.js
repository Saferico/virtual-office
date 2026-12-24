// Private rooms. Someone inside a meeting room or an office can lock it: the
// doorways then act as walls for everyone not let in, on the server (which
// enforces it) and in the browser (which predicts and plans routes with it).
// Outsiders knock; anyone inside can let them in.

import { clamp } from './geometry.js';
import { roomById } from './layout.js';

export const LOCKABLE_TYPES = ['meeting', 'office', 'other'];

// How far outside a room's rectangle still counts as "at the door", for
// knocking and for being let in when the room is locked.
export const DOOR_REACH = 120;
export const LOCK_MARGIN = 30;

export function isLockable(room) {
  return Boolean(room) && LOCKABLE_TYPES.includes(room.type);
}

// The gaps of a room's doors, as wall segments that close them.
export function doorWalls(room) {
  const { x, y, w, h } = room;
  const walls = [];
  for (const door of room.doors ?? []) {
    const length = door.side === 'n' || door.side === 's' ? w : h;
    const start = clamp(Number(door.offset) || 0, 0, length);
    const end = clamp(start + (Number(door.width) || 0), start, length);
    if (end <= start) continue;
    if (door.side === 'n') walls.push({ x1: x + start, y1: y, x2: x + end, y2: y });
    if (door.side === 's') walls.push({ x1: x + start, y1: y + h, x2: x + end, y2: y + h });
    if (door.side === 'w') walls.push({ x1: x, y1: y + start, x2: x, y2: y + end });
    if (door.side === 'e') walls.push({ x1: x + w, y1: y + start, x2: x + w, y2: y + end });
  }
  return walls.map((wall) => ({ ...wall, roomId: room.id, locked: true }));
}

// Distance from a point to a room's rectangle (0 inside).
export function distanceToRoom(room, px, py) {
  const dx = Math.max(room.x - px, 0, px - (room.x + room.w));
  const dy = Math.max(room.y - py, 0, py - (room.y + room.h));
  return Math.hypot(dx, dy);
}

// `locks` is a list of { roomId, allowed: [userIds] } or a Map of the same.
export function wallsFor(layout, baseWalls, locks, userId) {
  const list = locks instanceof Map ? [...locks.values()] : locks ?? [];
  if (list.length === 0) return baseWalls;
  const extra = [];
  for (const lock of list) {
    const allowed = lock.allowed instanceof Set ? lock.allowed.has(userId) : (lock.allowed ?? []).includes(userId);
    if (allowed) continue;
    const room = roomById(layout, lock.roomId);
    if (room) extra.push(...doorWalls(room));
  }
  return extra.length > 0 ? [...baseWalls, ...extra] : baseWalls;
}
