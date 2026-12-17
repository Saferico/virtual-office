import test from 'node:test';
import assert from 'node:assert/strict';
import {
  OFFICE_CHANNEL,
  appendMessage,
  channelMessages,
  channelRecipients,
  createHistory,
  dmChannelId,
  initialChannels,
  resolveChannel,
  roomChannelId,
} from '../server/chat.js';
import { addUser, createPresence, setPosition } from '../server/presence.js';
import { normalizeLayout } from '../shared/layout.js';

const layout = normalizeLayout({
  width: 800,
  height: 600,
  spawn: { x: 150, y: 150 },
  rooms: [
    { id: 'studio', name: 'Studio', type: 'open', x: 40, y: 40, w: 320, h: 240, doors: [{ side: 'e', offset: 90, width: 100 }] },
    { id: 'den', name: 'Den', type: 'office', x: 460, y: 40, w: 300, h: 240, doors: [{ side: 'w', offset: 90, width: 100 }] },
  ],
});

test('channel ids are stable regardless of who asks', () => {
  assert.equal(dmChannelId('b', 'a'), dmChannelId('a', 'b'));
  assert.equal(roomChannelId('studio'), 'room:studio');
  assert.equal(roomChannelId(null), null);
});

test('a direct message needs the two people to be close', () => {
  const blocked = resolveChannel({ kind: 'dm', peerId: 'b' }, { selfId: 'a', roomId: 'studio', near: [] });
  assert.match(blocked.error, /Walk closer/);

  const allowed = resolveChannel({ kind: 'dm', peerId: 'b' }, { selfId: 'a', roomId: 'studio', near: ['b'] });
  assert.equal(allowed.id, dmChannelId('a', 'b'));
  assert.equal(allowed.audience, 'dm');
});

test('a room channel needs you to be in that room', () => {
  const hallway = resolveChannel({ kind: 'room' }, { selfId: 'a', roomId: null, near: [] });
  assert.match(hallway.error, /hallway/);

  const wrongRoom = resolveChannel({ kind: 'room', roomId: 'den' }, { selfId: 'a', roomId: 'studio', near: [] });
  assert.match(wrongRoom.error, /only post in the room/);

  const right = resolveChannel({ kind: 'room' }, { selfId: 'a', roomId: 'studio', near: [] });
  assert.equal(right.id, 'room:studio');
});

test('the office channel is always open', () => {
  const channel = resolveChannel({ kind: 'office' }, { selfId: 'a', roomId: null, near: [] });
  assert.equal(channel.id, OFFICE_CHANNEL);
});

test('messages go to the right people', () => {
  const state = createPresence(layout, { proximityRadius: 130 });
  addUser(state, { id: 'a', name: 'Ada', color: '#fff' });
  addUser(state, { id: 'b', name: 'Bo', color: '#000' });
  addUser(state, { id: 'c', name: 'Cy', color: '#00f' });
  // Walk c through the two doorways into the den.
  setPosition(state, 'c', 400, 180, { maxStep: 900 });
  setPosition(state, 'c', 620, 150, { maxStep: 900 });

  assert.deepEqual(channelRecipients({ audience: 'office' }, state).sort(), ['a', 'b', 'c']);
  assert.deepEqual(channelRecipients({ audience: 'room', roomId: 'den' }, state), ['c']);
  assert.deepEqual(channelRecipients({ audience: 'dm', id: dmChannelId('a', 'b') }, state).sort(), ['a', 'b']);
});

test('history keeps the newest messages and drops the oldest', () => {
  const history = createHistory(3);
  for (let i = 0; i < 5; i += 1) {
    appendMessage(history, OFFICE_CHANNEL, { id: String(i), body: `m${i}` });
  }
  assert.deepEqual(channelMessages(history, OFFICE_CHANNEL).map((message) => message.id), ['2', '3', '4']);
});

test('a newcomer preloads the office, their room and nearby direct messages', () => {
  const state = createPresence(layout, { proximityRadius: 130 });
  addUser(state, { id: 'a', name: 'Ada', color: '#fff' });
  addUser(state, { id: 'b', name: 'Bo', color: '#000' });

  const channels = initialChannels(state, 'a');
  assert.ok(channels.includes(OFFICE_CHANNEL));
  assert.ok(channels.includes('room:studio'));
  assert.ok(channels.includes(dmChannelId('a', 'b')));
});
