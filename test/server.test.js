// End-to-end checks over a real HTTP server and real WebSocket clients: join,
// movement, proximity chat, room chat, calls and signalling.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { TEST_LAYOUT, connectSocket, signIn, sleep, startTestServer } from './helpers.js';

async function withServer(fn) {
  const server = await startTestServer();
  try {
    await fn(server);
  } finally {
    await server.app.close();
  }
}

test('health, sign in and sessions', async () => {
  await withServer(async ({ url }) => {
    const health = await fetch(`${url}/healthz`).then((response) => response.json());
    assert.equal(health.ok, true);

    const first = await signIn(url, 'Ada', 'correct horse');
    assert.equal(first.user.name, 'Ada');
    assert.equal(first.user.isOwner, true, 'the first person to sign in owns the office');
    assert.ok(first.token);

    const again = await signIn(url, 'Ada', 'correct horse');
    assert.equal(again.user.id, first.user.id);

    const denied = await fetch(`${url}/api/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Ada', password: 'wrong' }),
    });
    assert.equal(denied.status, 401);

    const taken = await fetch(`${url}/api/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Ada', password: '' }),
    });
    assert.equal(taken.status, 401, 'a name with a password cannot be claimed without it');

    const me = await fetch(`${url}/api/session`, { headers: { authorization: `Bearer ${first.token}` } }).then((r) => r.json());
    assert.equal(me.user.name, 'Ada');
  });
});

test('a socket without a valid token is closed with 4401', async () => {
  await withServer(async ({ port }) => {
    const client = connectSocket(port, 'not-a-real-token');
    const closed = await client.closed;
    assert.equal(closed.code, 4401);
  });
});

test('two people see each other, and proximity opens a direct chat', async () => {
  await withServer(async ({ port, url }) => {
    const ada = await signIn(url, 'Ada');
    const bo = await signIn(url, 'Bo');

    const adaSocket = connectSocket(port, ada.token);
    await adaSocket.ready;
    const welcome = await adaSocket.waitFor((message) => message.t === 'welcome', { label: 'welcome' });
    assert.equal(welcome.office.rooms.length, 2);
    assert.equal(welcome.avatars.length, 1);

    const boSocket = connectSocket(port, bo.token);
    await boSocket.ready;
    const boWelcome = await boSocket.waitFor((message) => message.t === 'welcome', { label: 'welcome' });
    assert.equal(boWelcome.avatars.length, 2, 'both avatars are in the office');

    const seenByAda = await adaSocket.waitFor(
      (message) => message.t === 'avatars' && message.avatars.length === 2,
      { label: 'ada sees bo' },
    );
    assert.ok(seenByAda.avatars.some((avatar) => avatar.name === 'Bo'));

    const near = await adaSocket.waitFor((message) => message.t === 'near', { label: 'near' });
    assert.deepEqual(near.peers, [bo.user.id]);

    adaSocket.send({ t: 'chat', channel: { kind: 'dm', peerId: bo.user.id }, body: 'hello from across the desk' });
    const delivered = await boSocket.waitFor(
      (message) => message.t === 'chat' && message.message.body === 'hello from across the desk',
      { label: 'direct message' },
    );
    assert.equal(delivered.channelId, `dm:${[ada.user.id, bo.user.id].sort().join('|')}`);
    assert.equal(delivered.message.fromName, 'Ada');

    adaSocket.close();
    boSocket.close();
  });
});

test('movement is broadcast, and walls still apply on the server', async () => {
  await withServer(async ({ port, url }) => {
    const ada = await signIn(url, 'Ada');
    const bo = await signIn(url, 'Bo');
    const adaSocket = connectSocket(port, ada.token);
    const boSocket = connectSocket(port, bo.token);
    await adaSocket.ready;
    await boSocket.ready;
    await adaSocket.waitFor((message) => message.t === 'welcome');
    await boSocket.waitFor((message) => message.t === 'welcome');

    adaSocket.send({ t: 'move', x: 300, y: 150 });
    const moved = await boSocket.waitFor(
      (message) => message.t === 'move' && message.items.some(([id]) => id === ada.user.id),
      { label: 'move broadcast' },
    );
    const [, firstX, firstY] = moved.items.find(([id]) => id === ada.user.id);
    assert.ok(firstX > 150 && firstX <= 241, `one message may move at most 90px, got ${firstX}`);
    assert.ok(Math.abs(firstY - 150) < 20);

    for (let i = 0; i < 3; i += 1) adaSocket.send({ t: 'move', x: 300, y: 150 });
    const arrived = await boSocket.waitFor(
      (message) => message.t === 'move' && message.items.some(([id, x]) => id === ada.user.id && Math.abs(x - 300) < 20),
      { label: 'avatar arrives' },
    );
    assert.ok(arrived);

    // Studio has no doors in the test layout, so walking into the wall is refused.
    for (let i = 0; i < 12; i += 1) adaSocket.send({ t: 'move', x: 700, y: 150 });
    const correction = await adaSocket.waitFor((message) => message.t === 'correct', { label: 'wall correction' });
    assert.ok(correction.x < 360, 'the server kept the avatar inside the studio');

    adaSocket.close();
    boSocket.close();
  });
});

test('room and office channels only reach the right people', async () => {
  await withServer(async ({ port, url }) => {
    const ada = await signIn(url, 'Ada');
    const bo = await signIn(url, 'Bo');
    const adaSocket = connectSocket(port, ada.token);
    const boSocket = connectSocket(port, bo.token);
    await adaSocket.ready;
    await boSocket.ready;
    await adaSocket.waitFor((message) => message.t === 'welcome');
    await boSocket.waitFor((message) => message.t === 'welcome');

    adaSocket.send({ t: 'chat', channel: { kind: 'room' }, body: 'standup in five' });
    const roomMessage = await boSocket.waitFor(
      (message) => message.t === 'chat' && message.message.body === 'standup in five',
      { label: 'room message' },
    );
    assert.equal(roomMessage.channelId, 'room:studio');

    // Walk into the other room; the studio channel should stop reaching us.
    for (let i = 0; i < 6; i += 1) boSocket.send({ t: 'move', x: 500, y: 150 });
    await boSocket.waitFor(
      (message) => message.t === 'avatars' && message.avatars.some((avatar) => avatar.id === bo.user.id && avatar.roomId === 'den'),
      { label: 'bo walks into the den' },
    );

    adaSocket.send({ t: 'chat', channel: { kind: 'room' }, body: 'second room message' });
    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.ok(
      !boSocket.messages.some((message) => message.t === 'chat' && message.message.body === 'second room message'),
      'someone in another room does not receive the studio channel',
    );

    boSocket.send({ t: 'chat', channel: { kind: 'room', roomId: 'studio' }, body: 'wrong room' });
    const refusal = await boSocket.waitFor(
      (message) => message.t === 'error' && /only post in the room/.test(message.message),
      { label: 'wrong room refusal' },
    );
    assert.ok(refusal);

    adaSocket.close();
    boSocket.close();
  });
});

test('a call is scoped to the room and relays signalling between its members', async () => {
  await withServer(async ({ port, url }) => {
    const ada = await signIn(url, 'Ada');
    const bo = await signIn(url, 'Bo');
    const adaSocket = connectSocket(port, ada.token);
    const boSocket = connectSocket(port, bo.token);
    await adaSocket.ready;
    await boSocket.ready;
    const adaWelcome = await adaSocket.waitFor((message) => message.t === 'welcome');
    await boSocket.waitFor((message) => message.t === 'welcome');
    assert.equal(adaWelcome.mediaLimit, 8);

    adaSocket.send({ t: 'call:join', mode: 'video' });
    const adaJoined = await adaSocket.waitFor((message) => message.t === 'call:joined', { label: 'call joined' });
    assert.equal(adaJoined.mode, 'video');

    boSocket.send({ t: 'call:join', mode: 'video' });
    const roster = await boSocket.waitFor(
      (message) => message.t === 'call:state' && message.peers.length === 2,
      { label: 'two person roster' },
    );
    assert.equal(roster.roomId, 'studio');
    assert.equal(roster.mode, 'video');

    adaSocket.send({ t: 'rtc:signal', to: bo.user.id, signal: { description: { type: 'offer', sdp: 'fake-offer' } } });
    const signal = await boSocket.waitFor((message) => message.t === 'rtc:signal', { label: 'signal relay' });
    assert.equal(signal.from, ada.user.id);
    assert.equal(signal.signal.description.sdp, 'fake-offer');

    boSocket.send({ t: 'call:leave' });
    const afterLeave = await adaSocket.waitFor(
      (message) => message.t === 'call:state' && message.peers.length === 1,
      { label: 'roster shrinks' },
    );
    assert.equal(afterLeave.peers[0].id, ada.user.id);

    adaSocket.close();
    boSocket.close();
  });
});

test('walking out of a room ends that call', async () => {
  await withServer(async ({ port, url }) => {
    const ada = await signIn(url, 'Ada');
    const adaSocket = connectSocket(port, ada.token);
    await adaSocket.ready;
    await adaSocket.waitFor((message) => message.t === 'welcome');

    adaSocket.send({ t: 'call:join', mode: 'video' });
    await adaSocket.waitFor((message) => message.t === 'call:joined');

    for (let i = 0; i < 10; i += 1) adaSocket.send({ t: 'move', x: 500, y: 150 });
    const left = await adaSocket.waitFor((message) => message.t === 'call:left', { label: 'call ended by leaving' });
    assert.match(left.reason, /left the room/);

    adaSocket.close();
  });
});

test('only the owner can change the floor plan, and invalid plans are refused', async () => {
  await withServer(async ({ url }) => {
    const owner = await signIn(url, 'Ada');
    const guest = await signIn(url, 'Bo');
    const office = await fetch(`${url}/api/office`).then((response) => response.json());

    const renamed = {
      ...office.office,
      rooms: office.office.rooms.map((room) => (room.id === 'studio' ? { ...room, name: 'War room' } : room)),
    };

    const forbidden = await fetch(`${url}/api/office`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${guest.token}` },
      body: JSON.stringify({ office: renamed }),
    });
    assert.equal(forbidden.status, 403);

    const saved = await fetch(`${url}/api/office`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${owner.token}` },
      body: JSON.stringify({ office: renamed }),
    });
    assert.equal(saved.status, 200);
    assert.equal((await saved.json()).office.rooms[0].name, 'War room');

    const invalid = await fetch(`${url}/api/office`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${owner.token}` },
      body: JSON.stringify({ office: { width: 800, height: 600, rooms: [{ id: 'x', name: '', type: 'nope', x: -10, y: 0, w: 10, h: 10 }] } }),
    });
    assert.equal(invalid.status, 422);
    const body = await invalid.json();
    assert.ok(Array.isArray(body.errors) && body.errors.length > 0);
  });
});

test('a disconnect removes the avatar for everyone else', async () => {
  await withServer(async ({ port, url }) => {
    const ada = await signIn(url, 'Ada');
    const bo = await signIn(url, 'Bo');
    const adaSocket = connectSocket(port, ada.token);
    const boSocket = connectSocket(port, bo.token);
    await adaSocket.ready;
    await boSocket.ready;
    await adaSocket.waitFor((message) => message.t === 'welcome');
    await boSocket.waitFor((message) => message.t === 'welcome');
    await adaSocket.waitFor((message) => message.t === 'avatars' && message.avatars.length === 2);

    boSocket.close();
    const after = await adaSocket.waitFor(
      (message) => message.t === 'avatars' && message.avatars.length === 1,
      { label: 'bo disappears' },
    );
    assert.equal(after.avatars[0].name, 'Ada');

    adaSocket.close();
  });
});

test('a newcomer sees calls already running, and mute shows in the roster', async () => {
  await withServer(async ({ port, url }) => {
    const ada = await signIn(url, 'Ada');
    const adaSocket = connectSocket(port, ada.token);
    await adaSocket.ready;
    await adaSocket.waitFor((message) => message.t === 'welcome');

    adaSocket.send({ t: 'call:join', mode: 'video' });
    await adaSocket.waitFor((message) => message.t === 'call:joined');
    adaSocket.send({ t: 'call:tracks', audio: false, video: true });
    const muted = await adaSocket.waitFor(
      (message) => message.t === 'call:state' && message.peers[0]?.audio === false,
      { label: 'muted roster' },
    );
    assert.equal(muted.peers[0].video, true);

    const bo = await signIn(url, 'Bo');
    const boSocket = connectSocket(port, bo.token);
    await boSocket.ready;
    const welcome = await boSocket.waitFor((message) => message.t === 'welcome');
    assert.equal(welcome.calls.length, 1);
    assert.equal(welcome.calls[0].roomId, 'studio');
    assert.equal(welcome.calls[0].peers[0].id, ada.user.id);

    adaSocket.close();
    boSocket.close();
  });
});

test('a full-size WebRTC offer is relayed without closing the socket', async () => {
  await withServer(async ({ port, url }) => {
    const ada = await signIn(url, 'Ada');
    const bo = await signIn(url, 'Bo');
    const adaSocket = connectSocket(port, ada.token);
    const boSocket = connectSocket(port, bo.token);
    await adaSocket.ready;
    await boSocket.ready;
    await adaSocket.waitFor((message) => message.t === 'welcome');
    await boSocket.waitFor((message) => message.t === 'welcome');

    adaSocket.send({ t: 'call:join', mode: 'video' });
    boSocket.send({ t: 'call:join', mode: 'video' });
    await adaSocket.waitFor((message) => message.t === 'call:state' && message.peers.length === 2);

    // Real offers for audio plus video run well past 8 KB once escaped.
    const sdp = 'a=fake-line-of-an-offer\r\n'.repeat(700);
    adaSocket.send({ t: 'rtc:signal', to: bo.user.id, signal: { description: { type: 'offer', sdp } } });
    const signal = await boSocket.waitFor((message) => message.t === 'rtc:signal', { label: 'large offer' });
    assert.equal(signal.signal.description.sdp.length, sdp.length);
    assert.equal(adaSocket.socket.readyState, 1, 'the sender is still connected');

    adaSocket.close();
    boSocket.close();
  });
});

test('static files cannot be read from outside the public folder', async () => {
  await withServer(async ({ url, config }) => {
    fs.mkdirSync(config.publicDir, { recursive: true });
    fs.writeFileSync(path.join(config.publicDir, 'index.html'), '<!doctype html>');
    const sibling = `${config.publicDir}-old`;
    fs.mkdirSync(sibling, { recursive: true });
    fs.writeFileSync(path.join(sibling, 'secret.txt'), 'do not serve');

    const index = await fetch(`${url}/`);
    assert.equal(index.status, 200);

    const escaped = await fetch(`${url}/%2e%2e%2fpublic-old%2fsecret.txt`);
    assert.equal(escaped.status, 403);
    assert.doesNotMatch(await escaped.text(), /do not serve/);

    const malformed = await fetch(`${url}/%E0%A4%A`);
    assert.equal(malformed.status, 400);
  });
});

test('with OWNER_NAME set, the first person to sign in is not the owner', async () => {
  const server = await startTestServer({ ownerName: 'Bo' });
  try {
    const ada = await signIn(server.url, 'Ada');
    assert.equal(ada.user.isOwner, false);
    const bo = await signIn(server.url, 'Bo');
    assert.equal(bo.user.isOwner, true);
  } finally {
    await server.app.close();
  }
});

test('sign-ins and chat survive a restart', async () => {
  const first = await startTestServer({ persistChat: true });
  const ada = await signIn(first.url, 'Ada');
  const socket = connectSocket(first.port, ada.token);
  await socket.ready;
  await socket.waitFor((message) => message.t === 'welcome');
  socket.send({ t: 'chat', channel: { kind: 'office' }, body: 'still here after a deploy' });
  await socket.waitFor((message) => message.t === 'chat', { label: 'own message echoed' });
  socket.close();
  await first.app.close();

  const second = await startTestServer({ persistChat: true, dataDir: first.config.dataDir });
  try {
    const session = await fetch(`${second.url}/api/session`, { headers: { authorization: `Bearer ${ada.token}` } });
    assert.equal(session.status, 200, 'the old token still works');
    const again = connectSocket(second.port, ada.token);
    await again.ready;
    const welcome = await again.waitFor((message) => message.t === 'welcome');
    assert.equal(welcome.channels.office.at(-1).body, 'still here after a deploy');
    again.close();
  } finally {
    await second.app.close();
  }
});

test('reactions reach everyone and unknown ones are dropped', async () => {
  await withServer(async ({ port, url }) => {
    const ada = await signIn(url, 'Ada');
    const bo = await signIn(url, 'Bo');
    const adaSocket = connectSocket(port, ada.token);
    const boSocket = connectSocket(port, bo.token);
    await adaSocket.ready;
    await boSocket.ready;
    await adaSocket.waitFor((message) => message.t === 'welcome');
    await boSocket.waitFor((message) => message.t === 'welcome');

    adaSocket.send({ t: 'react', emoji: '<b>spam</b>' });
    adaSocket.send({ t: 'react', emoji: '👋' });
    const reaction = await boSocket.waitFor((message) => message.t === 'react', { label: 'reaction' });
    assert.equal(reaction.id, ada.user.id);
    assert.equal(reaction.emoji, '👋');
    assert.equal(boSocket.messages.filter((message) => message.t === 'react').length, 1);

    adaSocket.close();
    boSocket.close();
  });
});

test('a chat flood is slowed down', async () => {
  await withServer(async ({ port, url }) => {
    const ada = await signIn(url, 'Ada');
    const socket = connectSocket(port, ada.token);
    await socket.ready;
    await socket.waitFor((message) => message.t === 'welcome');
    for (let i = 0; i < 15; i += 1) socket.send({ t: 'chat', channel: { kind: 'office' }, body: `message ${i}` });
    const refused = await socket.waitFor((message) => message.t === 'error' && /too fast/.test(message.message), {
      label: 'rate limit',
    });
    assert.ok(refused);
    const delivered = socket.messages.filter((message) => message.t === 'chat').length;
    assert.ok(delivered < 15 && delivered >= 8);
    socket.close();
  });
});

test('screen sharing shows in the roster', async () => {
  await withServer(async ({ port, url }) => {
    const ada = await signIn(url, 'Ada');
    const socket = connectSocket(port, ada.token);
    await socket.ready;
    await socket.waitFor((message) => message.t === 'welcome');
    socket.send({ t: 'call:join', mode: 'video' });
    await socket.waitFor((message) => message.t === 'call:joined');
    socket.send({ t: 'call:tracks', audio: true, video: true, screen: true });
    const sharing = await socket.waitFor((message) => message.t === 'call:state' && message.peers[0]?.screen === true, {
      label: 'screen in roster',
    });
    assert.equal(sharing.peers[0].video, true);
    socket.close();
  });
});

test('someone who reconnects comes back where they were standing', async () => {
  await withServer(async ({ port, url, app }) => {
    const ada = await signIn(url, 'Ada');
    const socket = connectSocket(port, ada.token);
    await socket.ready;
    const welcome = await socket.waitFor((message) => message.t === 'welcome');
    socket.send({ t: 'move', x: welcome.you.x + 60, y: welcome.you.y + 30 });
    socket.send({ t: 'status', status: 'busy' });
    await socket.waitFor((message) => message.t === 'avatars' && message.avatars[0]?.status === 'busy');
    const moved = app.realtime.state.users.get(ada.user.id);
    const spot = { x: moved.x, y: moved.y };
    socket.close();
    await socket.closed;
    for (let i = 0; i < 50 && app.realtime.state.users.has(ada.user.id); i += 1) await sleep(10);

    const again = connectSocket(port, ada.token);
    await again.ready;
    const back = await again.waitFor((message) => message.t === 'welcome');
    assert.equal(back.you.x, spot.x);
    assert.equal(back.you.y, spot.y);
    assert.equal(back.you.status, 'busy');
    again.close();
  });
});

test('responses carry security headers', async () => {
  await withServer(async ({ url }) => {
    const response = await fetch(`${url}/api/office`);
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.match(response.headers.get('content-security-policy') ?? '', /default-src 'self'/);
    assert.equal(response.headers.get('x-frame-options'), 'DENY');
  });
});

// Walk through the studio's east door into the den, one legal step at a time.
const TO_DEN = [
  { x: 240, y: 180 },
  { x: 320, y: 180 },
  { x: 390, y: 180 },
  { x: 460, y: 180 },
  { x: 540, y: 180 },
];

async function walkPath(socket, points) {
  for (const point of points) {
    socket.send({ t: 'move', ...point });
    await sleep(15);
  }
}

test('a locked room keeps people out until someone inside lets them in', async () => {
  await withServer(async ({ port, url, app }) => {
    const ada = await signIn(url, 'Ada');
    const bo = await signIn(url, 'Bo');
    const adaSocket = connectSocket(port, ada.token);
    const boSocket = connectSocket(port, bo.token);
    await adaSocket.ready;
    await boSocket.ready;
    await adaSocket.waitFor((message) => message.t === 'welcome');
    const boWelcome = await boSocket.waitFor((message) => message.t === 'welcome');
    assert.deepEqual(boWelcome.locks, []);

    await walkPath(adaSocket, TO_DEN);
    assert.equal(app.realtime.state.users.get(ada.user.id).roomId, 'den');
    adaSocket.send({ t: 'room:lock' });
    const locks = await boSocket.waitFor((message) => message.t === 'locks' && message.locks.length === 1, { label: 'lock' });
    assert.equal(locks.locks[0].roomId, 'den');

    await walkPath(boSocket, TO_DEN);
    assert.notEqual(app.realtime.state.users.get(bo.user.id).roomId, 'den', 'Bo is stopped at the door');

    boSocket.send({ t: 'room:knock', roomId: 'den' });
    const knock = await adaSocket.waitFor((message) => message.t === 'room:knock', { label: 'knock' });
    assert.equal(knock.fromId, bo.user.id);

    adaSocket.send({ t: 'room:admit', roomId: 'den', userId: bo.user.id });
    await boSocket.waitFor((message) => message.t === 'room:admitted', { label: 'admitted' });
    await walkPath(boSocket, TO_DEN.slice(-2));
    assert.equal(app.realtime.state.users.get(bo.user.id).roomId, 'den');

    adaSocket.close();
    boSocket.close();
  });
});

test('typing shows to the people who would get the message', async () => {
  await withServer(async ({ port, url }) => {
    const ada = await signIn(url, 'Ada');
    const bo = await signIn(url, 'Bo');
    const adaSocket = connectSocket(port, ada.token);
    const boSocket = connectSocket(port, bo.token);
    await adaSocket.ready;
    await boSocket.ready;
    await adaSocket.waitFor((message) => message.t === 'welcome');
    await boSocket.waitFor((message) => message.t === 'welcome');
    adaSocket.send({ t: 'typing', channel: { kind: 'office' } });
    const typing = await boSocket.waitFor((message) => message.t === 'typing', { label: 'typing' });
    assert.equal(typing.id, ada.user.id);
    assert.equal(typing.channelId, 'office');
    await sleep(60);
    assert.equal(adaSocket.messages.filter((message) => message.t === 'typing').length, 0, 'not echoed to the typist');
    adaSocket.close();
    boSocket.close();
  });
});

test('people delete their own messages, and only the owner deletes others', async () => {
  await withServer(async ({ port, url, app }) => {
    const ada = await signIn(url, 'Ada');
    const bo = await signIn(url, 'Bo');
    const adaSocket = connectSocket(port, ada.token);
    const boSocket = connectSocket(port, bo.token);
    await adaSocket.ready;
    await boSocket.ready;
    await adaSocket.waitFor((message) => message.t === 'welcome');
    await boSocket.waitFor((message) => message.t === 'welcome');

    boSocket.send({ t: 'chat', channel: { kind: 'office' }, body: 'from Bo' });
    const bosMessage = (await adaSocket.waitFor((message) => message.t === 'chat' && message.message.body === 'from Bo')).message;
    adaSocket.send({ t: 'chat', channel: { kind: 'office' }, body: 'from Ada' });
    const adasMessage = (await boSocket.waitFor((message) => message.t === 'chat' && message.message.body === 'from Ada')).message;

    boSocket.send({ t: 'chat:delete', channelId: 'office', messageId: adasMessage.id });
    await boSocket.waitFor((message) => message.t === 'error' && /own messages/.test(message.message), { label: 'refused' });

    adaSocket.send({ t: 'chat:delete', channelId: 'office', messageId: bosMessage.id });
    const deleted = await boSocket.waitFor((message) => message.t === 'chat:deleted', { label: 'owner delete' });
    assert.equal(deleted.messageId, bosMessage.id);
    const left = app.realtime.history.byChannel.get('office').map((message) => message.body);
    assert.deepEqual(left, ['from Ada']);
    adaSocket.close();
    boSocket.close();
  });
});

test('the owner can remove someone, which ends their sign-in', async () => {
  await withServer(async ({ port, url }) => {
    const ada = await signIn(url, 'Ada');
    const bo = await signIn(url, 'Bo');
    const adaSocket = connectSocket(port, ada.token);
    const boSocket = connectSocket(port, bo.token);
    await adaSocket.ready;
    await boSocket.ready;
    await adaSocket.waitFor((message) => message.t === 'welcome');
    await boSocket.waitFor((message) => message.t === 'welcome');

    boSocket.send({ t: 'admin:kick', userId: ada.user.id });
    await boSocket.waitFor((message) => message.t === 'error' && /owner/.test(message.message), { label: 'guest refused' });

    adaSocket.send({ t: 'admin:kick', userId: bo.user.id });
    const closed = await boSocket.closed;
    assert.equal(closed.code, 4403);
    const session = await fetch(`${url}/api/session`, { headers: { authorization: `Bearer ${bo.token}` } });
    assert.equal(session.status, 401);
    adaSocket.close();
  });
});

test('profile changes, desk claims and announcements reach everyone', async () => {
  const layout = { ...TEST_LAYOUT, desks: [{ id: 'd1', label: 'Window', x: 120, y: 170, w: 90, h: 50 }] };
  const server = await startTestServer({ layout });
  try {
    const ada = await signIn(server.url, 'Ada');
    const bo = await signIn(server.url, 'Bo');
    const adaSocket = connectSocket(server.port, ada.token);
    const boSocket = connectSocket(server.port, bo.token);
    await adaSocket.ready;
    await boSocket.ready;
    await adaSocket.waitFor((message) => message.t === 'welcome');
    const boWelcome = await boSocket.waitFor((message) => message.t === 'welcome');
    assert.deepEqual(boWelcome.desks, {});

    adaSocket.send({ t: 'profile', color: '#a3e635', statusText: 'Heads down' });
    const avatars = await boSocket.waitFor(
      (message) => message.t === 'avatars' && message.avatars.some((avatar) => avatar.statusText === 'Heads down'),
      { label: 'profile broadcast' },
    );
    assert.equal(avatars.avatars.find((avatar) => avatar.id === ada.user.id).color, '#a3e635');

    adaSocket.send({ t: 'desk:claim', deskId: 'd1' });
    const desks = await boSocket.waitFor((message) => message.t === 'desks' && message.desks.d1, { label: 'desk claim' });
    assert.equal(desks.desks.d1.userId, ada.user.id);

    adaSocket.send({ t: 'announce', body: 'All hands at 4' });
    const banner = await boSocket.waitFor((message) => message.t === 'announce', { label: 'announcement' });
    assert.equal(banner.body, 'All hands at 4');
    boSocket.send({ t: 'announce', body: 'not the owner' });
    await boSocket.waitFor((message) => message.t === 'error' && /owner/.test(message.message), { label: 'refused' });

    const late = await signIn(server.url, 'Cy');
    const lateSocket = connectSocket(server.port, late.token);
    await lateSocket.ready;
    const lateWelcome = await lateSocket.waitFor((message) => message.t === 'welcome');
    assert.equal(lateWelcome.announcement.body, 'All hands at 4', 'a newcomer still sees it');
    assert.equal(lateWelcome.desks.d1.name, 'Ada');

    adaSocket.close();
    boSocket.close();
    lateSocket.close();
  } finally {
    await server.app.close();
  }
});

test('an invite-only office asks new accounts for the code', async () => {
  const server = await startTestServer({ inviteCode: 'team-2027' });
  try {
    await signIn(server.url, 'Ada');
    const office = await fetch(`${server.url}/api/office`).then((response) => response.json());
    assert.equal(office.inviteRequired, true);
    const refused = await fetch(`${server.url}/api/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Bo' }),
    });
    assert.equal(refused.status, 403);
    const welcomed = await fetch(`${server.url}/api/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Bo', invite: 'team-2027' }),
    });
    assert.equal(welcomed.status, 200);
  } finally {
    await server.app.close();
  }
});

test('metrics are off by default and need the token when on', async () => {
  await withServer(async ({ url }) => {
    assert.equal((await fetch(`${url}/metrics`)).status, 404);
  });
  const server = await startTestServer({ metricsToken: 'scrape-me' });
  try {
    assert.equal((await fetch(`${server.url}/metrics`)).status, 404);
    const response = await fetch(`${server.url}/metrics`, { headers: { authorization: 'Bearer scrape-me' } });
    assert.equal(response.status, 200);
    const body = await response.text();
    assert.match(body, /^# HELP vo_online_people/m);
    assert.match(body, /^vo_rooms 2$/m);
  } finally {
    await server.app.close();
  }
});
