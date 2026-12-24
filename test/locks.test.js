// Private rooms: a locked door is a wall for everyone not let in.

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  addUser,
  admitToRoom,
  createPresence,
  lockRoom,
  releaseEmptyLocks,
  removeUser,
  setLayout,
  setPosition,
  unlockRoom,
} from '../server/presence.js';
import { normalizeLayout } from '../shared/layout.js';
import { doorWalls, distanceToRoom, wallsFor } from '../shared/locks.js';
import { buildWalls } from '../shared/collision.js';

// A meeting room with one door on its west side, and an open area outside.
const layout = normalizeLayout({
  width: 800,
  height: 600,
  spawn: { x: 100, y: 150 },
  rooms: [
    { id: 'meet', name: 'Meet', type: 'meeting', x: 300, y: 40, w: 300, h: 240, doors: [{ side: 'w', offset: 70, width: 100 }] },
    { id: 'open', name: 'Open', type: 'open', x: 300, y: 320, w: 300, h: 240, doors: [{ side: 'w', offset: 70, width: 100 }] },
  ],
});

// Walk in small steps toward a point, the way a browser sends moves.
function walk(state, id, x, y, steps = 60) {
  for (let i = 0; i < steps; i += 1) setPosition(state, id, x, y, { maxStep: 12 });
  return state.users.get(id);
}

function setup() {
  const state = createPresence(layout);
  addUser(state, { id: 'host', name: 'Host', color: '#fff', x: 450, y: 160 });
  addUser(state, { id: 'guest', name: 'Guest', color: '#fff', x: 200, y: 160 });
  return state;
}

test('door walls close exactly the doorway gap', () => {
  const [wall] = doorWalls(layout.rooms[0]);
  assert.deepEqual([wall.x1, wall.y1, wall.x2, wall.y2], [300, 110, 300, 210]);
  assert.equal(distanceToRoom(layout.rooms[0], 450, 160), 0);
  assert.equal(distanceToRoom(layout.rooms[0], 200, 160), 100);
  const walls = buildWalls(layout);
  assert.equal(wallsFor(layout, walls, [], 'guest'), walls, 'no locks, no extra walls');
  assert.equal(wallsFor(layout, walls, [{ roomId: 'meet', allowed: ['guest'] }], 'guest'), walls);
  assert.equal(wallsFor(layout, walls, [{ roomId: 'meet', allowed: [] }], 'guest').length, walls.length + 1);
});

test('a locked room keeps outsiders out and lets its people move freely', () => {
  const state = setup();
  assert.equal(lockRoom(state, 'host').roomId, 'meet');
  const guest = walk(state, 'guest', 450, 160);
  assert.notEqual(guest.roomId, 'meet', 'the guest stays outside');
  const host = walk(state, 'host', 200, 200);
  assert.equal(host.roomId, null, 'the host walks out through the door');
  walk(state, 'host', 450, 160);
  assert.equal(state.users.get('host').roomId, 'meet', 'and back in');
});

test('only lockable rooms lock, and only from inside', () => {
  const state = setup();
  assert.ok(lockRoom(state, 'guest').error, 'the hallway cannot be locked');
  walk(state, 'guest', 200, 440);
  walk(state, 'guest', 450, 440);
  assert.equal(state.users.get('guest').roomId, 'open');
  assert.ok(lockRoom(state, 'guest').error, 'an open-plan room cannot be locked');
});

test('someone inside can let a knocker in', () => {
  const state = setup();
  lockRoom(state, 'host');
  assert.ok(admitToRoom(state, 'guest', 'meet', 'guest').error, 'an outsider cannot let themselves in');
  assert.equal(admitToRoom(state, 'host', 'meet', 'guest').guestId, 'guest');
  walk(state, 'guest', 450, 160);
  assert.equal(state.users.get('guest').roomId, 'meet');
});

test('unlocking needs someone inside, and an empty room opens again', () => {
  const state = setup();
  lockRoom(state, 'host');
  assert.ok(unlockRoom(state, 'guest', 'meet').error);
  assert.equal(unlockRoom(state, 'guest', 'meet', { force: true }).roomId, 'meet', 'the owner can always unlock');

  lockRoom(state, 'host');
  assert.deepEqual(releaseEmptyLocks(state), [], 'the host is still inside');
  removeUser(state, 'host');
  assert.deepEqual(releaseEmptyLocks(state), ['meet']);
  assert.equal(state.locks.size, 0);
});

test('a floor plan change drops locks on rooms that can no longer lock', () => {
  const state = setup();
  lockRoom(state, 'host');
  setLayout(state, normalizeLayout({ ...layout, rooms: layout.rooms.map((room) => ({ ...room, type: 'open' })) }));
  assert.equal(state.locks.size, 0);
});
