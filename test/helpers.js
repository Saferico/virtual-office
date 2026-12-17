import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';
import { createApp } from '../server/index.js';

export const TEST_LAYOUT = {
  width: 800,
  height: 600,
  spawn: { x: 150, y: 150 },
  rooms: [
    { id: 'studio', name: 'Studio', type: 'open', x: 40, y: 40, w: 320, h: 240, doors: [{ side: 'e', offset: 90, width: 100 }] },
    { id: 'den', name: 'Den', type: 'office', x: 420, y: 40, w: 320, h: 240, doors: [{ side: 'w', offset: 90, width: 100 }] },
  ],
  desks: [],
  props: [],
};

export function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'virtual-office-test-'));
}

export function makeConfig(overrides = {}) {
  const dataDir = overrides.dataDir ?? makeTempDir();
  const layoutPath = path.join(dataDir, 'office.json');
  if (!fs.existsSync(layoutPath)) {
    fs.writeFileSync(layoutPath, JSON.stringify(overrides.layout ?? TEST_LAYOUT, null, 2));
  }
  return {
    port: 0,
    host: '127.0.0.1',
    officeName: 'Test Office',
    ownerName: '',
    dataDir,
    publicDir: path.join(dataDir, 'public'),
    defaultLayoutPath: layoutPath,
    proximityRadius: 130,
    tickMs: 25,
    maxStepPerMessage: 90,
    historyLimit: 50,
    iceServers: [],
    ...overrides,
  };
}

export async function startTestServer(overrides = {}) {
  const config = makeConfig(overrides);
  const app = createApp({ config, logger: { error() {}, warn() {} } });
  const address = await app.listen(0, '127.0.0.1');
  return { app, config, port: address.port, url: `http://127.0.0.1:${address.port}` };
}

export async function signIn(baseUrl, name, password = '') {
  const response = await fetch(`${baseUrl}/api/session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name, password }),
  });
  const body = await response.json();
  if (!response.ok) throw new Error(body.error ?? 'sign in failed');
  return body;
}

export function connectSocket(port, token) {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${encodeURIComponent(token)}`);
  const messages = [];

  socket.on('message', (raw) => {
    messages.push(JSON.parse(raw.toString()));
  });

  const ready = new Promise((resolve, reject) => {
    socket.once('open', resolve);
    socket.once('error', reject);
  });

  const closed = new Promise((resolve) => {
    socket.once('close', (code, reason) => resolve({ code, reason: reason?.toString() ?? '' }));
  });

  function waitFor(predicate, { timeout = 4000, label = 'message' } = {}) {
    return new Promise((resolve, reject) => {
      const started = Date.now();
      const tick = () => {
        const found = messages.find((message) => predicate(message));
        if (found) {
          resolve(found);
          return;
        }
        if (Date.now() - started > timeout) {
          reject(new Error(`Timed out waiting for ${label}. Saw: ${JSON.stringify(messages.slice(-6))}`));
          return;
        }
        setTimeout(tick, 10);
      };
      tick();
    });
  }

  return {
    socket,
    messages,
    ready,
    closed,
    waitFor,
    send: (payload) => socket.send(JSON.stringify(payload)),
    close: () => socket.close(),
  };
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
