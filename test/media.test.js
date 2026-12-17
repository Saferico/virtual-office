import test from 'node:test';
import assert from 'node:assert/strict';
import {
  VIDEO_PARTICIPANT_LIMIT,
  callMembers,
  createMediaState,
  isInCall,
  joinCall,
  leaveCall,
  leaveEveryCall,
  mediaModeFor,
  roomMode,
  shareACall,
} from '../server/media.js';

test('the video ceiling is eight people in a room', () => {
  assert.equal(VIDEO_PARTICIPANT_LIMIT, 8);
  assert.equal(mediaModeFor(1), 'video');
  assert.equal(mediaModeFor(8), 'video');
  assert.equal(mediaModeFor(9), 'audio');
});

test('a call is scoped to one room', () => {
  const state = createMediaState();
  joinCall(state, { roomId: 'studio', userId: 'a' });
  joinCall(state, { roomId: 'den', userId: 'b' });

  assert.equal(isInCall(state, 'studio', 'a'), true);
  assert.equal(isInCall(state, 'studio', 'b'), false);
  assert.equal(shareACall(state, 'a', 'b'), false);
  assert.equal(callMembers(state, 'studio').length, 1);
});

test('you cannot join a call without standing in a room', () => {
  const state = createMediaState();
  const result = joinCall(state, { roomId: null, userId: 'a' });
  assert.match(result.error, /Stand in a room/);
});

test('joining and leaving keeps the roster and the mode honest', () => {
  const state = createMediaState();
  for (let i = 0; i < 8; i += 1) joinCall(state, { roomId: 'studio', userId: `u${i}` });
  assert.equal(roomMode(state, 'studio'), 'video');

  joinCall(state, { roomId: 'studio', userId: 'u8' });
  assert.equal(roomMode(state, 'studio'), 'audio');

  leaveCall(state, 'studio', 'u8');
  assert.equal(roomMode(state, 'studio'), 'video');

  leaveEveryCall(state, 'u0');
  assert.equal(callMembers(state, 'studio').length, 7);
  assert.equal(shareACall(state, 'u0', 'u1'), false);
});

test('an emptied room leaves no call behind', () => {
  const state = createMediaState();
  joinCall(state, { roomId: 'studio', userId: 'a' });
  leaveCall(state, 'studio', 'a');
  assert.equal(state.calls.has('studio'), false);
  assert.equal(roomMode(state, 'studio'), null);
});
