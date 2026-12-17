import test from 'node:test';
import assert from 'node:assert/strict';
import { buildWalls, isBlocked, resolveMove, roomWalls } from '../shared/collision.js';
import { normalizeLayout } from '../shared/layout.js';

const layout = normalizeLayout({
  width: 800,
  height: 600,
  rooms: [
    {
      id: 'studio',
      name: 'Studio',
      type: 'open',
      x: 100,
      y: 100,
      w: 300,
      h: 200,
      doors: [{ side: 's', offset: 100, width: 100 }],
    },
  ],
});

const walls = buildWalls(layout);

test('a room with one door produces four wall runs and a gap', () => {
  const segments = roomWalls(layout.rooms[0]);
  assert.equal(segments.length, 5);
  const south = segments.filter((segment) => segment.side === 's');
  assert.equal(south.length, 2);
  const gapStart = Math.min(south[0].x2, south[1].x1);
  const gapEnd = Math.max(south[0].x2, south[1].x1);
  assert.equal(gapEnd - gapStart, 100);
});

test('walking into a wall is blocked', () => {
  assert.equal(isBlocked(walls, 150, 150, 150, 400), true);
});

test('walking through the doorway is allowed', () => {
  assert.equal(isBlocked(walls, 250, 250, 250, 320), false);
});

test('a blocked step stops the avatar, and the doorway lets it through', () => {
  const atWall = { x: 150, y: 280 };
  const blocked = resolveMove(layout, walls, atWall, { x: 150, y: 330 });
  assert.equal(blocked.y, 280, 'a wall stops the step');

  const atDoor = { x: 250, y: 280 };
  const throughDoor = resolveMove(layout, walls, atDoor, { x: 250, y: 320 });
  assert.equal(throughDoor.y, 320, 'the doorway at x=250 is open');

  const slide = resolveMove(layout, walls, atWall, { x: 240, y: 280 });
  assert.equal(slide.x, 240, 'moving parallel to the wall is fine');
});

test('the floor bounds clamp an avatar', () => {
  const resolved = resolveMove(layout, walls, { x: 400, y: 500 }, { x: -50, y: 900 });
  assert.ok(resolved.x >= 0 && resolved.y <= layout.height);
});

test('door offset and width are respected', () => {
  const room = normalizeLayout({
    width: 400,
    height: 400,
    rooms: [{ id: 'r', name: 'R', type: 'office', x: 0, y: 0, w: 300, h: 300, doors: [{ side: 'n', offset: 20, width: 80 }] }],
  }).rooms[0];
  const segments = roomWalls(room).filter((segment) => segment.side === 'n');
  assert.equal(segments.length, 2);
  assert.equal(segments[0].x2, 20);
  assert.equal(segments[1].x1, 100);
});
