// Floor plan validation: what an owner may save, and what never crashes a save.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeLayout, validateLayout } from '../shared/layout.js';
const TEST_LAYOUT = {
  width: 800,
  height: 600,
  spawn: { x: 150, y: 150 },
  rooms: [
    { id: 'studio', name: 'Studio', type: 'open', x: 40, y: 40, w: 320, h: 240, doors: [{ side: 'e', offset: 90, width: 100 }] },
  ],
  desks: [],
  props: [],
};

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('the bundled floor plan is valid', () => {
  const office = JSON.parse(fs.readFileSync(path.join(root, 'office.json'), 'utf8'));
  assert.deepEqual(validateLayout(office), { ok: true, errors: [] });
});

test('broken desks and props are refused, and normalizing them never throws', () => {
  const broken = { ...TEST_LAYOUT, desks: [null, { x: 10 }], props: [42] };
  const result = validateLayout(broken);
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((error) => error.includes('desks')));
  assert.ok(result.errors.some((error) => error.includes('props')));
  const normalized = normalizeLayout(broken);
  assert.equal(normalized.desks.length, 1);
  assert.equal(normalized.props.length, 0);
});

test('a spawn point outside the floor is refused', () => {
  const result = validateLayout({ ...TEST_LAYOUT, spawn: { x: 5000, y: 10 } });
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((error) => error.includes('spawn')));
});

test('oversized ids, door lists and item lists are refused', () => {
  const room = TEST_LAYOUT.rooms[0];
  const longId = validateLayout({ ...TEST_LAYOUT, rooms: [{ ...room, id: 'x'.repeat(65) }] });
  assert.equal(longId.ok, false);

  const doors = Array.from({ length: 9 }, () => ({ side: 'n', offset: 0, width: 60 }));
  const manyDoors = validateLayout({ ...TEST_LAYOUT, rooms: [{ ...room, doors }] });
  assert.equal(manyDoors.ok, false);

  const desks = Array.from({ length: 501 }, (_, index) => ({ id: `d${index}`, x: 0, y: 0 }));
  const manyDesks = validateLayout({ ...TEST_LAYOUT, desks });
  assert.equal(manyDesks.ok, false);
});
