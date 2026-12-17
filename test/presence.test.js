import test from 'node:test';
import assert from 'node:assert/strict';
import {
  addUser,
  createPresence,
  nearbyIds,
  proximityPairs,
  removeUser,
  setPosition,
  setStatus,
  snapshot,
} from '../server/presence.js';
import { normalizeLayout } from '../shared/layout.js';

// Proximity tests run on an open floor so they measure distance, not walls.
const openLayout = normalizeLayout({ width: 800, height: 600, spawn: { x: 150, y: 150 }, rooms: [] });

// One closed room, used for the wall test.
const walledLayout = normalizeLayout({
  width: 800,
  height: 600,
  spawn: { x: 150, y: 150 },
  rooms: [{ id: 'studio', name: 'Studio', type: 'open', x: 40, y: 40, w: 320, h: 240, doors: [] }],
});

function fresh() {
  return createPresence(openLayout, { proximityRadius: 130 });
}

test('a new avatar spawns inside the floor and reports its room', () => {
  const state = createPresence(walledLayout, { proximityRadius: 130 });
  const user = addUser(state, { id: 'a', name: 'Ada', color: '#fff' });
  assert.equal(user.roomId, 'studio');
  assert.equal(snapshot(state).length, 1);
});

test('two people standing close are near, and walking apart separates them', () => {
  const state = fresh();
  addUser(state, { id: 'a', name: 'Ada', color: '#fff' });
  addUser(state, { id: 'b', name: 'Bo', color: '#000' });

  assert.deepEqual(proximityPairs(state), [['a', 'b']]);
  assert.deepEqual(nearbyIds(state, 'a'), ['b']);

  setPosition(state, 'b', 600, 150, { maxStep: 400 });
  assert.deepEqual(proximityPairs(state), []);
  assert.deepEqual(nearbyIds(state, 'a'), []);
});

test('proximity is symmetric and does not include yourself', () => {
  const state = fresh();
  addUser(state, { id: 'a', name: 'Ada', color: '#fff' });
  addUser(state, { id: 'b', name: 'Bo', color: '#000' });
  addUser(state, { id: 'c', name: 'Cy', color: '#00f' });
  setPosition(state, 'c', 700, 500, { maxStep: 900 });

  const pairs = proximityPairs(state);
  assert.equal(pairs.length, 1);
  assert.deepEqual(nearbyIds(state, 'a'), ['b']);
  assert.ok(!nearbyIds(state, 'a').includes('a'));
});

test('status changes are validated', () => {
  const state = fresh();
  addUser(state, { id: 'a', name: 'Ada', color: '#fff' });
  setStatus(state, 'a', 'busy');
  assert.equal(snapshot(state)[0].status, 'busy');
  assert.throws(() => setStatus(state, 'a', 'sleeping'), /unknown status/);
});

test('movement is capped per message so nobody teleports', () => {
  const state = fresh();
  addUser(state, { id: 'a', name: 'Ada', color: '#fff' });
  const before = snapshot(state)[0];
  const accepted = setPosition(state, 'a', 700, 500, { maxStep: 90 });
  const moved = Math.hypot(accepted.x - before.x, accepted.y - before.y);
  assert.ok(moved <= 91, `moved ${moved}px in one step`);
});

test('walls stop a walk, and the room follows the avatar', () => {
  const state = createPresence(walledLayout, { proximityRadius: 130 });
  addUser(state, { id: 'a', name: 'Ada', color: '#fff' });
  // Studio has no doors, so leaving it is impossible.
  for (let i = 0; i < 20; i += 1) setPosition(state, 'a', 700, 150, { maxStep: 90 });
  const user = snapshot(state)[0];
  assert.equal(user.roomId, 'studio');
  assert.ok(user.x < 360, 'still inside the studio');
});

test('removing a user takes them out of proximity', () => {
  const state = fresh();
  addUser(state, { id: 'a', name: 'Ada', color: '#fff' });
  addUser(state, { id: 'b', name: 'Bo', color: '#000' });
  removeUser(state, 'b');
  assert.deepEqual(nearbyIds(state, 'a'), []);
  assert.equal(snapshot(state).length, 1);
});
