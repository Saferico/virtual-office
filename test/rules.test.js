// Small shared rules: rate limits, spatial audio falloff and the reaction list.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createLimiter } from '../server/ratelimit.js';
import { spatialGain, SPATIAL_MIN_GAIN } from '../shared/spatial.js';
import { REACTIONS, isReaction } from '../shared/reactions.js';

test('a token bucket allows a burst, refuses the rest and refills', () => {
  let clock = 0;
  const limiter = createLimiter({ capacity: 3, refillPerSecond: 1, now: () => clock });
  assert.equal(limiter.take('a'), true);
  assert.equal(limiter.take('a'), true);
  assert.equal(limiter.take('a'), true);
  assert.equal(limiter.take('a'), false);
  assert.equal(limiter.take('b'), true, 'keys are independent');
  clock += 1000;
  assert.equal(limiter.take('a'), true);
  assert.equal(limiter.take('a'), false);
  clock += 10000;
  limiter.prune();
  assert.equal(limiter.size(), 0, 'full buckets are forgotten');
});

test('spatial audio is full volume up close, quieter far away, never silent', () => {
  assert.equal(spatialGain(0), 1);
  assert.equal(spatialGain(60), 1);
  const mid = spatialGain(300);
  assert.ok(mid < 1 && mid > SPATIAL_MIN_GAIN);
  assert.ok(spatialGain(400) < mid, 'volume keeps falling with distance');
  assert.equal(spatialGain(5000), SPATIAL_MIN_GAIN);
  assert.equal(spatialGain(Number.NaN), 1);
});

test('only listed reactions are accepted', () => {
  assert.equal(REACTIONS.length, 8);
  assert.equal(isReaction('👋'), true);
  assert.equal(isReaction('<script>'), false);
  assert.equal(isReaction(42), false);
});
