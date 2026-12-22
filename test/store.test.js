// Accounts and ownership, straight against the JSON-file store.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createStore, hashPassword, verifyPassword } from '../server/store.js';
import os from 'node:os';

// Kept free of test/helpers.js, which starts a WebSocket server.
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

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'virtual-office-store-'));
}

function makeStore(ownerName = '', dataDir = makeTempDir()) {
  const defaultLayoutPath = path.join(dataDir, 'default-office.json');
  if (!fs.existsSync(defaultLayoutPath)) fs.writeFileSync(defaultLayoutPath, JSON.stringify(TEST_LAYOUT));
  return { store: createStore({ dataDir, defaultLayoutPath, ownerName }), dataDir };
}

test('passwords are hashed with scrypt and checked without blocking', async () => {
  const stored = await hashPassword('correct horse');
  assert.match(stored, /^scrypt\$/);
  assert.equal(await verifyPassword('correct horse', stored), true);
  assert.equal(await verifyPassword('wrong', stored), false);
  assert.equal(await verifyPassword('anything', 'not-a-hash'), false);
  assert.equal(await verifyPassword('anything', 'scrypt$$'), false);
});

test('without OWNER_NAME the first account owns the office', async () => {
  const { store } = makeStore();
  const ada = await store.signIn('Ada', '');
  const bo = await store.signIn('Bo', '');
  assert.equal(ada.isOwner, true);
  assert.equal(bo.isOwner, false);
});

test('with OWNER_NAME only that account owns the office, even if it signs in later', async () => {
  const { store } = makeStore('bo');
  const ada = await store.signIn('Ada', '');
  assert.equal(ada.isOwner, false, 'the first person is not the owner when OWNER_NAME names someone else');
  const bo = await store.signIn('Bo', '');
  assert.equal(bo.isOwner, true);
  assert.equal(store.isOwner(ada.id), false);
});

test('OWNER_NAME applies to an account that existed before it was set', async () => {
  const { store, dataDir } = makeStore();
  await store.signIn('Ada', '');
  const before = await store.signIn('Bo', '');
  assert.equal(before.isOwner, false);

  const { store: restarted } = makeStore('Bo', dataDir);
  const after = await restarted.signIn('Bo', '');
  assert.equal(after.isOwner, true);
  assert.equal((await restarted.signIn('Ada', '')).isOwner, false);
});

test('two people racing for one new name end up in one account', async () => {
  const { store } = makeStore();
  const [first, second] = await Promise.all([store.signIn('Cy', 'pw-one'), store.signIn('Cy', 'pw-one')]);
  assert.equal(first.id, second.id);
  assert.equal(store.userCount(), 1);
});

test('a wrong password is refused and a right one signs in', async () => {
  const { store } = makeStore();
  const created = await store.signIn('Dee', 'secret');
  await assert.rejects(store.signIn('Dee', 'nope'), (error) => error.status === 401);
  const again = await store.signIn('Dee', 'secret');
  assert.equal(again.id, created.id);
});

test('a malformed users file does not stop the server from starting', async () => {
  const dataDir = makeTempDir();
  fs.writeFileSync(path.join(dataDir, 'users.json'), JSON.stringify({ users: 'oops' }));
  const { store } = makeStore('', dataDir);
  const ada = await store.signIn('Ada', '');
  assert.equal(ada.isOwner, true);
});

test('repeated wrong passwords lock that name for a while, not the office', async () => {
  let clock = 0;
  const dataDir = makeTempDir();
  const defaultLayoutPath = path.join(dataDir, 'default-office.json');
  fs.writeFileSync(defaultLayoutPath, JSON.stringify(TEST_LAYOUT));
  const store = createStore({ dataDir, defaultLayoutPath, now: () => clock });
  await store.signIn('Eve', 'right');
  for (let i = 0; i < 5; i += 1) {
    await assert.rejects(store.signIn('Eve', 'wrong'), (error) => error.status === 401);
  }
  await assert.rejects(store.signIn('Eve', 'right'), (error) => error.status === 429, 'even the right password waits');
  const other = await store.signIn('Finn', '');
  assert.ok(other.id, 'other people can still sign in');
  clock += 15000;
  const back = await store.signIn('Eve', 'right');
  assert.equal(back.name, 'Eve');
});

test('sessions and chat history are saved and read back', async () => {
  const { store, dataDir } = makeStore();
  const ada = await store.signIn('Ada', '');
  store.saveSessions([{ hash: 'abc', userId: ada.id, createdAt: 1 }, { hash: 'gone', userId: 'nobody', createdAt: 1 }]);
  store.saveChat({ office: [{ id: '1', fromId: ada.id, fromName: 'Ada', body: 'hi', ts: 'now' }, { nonsense: true }] });

  const { store: reopened } = makeStore('', dataDir);
  assert.deepEqual(reopened.loadSessions(), [{ hash: 'abc', userId: ada.id, createdAt: 1 }]);
  const chat = reopened.loadChat();
  assert.equal(chat.office.length, 1);
  assert.equal(chat.office[0].body, 'hi');
  assert.ok(!fs.readFileSync(path.join(dataDir, 'sessions.json'), 'utf8').includes('token'));
});
