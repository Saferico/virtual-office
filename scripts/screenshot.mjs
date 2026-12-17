// End-to-end proof, and the source of the README screenshot.
//
// Starts a real server, drives two real Chrome profiles with fake camera and
// microphone devices, walks both avatars into the same room, checks that
// proximity chat opens, that a call connects with live video, that muting and
// leaving really stop the streams, and that someone with no camera or mic can
// still use the office. Writes docs/screenshot.png.
//
//   npm run build && npm run screenshot

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.E2E_PORT ?? 8099);
const BASE = `http://127.0.0.1:${PORT}`;
const CHROME = process.env.CHROME_PATH ?? '/usr/bin/google-chrome';
const SHOT = path.join(root, 'docs', 'screenshot.png');
const SHOT_OFFICE = path.join(root, 'docs', 'screenshot-office.png');

const steps = [];
function pass(message) {
  steps.push(message);
  console.log(`  ok  ${message}`);
}

function check(condition, message) {
  if (!condition) throw new Error(`FAILED: ${message}`);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Chrome's fake microphone is silent by default, which makes "is audio still
// flowing?" impossible to measure. Feed it a tone instead.
function writeToneFile() {
  const sampleRate = 48000;
  const seconds = 10;
  const samples = sampleRate * seconds;
  const data = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i += 1) {
    const value = Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 8000);
    data.writeInt16LE(value, i * 2);
  }
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(data.length, 40);
  const file = path.join(os.tmpdir(), 'virtual-office-tone.wav');
  fs.writeFileSync(file, Buffer.concat([header, data]));
  return file;
}

async function waitFor(fn, { timeout = 8000, interval = 100, label = 'condition' } = {}) {
  const started = Date.now();
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() - started > timeout) throw new Error(`Timed out waiting for ${label}`);
    await sleep(interval);
  }
}

async function startServer() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'virtual-office-e2e-'));
  const child = spawn(process.execPath, ['server/index.js'], {
    cwd: root,
    env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', DATA_DIR: dataDir, OFFICE_NAME: 'Acme Studio' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const logs = [];
  child.stdout.on('data', (chunk) => logs.push(chunk.toString()));
  child.stderr.on('data', (chunk) => logs.push(chunk.toString()));

  await waitFor(
    async () => {
      try {
        const response = await fetch(`${BASE}/healthz`);
        return response.ok;
      } catch {
        return false;
      }
    },
    { label: 'server to start' },
  );
  return { child, logs, dataDir };
}

async function signIn(page, name) {
  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('#login-name');
  await page.type('#login-name', name);
  await page.click('#login-submit');
  await page.waitForSelector('#app:not([hidden])');
  await page.waitForFunction(() => Boolean(window.__virtualOffice?.state?.office), { timeout: 8000 });
}

const debug = (page) => page.evaluate(() => window.__virtualOffice.debug());

async function walkTo(page, x, y) {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const point = await page.evaluate((wx, wy) => window.__virtualOffice.worldToScreen(wx, wy), x, y);
    await page.mouse.click(point.x, point.y);
    try {
      await waitFor(
        async () => {
          const state = await debug(page);
          return Math.hypot(state.me.x - x, state.me.y - y) < 26;
        },
        { timeout: 2500, label: `avatar to reach ${x},${y}` },
      );
      return;
    } catch {
      // A wall stopped the walk; click again from the new position.
    }
  }
  const state = await debug(page);
  throw new Error(`Could not walk to ${x},${y}; avatar is at ${Math.round(state.me.x)},${Math.round(state.me.y)}`);
}

async function main() {
  if (!fs.existsSync(path.join(root, 'public', 'app.js'))) {
    throw new Error('Run "npm run build" first: public/app.js is missing.');
  }
  fs.mkdirSync(path.join(root, 'docs'), { recursive: true });

  const server = await startServer();
  console.log(`Server listening on ${BASE}`);

  const toneFile = writeToneFile();
  const browser = await puppeteer.launch({
    executablePath: CHROME,
    headless: true,
    args: [
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--use-fake-ui-for-media-stream',
      '--use-fake-device-for-media-stream',
      `--use-file-for-fake-audio-capture=${toneFile}`,
      '--autoplay-policy=no-user-gesture-required',
      '--window-size=1440,900',
    ],
  });

  try {
    const contextA = await browser.createBrowserContext();
    const contextB = await browser.createBrowserContext();
    const pageA = await contextA.newPage();
    const pageB = await contextB.newPage();
    for (const page of [pageA, pageB]) {
      await page.setViewport({ width: 1440, height: 900 });
    }

    await signIn(pageA, 'Ava Chen');
    await signIn(pageB, 'Noah Park');
    pass('two people signed in and loaded the office');

    await waitFor(async () => (await debug(pageA)).avatars.length === 2, { label: 'both avatars present' });
    pass('each browser sees the other avatar');

    // Walk both avatars through the lobby doorway into Engineering.
    await walkTo(pageA, 415, 180);
    await walkTo(pageB, 415, 180);
    await walkTo(pageA, 470, 180);
    await walkTo(pageB, 470, 180);
    await walkTo(pageA, 530, 180);
    await walkTo(pageB, 660, 180);
    pass('both avatars walked into Engineering');

    const nearA = await waitFor(async () => {
      const state = await debug(pageA);
      return state.near.length > 0 && state;
    }, { label: 'proximity' });
    const nearB = await debug(pageB);
    check(nearA.roomId === 'engineering', `Ava should be in engineering, is in ${nearA.roomId}`);
    check(nearB.near.length > 0, 'Noah should be near Ava');
    pass('proximity detected in the room');

    // Proximity chat: open the Nearby tab on both sides and exchange a message.
    await pageA.click('#tab-dm');
    await pageB.click('#tab-dm');
    await pageA.type('#chat-input', 'Morning! Grab a coffee after standup?');
    await pageA.click('#chat-form button[type="submit"]');
    await waitFor(
      async () => pageB.evaluate(() => [...document.querySelectorAll('#messages .body')].some((node) => node.textContent.includes('Grab a coffee'))),
      { label: 'proximity message on the other screen' },
    );
    pass('proximity chat delivered between the two avatars');

    // Join the room call from both sides.
    await pageA.waitForSelector('#join-bar:not([hidden])');
    await pageB.waitForSelector('#join-bar:not([hidden])');
    await pageA.click('#join-camera');
    await pageB.click('#join-camera');

    const connected = await waitFor(
      async () => {
        const [stateA, stateB] = [await debug(pageA), await debug(pageB)];
        const peerA = stateA.media.peers[0];
        const peerB = stateB.media.peers[0];
        return Boolean(peerA && peerB && peerA.connectionState === 'connected' && peerB.connectionState === 'connected');
      },
      { timeout: 20000, label: 'peer connection' },
    );
    check(connected, 'the two peers should connect');
    pass('WebRTC peer connection established in the room');

    let lastTiles = null;
    const videoFlowing = await waitFor(
      async () => {
        const tilesA = await pageA.evaluate(() => window.__virtualOffice.tiles());
        const tilesB = await pageB.evaluate(() => window.__virtualOffice.tiles());
        lastTiles = { tilesA, tilesB };
        return (
          tilesA.length === 2 &&
          tilesB.length === 2 &&
          tilesA.every((tile) => tile.width > 0 && tile.readyState >= 2) &&
          tilesB.every((tile) => tile.width > 0 && tile.readyState >= 2)
        );
      },
      { timeout: 20000, label: 'video frames' },
    ).catch(async (error) => {
      const [dbgA, dbgB] = [await debug(pageA), await debug(pageB)];
      throw new Error(`${error.message} tiles=${JSON.stringify(lastTiles)} mediaA=${JSON.stringify(dbgA.media)} mediaB=${JSON.stringify(dbgB.media)}`);
    });
    check(videoFlowing, 'both sides should render two video tiles with real frames');
    const visible = await pageA.evaluate(() =>
      [...document.querySelectorAll('#call-tiles video')].map((video) => ({
        display: getComputedStyle(video).display,
        tileClass: video.parentElement.className,
        width: video.offsetWidth,
      })),
    );
    console.log('    tiles:', JSON.stringify(visible));

    const stateA = await debug(pageA);
    check(stateA.media.mode === 'video', `call mode should be video, got ${stateA.media.mode}`);
    const remoteVideo = stateA.media.peers[0].remoteTracks.find((track) => track.kind === 'video');
    check(remoteVideo && remoteVideo.muted === false, 'the remote video track should be live and unmuted');
    pass('live video flowing both ways, two tiles each, mode=video');

    // Screenshot with video tiles and the proximity chat visible.
    await pageB.evaluate(() => {
      const input = document.getElementById('chat-input');
      input.value = 'Yes please, after standup.';
      document.getElementById('chat-form').requestSubmit();
    });
    await sleep(500);
    await pageA.screenshot({ path: SHOT });
    pass(`screenshot written to ${path.relative(root, SHOT)}`);

    // A third person who denies camera and microphone must still be able to work.
    const contextC = await browser.createBrowserContext();
    const pageC = await contextC.newPage();
    await pageC.setViewport({ width: 1000, height: 800 });
    await pageC.evaluateOnNewDocument(() => {
      navigator.mediaDevices.getUserMedia = () =>
        Promise.reject(Object.assign(new Error('Permission denied'), { name: 'NotAllowedError' }));
    });
    await signIn(pageC, 'Mira Haddad');
    await waitFor(async () => (await debug(pageC)).avatars.length === 3, { label: 'third avatar' });
    await walkTo(pageC, 415, 180);
    await walkTo(pageC, 470, 180);
    await walkTo(pageC, 520, 260);
    await pageC.waitForSelector('#join-bar:not([hidden])');
    await pageC.click('#join-camera');
    await pageC.waitForSelector('#toast:not([hidden])');
    const toast = await pageC.$eval('#toast', (node) => node.textContent);
    check(/camera or microphone/i.test(toast), `expected a permission message, got "${toast}"`);
    const stateC = await debug(pageC);
    check(stateC.media.roomId === null, 'a denied user should not be in the call');
    check(stateC.avatars.length === 3, 'a denied user is still visible as an avatar');
    check(stateC.roomId === 'engineering', 'a denied user is still standing in the room');

    await pageC.click('#tab-office');
    await pageC.type('#chat-input', 'No camera here, but I can read you.');
    await pageC.click('#chat-form button[type="submit"]');
    await pageA.click('#tab-office');
    await waitFor(
      async () => pageA.evaluate(() => [...document.querySelectorAll('#messages .body')].some((node) => node.textContent.includes('No camera here'))),
      { label: 'text from the user without a camera' },
    );
    await pageC.screenshot({ path: path.join(root, 'docs', 'screenshot-no-camera.png') });
    pass('a person who denies camera and mic stays in the office and can still chat');
    await pageA.click('#tab-dm');

    // Media must actually flow before we test that muting stops it.
    const counter = async (page) => (await page.evaluate(() => window.__virtualOffice.media.stats()))[0];
    const beforeMute = await counter(pageB);
    await sleep(700);
    const flowing = await counter(pageB);
    check(
      flowing.inboundAudioBytes > beforeMute.inboundAudioBytes,
      'audio should be arriving at the peer before the mute test',
    );
    const audioRate = (flowing.inboundAudioBytes - beforeMute.inboundAudioBytes) / 0.7;
    const videoRate = (flowing.inboundVideoBytes - beforeMute.inboundVideoBytes) / 0.7;
    pass(
      `audio and video are flowing to the other participant (${Math.round(audioRate)} audio and ${Math.round(videoRate)} video bytes per second)`,
    );
    // After a stream is stopped, a little padding and RTCP can still arrive, so
    // compare against the rate that was flowing rather than against zero.
    const settled = async (page) => {
      await sleep(400);
      const start = await counter(page);
      await sleep(1000);
      const end = await counter(page);
      return {
        audio: end.inboundAudioBytes - start.inboundAudioBytes,
        video: end.inboundVideoBytes - start.inboundVideoBytes,
      };
    };

    // Muting must stop the track, not hide the tile.
    await pageA.click('#call-mute');
    const muted = await waitFor(
      async () => {
        const stateA = await debug(pageA);
        const localAudio = stateA.media.localTracks.find((track) => track.kind === 'audio');
        return !localAudio || localAudio.readyState === 'ended';
      },
      { timeout: 10000, label: 'microphone track to end' },
    );
    check(muted, 'muting should end the local microphone track');

    const quiet = await settled(pageB);
    check(quiet.audio < Math.max(200, audioRate * 0.15), `audio should stop arriving at the peer, got ${quiet.audio} bytes in a second`);
    check(quiet.video > videoRate * 0.3, 'video should keep flowing while only the microphone is muted');
    pass('mute ended the microphone track and stopped audio reaching the other side');

    await pageA.click('#call-mute');
    await waitFor(
      async () => {
        const stateA = await debug(pageA);
        return stateA.media.localTracks.some((track) => track.kind === 'audio' && track.readyState === 'live');
      },
      { timeout: 10000, label: 'microphone back after unmute' },
    );
    const back = await settled(pageB);
    check(back.audio > audioRate * 0.3, `audio should flow again after unmute, got ${back.audio} bytes in a second`);
    pass('unmute re-acquired the microphone and audio flows again');

    // Camera off must stop the video track for the peer too.
    await pageA.click('#call-camera');
    await waitFor(
      async () => {
        const stateA = await debug(pageA);
        const localVideo = stateA.media.localTracks.find((track) => track.kind === 'video');
        return !localVideo || localVideo.readyState === 'ended';
      },
      { timeout: 10000, label: 'camera track to end' },
    );
    const noVideo = await settled(pageB);
    check(noVideo.video < Math.max(2000, videoRate * 0.2), `video should stop arriving at the peer, got ${noVideo.video} bytes in a second`);
    pass('camera off ended the video track and stopped video reaching the other side');

    // Leaving must close the connections and release the devices.
    await pageA.click('#call-leave');
    const left = await waitFor(
      async () => {
        const [a, b] = [await debug(pageA), await debug(pageB)];
        const tracksStopped = a.media.localTracks.every((track) => track.readyState === 'ended');
        return a.media.peers.length === 0 && tracksStopped && b.media.peers.length === 0;
      },
      { timeout: 10000, label: 'call teardown' },
    );
    check(left, 'leaving should close every peer connection and stop local tracks');
    pass('leaving the call closed every connection and released camera and mic');

    // Noah is still on the call by himself; walking out of the room ends it.
    await waitFor(async () => (await debug(pageB)).media.roomId === 'engineering', { label: 'Noah still on the call' });
    await walkTo(pageB, 415, 180);
    await waitFor(async () => (await debug(pageB)).media.roomId === null, { timeout: 8000, label: 'call ended by leaving the room' });
    pass('walking out of the room ended the call');

    // Floor plan: the owner can rename a room, a guest cannot.
    await pageA.click('#edit-toggle');
    await pageA.waitForSelector('#editor:not([hidden])');
    await pageA.waitForSelector('#editor-rooms input');
    await pageA.evaluate(() => {
      const input = [...document.querySelectorAll('#editor-rooms input')].find((node) => node.value === 'Engineering');
      input.value = 'Engineering Bay';
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
    try {
      await waitFor(
        async () => pageB.evaluate(() => [...document.querySelectorAll('.people-list .room-group')].some((node) => node.textContent.includes('Engineering Bay'))),
        { timeout: 6000, label: 'renamed room on the other screen' },
      );
    } catch (error) {
      const detail = await pageA.evaluate(() => ({
        editorError: document.getElementById('editor-error').textContent,
        groups: [...document.querySelectorAll('.people-list .room-group')].map((node) => node.textContent),
        rooms: window.__virtualOffice.state.office.rooms.map((room) => room.name),
      }));
      const server = await fetch(`${BASE}/api/office`).then((response) => response.json());
      throw new Error(`${error.message} pageA=${JSON.stringify(detail)} server=${JSON.stringify(server.office.rooms.map((room) => room.name))}`);
    }
    pass('the owner renamed a room and everyone saw it');
    await pageA.screenshot({ path: SHOT_OFFICE });
    await pageA.click('#editor-done');

    const guestCanEdit = await pageB.evaluate(() => document.getElementById('edit-toggle').hidden);
    check(guestCanEdit, 'a non-owner should not see the floor plan editor');
    pass('a guest does not get the floor plan editor');

    console.log(`\nAll checks passed (${steps.length}).`);
  } finally {
    await browser.close();
    server.child.kill('SIGTERM');
    if (process.env.E2E_VERBOSE) console.log(server.logs.join(''));
  }
}

main().catch((error) => {
  console.error(`\n${error.message}`);
  process.exitCode = 1;
});
