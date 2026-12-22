// Route finding: a click on a far room walks through the doorways, and every
// step of the route is one the server would accept.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildWalls, resolveMove, AVATAR_RADIUS, WALL_CLEARANCE } from '../shared/collision.js';
import { normalizeLayout, roomAt } from '../shared/layout.js';
import { findPath, segmentClear } from '../shared/pathfind.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const office = normalizeLayout(JSON.parse(fs.readFileSync(path.join(root, 'office.json'), 'utf8')));
const walls = buildWalls(office);

const TWO_ROOMS = normalizeLayout({
  width: 800,
  height: 600,
  spawn: { x: 150, y: 150 },
  rooms: [
    { id: 'studio', name: 'Studio', type: 'open', x: 40, y: 40, w: 320, h: 240, doors: [{ side: 'e', offset: 90, width: 100 }] },
    { id: 'den', name: 'Den', type: 'office', x: 420, y: 40, w: 320, h: 240, doors: [{ side: 'w', offset: 90, width: 100 }] },
    { id: 'vault', name: 'Vault', type: 'office', x: 420, y: 320, w: 320, h: 240, doors: [] },
  ],
});
const twoRoomWalls = buildWalls(TWO_ROOMS);

// Walk a route the way the browser does: small steps, each resolved against
// the walls. Returns where the avatar ends up.
function walk(layout, layoutWalls, from, route) {
  let me = { ...from };
  for (const waypoint of route) {
    for (let guard = 0; guard < 2000; guard += 1) {
      const dx = waypoint.x - me.x;
      const dy = waypoint.y - me.y;
      const distance = Math.hypot(dx, dy);
      if (distance < 1) break;
      const step = Math.min(12, distance);
      const next = resolveMove(layout, layoutWalls, me, { x: me.x + (dx / distance) * step, y: me.y + (dy / distance) * step }, AVATAR_RADIUS);
      assert.ok(next.x !== me.x || next.y !== me.y, `stuck at ${me.x.toFixed(1)},${me.y.toFixed(1)}`);
      me = next;
    }
  }
  return me;
}

test('a straight line with nothing in the way is a one-step route', () => {
  const route = findPath(office, walls, { x: 120, y: 120 }, { x: 300, y: 200 });
  assert.deepEqual(route, [{ x: 300, y: 200 }]);
});

test('walking from the lobby to the design studio goes through the doors', () => {
  const from = { x: 200, y: 170 };
  const to = { x: 1300, y: 200 };
  assert.equal(segmentClear(walls, from, to), false, 'the straight line is blocked');
  const route = findPath(office, walls, from, to);
  assert.ok(route && route.length > 1);
  let anchor = from;
  for (const point of route) {
    assert.ok(segmentClear(walls, anchor, point, WALL_CLEARANCE), 'each leg of the route is one the server accepts');
    anchor = point;
  }
  const end = walk(office, walls, from, route);
  assert.equal(roomAt(office, end.x, end.y)?.id, 'design');
  assert.ok(Math.hypot(end.x - to.x, end.y - to.y) < 2);
});

test('the route between two rooms uses both doorways', () => {
  const from = { x: 150, y: 150 };
  const to = { x: 650, y: 150 };
  const route = findPath(TWO_ROOMS, twoRoomWalls, from, to);
  assert.ok(route);
  const end = walk(TWO_ROOMS, twoRoomWalls, from, route);
  assert.equal(roomAt(TWO_ROOMS, end.x, end.y)?.id, 'den');
});

test('a room with no door cannot be reached', () => {
  const route = findPath(TWO_ROOMS, twoRoomWalls, { x: 150, y: 150 }, { x: 580, y: 440 });
  if (route) {
    const end = walk(TWO_ROOMS, twoRoomWalls, { x: 150, y: 150 }, route);
    assert.notEqual(roomAt(TWO_ROOMS, end.x, end.y)?.id, 'vault', 'the walled room stays out of reach');
  }
});

test('a click off the floor walks to the nearest point on it', () => {
  const route = findPath(office, walls, { x: 200, y: 170 }, { x: -200, y: 170 });
  assert.ok(route && route.length > 0);
  const last = route[route.length - 1];
  assert.ok(last.x >= AVATAR_RADIUS && last.y >= AVATAR_RADIUS);
});

test('two hundred random walks across the office never get stuck on a wall', async () => {
  const { createPresence, isStandable } = await import('../server/presence.js');
  const state = createPresence(office);
  let seed = 7;
  const random = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  for (let run = 0; run < 200; run += 1) {
    let from;
    do from = { x: random() * office.width, y: random() * office.height };
    while (!isStandable(state, from.x, from.y));
    const to = { x: random() * office.width, y: random() * office.height };
    const route = findPath(office, walls, from, to);
    assert.ok(route, `no route from ${JSON.stringify(from)} to ${JSON.stringify(to)}`);
    const end = walk(office, walls, from, route);
    const last = route[route.length - 1];
    assert.ok(Math.hypot(end.x - last.x, end.y - last.y) < 2);
  }
});
