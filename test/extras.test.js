// Small client rules: automatic away and links in chat.

import test from 'node:test';
import assert from 'node:assert/strict';
import { IDLE_AWAY_MS, autoStatus } from '../shared/idle.js';
import { linkParts } from '../shared/links.js';

test('idle people go away automatically and come back on activity', () => {
  assert.deepEqual(autoStatus({ status: 'available', auto: false, idleMs: IDLE_AWAY_MS }), { status: 'away', auto: true });
  assert.equal(autoStatus({ status: 'available', auto: false, idleMs: 1000 }), null);
  assert.deepEqual(autoStatus({ status: 'away', auto: true, idleMs: 0 }), { status: 'available', auto: false });
  assert.equal(autoStatus({ status: 'away', auto: false, idleMs: 0 }), null, 'a chosen away stays');
  assert.equal(autoStatus({ status: 'busy', auto: false, idleMs: IDLE_AWAY_MS * 3 }), null, 'busy is never overridden');
});

test('only http and https addresses become links, without trailing punctuation', () => {
  const parts = linkParts('Docs: https://example.com/a?b=1. Not javascript:alert(1) or <b>.');
  assert.deepEqual(parts[1], { text: 'https://example.com/a?b=1', href: 'https://example.com/a?b=1' });
  assert.equal(parts.filter((part) => part.href).length, 1);
  assert.equal(parts.map((part) => part.text).join(''), 'Docs: https://example.com/a?b=1. Not javascript:alert(1) or <b>.');
  assert.deepEqual(linkParts('plain'), [{ text: 'plain' }]);
});
