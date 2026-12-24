// The client controller: session, movement, rendering, chat and calls.

import { createRenderer } from './render.js';
import { createMediaManager } from './media.js';
import { createSocket } from './net.js';
import { createEditor } from './editor.js';
import { normalizeLayout, roomAt, roomById } from '../shared/layout.js';
import { buildWalls, resolveMove, AVATAR_RADIUS } from '../shared/collision.js';
import { OFFICE_CHANNEL, dmChannelId, roomChannelId } from '../shared/channels.js';
import { findPath } from '../shared/pathfind.js';
import { spatialGain } from '../shared/spatial.js';
import { REACTIONS, REACTION_MS } from '../shared/reactions.js';
import { DOOR_REACH, distanceToRoom, isLockable, wallsFor } from '../shared/locks.js';
import { autoStatus } from '../shared/idle.js';
import { linkParts } from '../shared/links.js';
import { AVATAR_COLORS, DESK_REACH } from '../shared/profile.js';

const WALK_SPEED = 230; // world pixels per second
const MOVE_SEND_MS = 90;
const SPATIAL_UPDATE_MS = 200;
const TYPING_SEND_MS = 2500;
const TYPING_SHOW_MS = 4000;

const els = {
  login: document.getElementById('login'),
  loginForm: document.getElementById('login-form'),
  loginName: document.getElementById('login-name'),
  loginPassword: document.getElementById('login-password'),
  loginSubmit: document.getElementById('login-submit'),
  loginError: document.getElementById('login-error'),
  app: document.getElementById('app'),
  officeName: document.getElementById('office-name'),
  meDot: document.getElementById('me-dot'),
  meName: document.getElementById('me-name'),
  loginInviteRow: document.getElementById('login-invite-row'),
  loginInvite: document.getElementById('login-invite'),
  announceBar: document.getElementById('announce-bar'),
  announceText: document.getElementById('announce-text'),
  announceClose: document.getElementById('announce-close'),
  deskBar: document.getElementById('desk-bar'),
  deskBarText: document.getElementById('desk-bar-text'),
  deskBarAction: document.getElementById('desk-bar-action'),
  profile: document.getElementById('profile'),
  profileColors: document.getElementById('profile-colors'),
  profileStatus: document.getElementById('profile-status'),
  profileDesk: document.getElementById('profile-desk'),
  profileGoDesk: document.getElementById('profile-go-desk'),
  profileReleaseDesk: document.getElementById('profile-release-desk'),
  profileOwner: document.getElementById('profile-owner'),
  profileAnnounce: document.getElementById('profile-announce'),
  profileAnnouncePost: document.getElementById('profile-announce-post'),
  profileAnnounceClear: document.getElementById('profile-announce-clear'),
  profileSave: document.getElementById('profile-save'),
  profileClose: document.getElementById('profile-close'),
  statusSelect: document.getElementById('status-select'),
  editToggle: document.getElementById('edit-toggle'),
  signOut: document.getElementById('sign-out'),
  canvas: document.getElementById('office'),
  onlineCount: document.getElementById('online-count'),
  peopleList: document.getElementById('people-list'),
  callPanel: document.getElementById('call-panel'),
  callTitle: document.getElementById('call-title'),
  callMode: document.getElementById('call-mode'),
  callTiles: document.getElementById('call-tiles'),
  callMute: document.getElementById('call-mute'),
  callCamera: document.getElementById('call-camera'),
  callScreen: document.getElementById('call-screen'),
  spatialToggle: document.getElementById('spatial-toggle'),
  reactions: document.getElementById('reactions'),
  notifyToggle: document.getElementById('notify-toggle'),
  zoomIn: document.getElementById('zoom-in'),
  zoomOut: document.getElementById('zoom-out'),
  zoomFit: document.getElementById('zoom-fit'),
  roomBar: document.getElementById('room-bar'),
  roomBarText: document.getElementById('room-bar-text'),
  roomBarAction: document.getElementById('room-bar-action'),
  typing: document.getElementById('typing'),
  knockBar: document.getElementById('knock-bar'),
  knockText: document.getElementById('knock-text'),
  knockAdmit: document.getElementById('knock-admit'),
  knockIgnore: document.getElementById('knock-ignore'),
  callLeave: document.getElementById('call-leave'),
  callNote: document.getElementById('call-note'),
  tabs: [...document.querySelectorAll('.tab')],
  chatContext: document.getElementById('chat-context'),
  messages: document.getElementById('messages'),
  chatForm: document.getElementById('chat-form'),
  chatInput: document.getElementById('chat-input'),
  editor: document.getElementById('editor'),
  editorDraw: document.getElementById('editor-draw'),
  editorDone: document.getElementById('editor-done'),
  editorRooms: document.getElementById('editor-rooms'),
  editorError: document.getElementById('editor-error'),
  toast: document.getElementById('toast'),
  joinBar: document.getElementById('join-bar'),
  joinText: document.getElementById('join-text'),
  joinCamera: document.getElementById('join-camera'),
  joinAudio: document.getElementById('join-audio'),
  joinDismiss: document.getElementById('join-dismiss'),
};

const state = {
  token: null,
  self: null,
  officeName: 'Office',
  office: null,
  walls: [],
  avatars: new Map(),
  me: { x: 0, y: 0 },
  target: null,
  // Waypoints from the route finder; the avatar walks them in order.
  path: [],
  stopWithin: 0,
  keys: new Set(),
  reactions: new Map(),
  // Locked rooms from the server, and the walls this browser walks into:
  // the floor plan's walls plus the doors of rooms it was not let into.
  locks: [],
  baseWalls: [],
  typing: new Map(),
  lastTypingSent: 0,
  knock: null,
  notify: localStorage.getItem('vo.notify') === 'on',
  desks: {},
  profileColor: null,
  lastActivity: performance.now(),
  autoAway: false,
  announcementHidden: null,
  spatial: localStorage.getItem('vo.spatial') !== 'off',
  lastSpatial: 0,
  near: [],
  channels: new Map(),
  tab: 'office',
  dmPeer: null,
  proximityRadius: 130,
  // Every call in the office, by room. The server broadcasts each room's
  // roster to everyone, so keeping only the latest one would show another
  // room's people as tiles in your own call.
  calls: new Map(),
  call: { roomId: null, mode: null, peers: [] },
  unread: new Map(),
  remoteStreams: new Map(),
  tiles: new Map(),
  joinDismissedFor: null,
  lastFrame: 0,
  lastMoveSent: 0,
  dirty: false,
  roomId: null,
};

const socket = createSocket({
  onMessage: handleMessage,
  onClose: (event) => {
    if (event.code === 4401 || event.code === 4403) {
      localStorage.removeItem('vo.token');
      media.leave({ notify: false });
      showToast(event.code === 4403 ? 'The office owner removed you from the office.' : 'Your session ended. Sign in again.');
      setTimeout(() => location.reload(), event.code === 4403 ? 2500 : 1200);
    }
  },
});

const media = createMediaManager({ send: (payload) => socket.send(payload), onEvent: handleMediaEvent });
const renderer = createRenderer(els.canvas);
const editor = createEditor({
  getOffice: () => state.office,
  save: saveOffice,
  onChange: () => draw(),
});

function showToast(message) {
  els.toast.textContent = message;
  els.toast.hidden = false;
  clearTimeout(showToast.timer);
  showToast.timer = setTimeout(() => {
    els.toast.hidden = true;
  }, 5000);
}

async function api(path, { method = 'GET', body, token } = {}) {
  const headers = {};
  if (body) headers['content-type'] = 'application/json';
  if (token) headers.authorization = `Bearer ${token}`;
  const response = await fetch(path, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data.error ?? `Request failed (${response.status})`);
    error.errors = data.errors;
    throw error;
  }
  return data;
}

/* Session ---------------------------------------------------------------- */

async function boot() {
  const token = localStorage.getItem('vo.token');
  if (token) {
    try {
      const { user, officeName } = await api('/api/session', { token });
      startSession(token, user, officeName);
      return;
    } catch {
      localStorage.removeItem('vo.token');
    }
  }
  els.login.hidden = false;
  els.loginName.focus();
  // Invite-only offices ask for the code on the sign-in form.
  try {
    const { inviteRequired } = await api('/api/office');
    els.loginInviteRow.hidden = !inviteRequired;
  } catch {
    // The form still works; the server says so if a code is needed.
  }
}

els.loginForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  els.loginError.textContent = '';
  els.loginSubmit.disabled = true;
  try {
    const { token, user, officeName } = await api('/api/session', {
      method: 'POST',
      body: { name: els.loginName.value, password: els.loginPassword.value, invite: els.loginInvite.value },
    });
    localStorage.setItem('vo.token', token);
    startSession(token, user, officeName);
  } catch (error) {
    els.loginError.textContent = error.message;
  } finally {
    els.loginSubmit.disabled = false;
  }
});

function startSession(token, user, officeName) {
  state.token = token;
  state.self = user;
  state.officeName = officeName;
  els.login.hidden = true;
  els.app.hidden = false;
  els.officeName.textContent = officeName;
  els.meName.textContent = user.name;
  els.meDot.dataset.status = 'available';
  els.editToggle.hidden = !user.isOwner;
  socket.open(token);
  requestAnimationFrame(frame);
}

els.signOut.addEventListener('click', async () => {
  try {
    await api('/api/session', { method: 'DELETE', token: state.token });
  } catch {
    // Signing out locally is enough even if the request fails.
  }
  localStorage.removeItem('vo.token');
  socket.close();
  location.reload();
});

els.statusSelect.addEventListener('change', () => {
  els.meDot.dataset.status = els.statusSelect.value;
  state.autoAway = false;
  socket.send({ t: 'status', status: els.statusSelect.value });
});

/* Away when idle ---------------------------------------------------------- */

function markActive() {
  state.lastActivity = performance.now();
  if (state.autoAway) checkIdle();
}

for (const type of ['keydown', 'pointerdown', 'wheel']) window.addEventListener(type, markActive, { passive: true });
let lastPointerActivity = 0;
window.addEventListener(
  'pointermove',
  () => {
    const now = performance.now();
    if (now - lastPointerActivity > 2000) {
      lastPointerActivity = now;
      markActive();
    }
  },
  { passive: true },
);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) markActive();
});

function checkIdle() {
  if (!state.self || !socket.connected) return;
  // Someone on a call is busy talking, not away.
  const idleMs = media.state.roomId ? 0 : performance.now() - state.lastActivity;
  const next = autoStatus({ status: els.statusSelect.value, auto: state.autoAway, idleMs });
  if (!next) return;
  state.autoAway = next.auto;
  els.statusSelect.value = next.status;
  els.meDot.dataset.status = next.status;
  socket.send({ t: 'status', status: next.status });
}

setInterval(checkIdle, 15000);

/* Profile, desks, announcements ----------------------------------------- */

function openProfile() {
  if (!state.self) return;
  state.profileColor = state.self.color;
  els.profileColors.innerHTML = '';
  for (const color of AVATAR_COLORS) {
    const swatch = document.createElement('button');
    swatch.type = 'button';
    swatch.className = 'swatch-button';
    swatch.style.background = color;
    swatch.setAttribute('aria-label', `Colour ${color}`);
    swatch.classList.toggle('selected', color === state.profileColor);
    swatch.addEventListener('click', () => {
      state.profileColor = color;
      for (const other of els.profileColors.children) other.classList.toggle('selected', other === swatch);
    });
    els.profileColors.append(swatch);
  }
  els.profileStatus.value = state.self.statusText ?? '';
  els.profileOwner.hidden = !state.self.isOwner;
  renderProfileDesk();
  els.profile.hidden = false;
  els.profileStatus.focus();
}

function myDesk() {
  return state.self?.deskId ? state.office?.desks.find((desk) => desk.id === state.self.deskId) ?? null : null;
}

function renderProfileDesk() {
  const desk = myDesk();
  els.profileDesk.textContent = desk
    ? `Your desk: ${desk.label || desk.id}`
    : 'No desk yet. Walk up to a free desk to claim it.';
  els.profileGoDesk.hidden = !desk;
  els.profileReleaseDesk.hidden = !desk;
}

els.meName.addEventListener('click', () => {
  if (els.profile.hidden) openProfile();
  else els.profile.hidden = true;
});
els.profileClose.addEventListener('click', () => {
  els.profile.hidden = true;
});
els.profileSave.addEventListener('click', () => {
  const update = {};
  if (state.profileColor && state.profileColor !== state.self.color) update.color = state.profileColor;
  if (els.profileStatus.value.trim() !== (state.self.statusText ?? '')) update.statusText = els.profileStatus.value;
  if (Object.keys(update).length > 0) socket.send({ t: 'profile', ...update });
  els.profile.hidden = true;
});
els.profileGoDesk.addEventListener('click', () => {
  const desk = myDesk();
  if (!desk) return;
  els.profile.hidden = true;
  walkTo({ x: desk.x + desk.w / 2, y: desk.y + desk.h + 22 });
});
els.profileReleaseDesk.addEventListener('click', () => {
  socket.send({ t: 'desk:claim', deskId: null });
});
els.profileAnnouncePost.addEventListener('click', () => {
  const body = els.profileAnnounce.value.trim();
  if (!body) return;
  socket.send({ t: 'announce', body });
  els.profileAnnounce.value = '';
});
els.profileAnnounceClear.addEventListener('click', () => socket.send({ t: 'announce', body: '' }));

function deskNearMe() {
  if (!state.office) return null;
  let best = null;
  for (const desk of state.office.desks) {
    const d = Math.hypot(state.me.x - (desk.x + desk.w / 2), state.me.y - (desk.y + desk.h / 2));
    if (d <= DESK_REACH + Math.max(desk.w, desk.h) / 2 && (!best || d < best.d)) best = { desk, d };
  }
  return best?.desk ?? null;
}

function renderDeskBar() {
  const desk = deskNearMe();
  if (!desk || !state.self) {
    els.deskBar.hidden = true;
    return;
  }
  const claim = state.desks[desk.id];
  const name = desk.label || 'This desk';
  if (claim?.userId === state.self.id) {
    els.deskBarText.textContent = `${name} is your desk`;
    els.deskBarAction.hidden = true;
  } else if (claim) {
    els.deskBarText.textContent = `${claim.name}'s desk`;
    els.deskBarAction.hidden = true;
  } else {
    els.deskBarText.textContent = `${name} is free`;
    els.deskBarAction.textContent = state.self.deskId ? 'Move here' : 'Claim desk';
    els.deskBarAction.dataset.desk = desk.id;
    els.deskBarAction.hidden = false;
  }
  els.deskBar.hidden = false;
}

els.deskBarAction.addEventListener('click', () => {
  if (els.deskBarAction.dataset.desk) socket.send({ t: 'desk:claim', deskId: els.deskBarAction.dataset.desk });
});

function showAnnouncement(announcement) {
  if (!announcement?.body) {
    els.announceBar.hidden = true;
    return;
  }
  els.announceText.textContent = `${announcement.body} · ${announcement.fromName}`;
  els.announceBar.hidden = state.announcementHidden === announcement.ts;
  els.announceBar.dataset.ts = announcement.ts ?? '';
}

els.announceClose.addEventListener('click', () => {
  state.announcementHidden = els.announceBar.dataset.ts || null;
  els.announceBar.hidden = true;
});

/* Realtime messages ------------------------------------------------------ */

function handleMessage(message) {
  switch (message.t) {
    case 'welcome':
      onWelcome(message);
      break;
    case 'avatars':
      onAvatars(message.avatars ?? []);
      break;
    case 'move':
      for (const [id, x, y] of message.items ?? []) {
        const avatar = state.avatars.get(id);
        if (avatar) {
          avatar.x = x;
          avatar.y = y;
        }
      }
      break;
    case 'near':
      state.near = message.peers ?? [];
      if (!state.dmPeer || !state.near.includes(state.dmPeer)) {
        state.dmPeer = state.near[0] ?? null;
      }
      renderChat();
      renderPeople();
      break;
    case 'chat':
      onChatMessage(message.channelId, message.message);
      break;
    case 'chat:history':
      state.channels.set(message.channelId, message.messages ?? []);
      renderChat();
      break;
    case 'office':
      onOffice(message.office);
      break;
    case 'correct':
      state.me = { x: message.x, y: message.y };
      break;
    case 'call:state':
      setCallState(message);
      media.handleCallState(message);
      renderCall();
      renderPeople();
      maybeShowJoinBar();
      break;
    case 'call:joined':
      renderCall();
      break;
    case 'call:left':
      if (message.reason) showToast(message.reason);
      media.leave({ notify: false });
      state.remoteStreams.clear();
      renderCall();
      maybeShowJoinBar();
      break;
    case 'rtc:signal':
      media.handleSignal({ from: message.from, signal: message.signal });
      break;
    case 'locks':
      applyLocks(message.locks ?? []);
      break;
    case 'room:knock':
      onKnock(message);
      break;
    case 'room:knocked':
      showToast('You knocked. Someone inside can let you in.');
      break;
    case 'room:admitted':
      showToast(`${message.byName} let you into ${message.roomName}.`);
      break;
    case 'typing':
      if (message.id !== state.self?.id) {
        state.typing.set(`${message.channelId}|${message.id}`, {
          channelId: message.channelId,
          name: message.name,
          until: performance.now() + TYPING_SHOW_MS,
        });
        renderTyping();
      }
      break;
    case 'chat:deleted': {
      const list = state.channels.get(message.channelId);
      if (list) {
        state.channels.set(message.channelId, list.filter((entry) => entry.id !== message.messageId));
        renderChat();
      }
      break;
    }
    case 'profile':
      state.self = { ...state.self, ...message.self };
      els.meName.textContent = state.self.name;
      if (!els.profile.hidden) renderProfileDesk();
      break;
    case 'desks':
      state.desks = message.desks ?? {};
      renderDeskBar();
      break;
    case 'announce':
      showAnnouncement(message.body ? { body: message.body, fromName: message.fromName, ts: message.ts } : null);
      if (message.body) notify(`Announcement from ${message.fromName}`, message.body);
      break;
    case 'notice':
      showToast(message.message);
      break;
    case 'react':
      if (message.id && REACTIONS.includes(message.emoji)) {
        state.reactions.set(message.id, { emoji: message.emoji, at: performance.now() });
      }
      break;
    case 'error':
      showToast(message.message);
      break;
    default:
      break;
  }
}

function setCallState(message) {
  if (!message?.roomId) return;
  const peers = message.peers ?? [];
  if (message.mode && peers.length > 0) {
    state.calls.set(message.roomId, { roomId: message.roomId, mode: message.mode, peers });
  } else {
    state.calls.delete(message.roomId);
  }
  syncCurrentCall();
}

// `state.call` is the call that matters to this browser: the one it is on, or
// else the one in the room its avatar is standing in.
function syncCurrentCall() {
  const roomId = media.state.roomId ?? currentRoomId();
  state.call = (roomId && state.calls.get(roomId)) ?? { roomId: null, mode: null, peers: [] };
}

function allCallPeerIds() {
  const ids = new Set();
  for (const call of state.calls.values()) {
    for (const peer of call.peers) ids.add(peer.id);
  }
  return ids;
}

function onWelcome(message) {
  // A welcome after a reconnect means the server dropped this browser from any
  // call when the old socket closed, so the local peer connections are stale.
  if (media.state.roomId) {
    media.leave({ notify: false });
    showToast('The connection dropped, so you left the call. Join again when you are ready.');
  }
  state.self = { ...state.self, ...message.self };
  state.officeName = message.officeName ?? state.officeName;
  els.officeName.textContent = state.officeName;
  els.editToggle.hidden = !state.self.isOwner;
  state.office = normalizeLayout(message.office);
  state.baseWalls = buildWalls(state.office);
  applyLocks(message.locks ?? []);
  state.avatars = new Map((message.avatars ?? []).map((avatar) => [avatar.id, avatar]));
  state.me = { x: message.you.x, y: message.you.y };
  state.roomId = message.you.roomId;
  state.proximityRadius = message.proximityRadius ?? state.proximityRadius;
  state.near = message.near ?? [];
  state.dmPeer = state.near[0] ?? null;
  state.channels = new Map(Object.entries(message.channels ?? {}));
  state.calls = new Map();
  for (const call of message.calls ?? []) setCallState(call);
  syncCurrentCall();
  els.statusSelect.value = message.you.status ?? 'available';
  els.meDot.dataset.status = message.you.status ?? 'available';
  media.configure({
    iceServers: message.iceServers ?? [],
    mediaLimit: message.mediaLimit,
    id: state.self.id,
  });
  renderPeople();
  renderChat();
  maybeShowJoinBar();
  renderRoomBar();
  renderNotifyToggle();
  state.desks = message.desks ?? {};
  renderDeskBar();
  showAnnouncement(message.announcement);
}

function onAvatars(avatars) {
  // The room shown in the UI follows this browser's own avatar, which the
  // frame loop below keeps in step with the server's corrections.
  state.avatars = new Map(avatars.map((avatar) => [avatar.id, avatar]));
  renderPeople();
  maybeShowJoinBar();
  updateChatContext();
}

function onOffice(raw) {
  state.office = normalizeLayout(raw);
  state.baseWalls = buildWalls(state.office);
  refreshWalls();
  if (editor.isOpen()) editor.renderList(els.editorRooms, { onError: showEditorError });
  // Room names appear in the people list and the chat context, so both follow
  // a floor plan change.
  renderPeople();
  updateChatContext();
}

/* Private rooms ----------------------------------------------------------- */

function refreshWalls() {
  state.walls = wallsFor(state.office, state.baseWalls, state.locks, state.self?.id);
}

function applyLocks(locks) {
  state.locks = Array.isArray(locks) ? locks : [];
  refreshWalls();
  // A route planned through a door that just locked would walk into it.
  if (state.path.length > 0 && state.target) walkTo(state.target, { stopWithin: state.stopWithin, quiet: true });
  renderRoomBar();
}

function lockFor(roomId) {
  return state.locks.find((lock) => lock.roomId === roomId) ?? null;
}

function lockedOut(lock) {
  return Boolean(lock) && !lock.allowed.includes(state.self?.id);
}

// The bar at the bottom of the floor: lock the room you are in, or knock on
// the locked room you are standing next to.
function renderRoomBar() {
  if (!state.office || !state.self) {
    els.roomBar.hidden = true;
    return;
  }
  const roomId = currentRoomId();
  const room = roomId ? roomById(state.office, roomId) : null;
  if (room && isLockable(room)) {
    const lock = lockFor(room.id);
    els.roomBarText.textContent = lock ? `🔒 ${room.name} is private` : `${room.name} is open`;
    els.roomBarAction.textContent = lock ? 'Unlock' : 'Lock room';
    els.roomBarAction.dataset.action = lock ? 'unlock' : 'lock';
    els.roomBarAction.dataset.room = room.id;
    els.roomBar.hidden = false;
    return;
  }
  const nearLocked = state.office.rooms.find((candidate) => {
    const lock = lockFor(candidate.id);
    return lockedOut(lock) && distanceToRoom(candidate, state.me.x, state.me.y) <= DOOR_REACH;
  });
  if (nearLocked) {
    els.roomBarText.textContent = `🔒 ${nearLocked.name} is private`;
    els.roomBarAction.textContent = 'Knock';
    els.roomBarAction.dataset.action = 'knock';
    els.roomBarAction.dataset.room = nearLocked.id;
    els.roomBar.hidden = false;
    return;
  }
  els.roomBar.hidden = true;
}

els.roomBarAction.addEventListener('click', () => {
  const { action, room } = els.roomBarAction.dataset;
  if (action === 'lock') socket.send({ t: 'room:lock' });
  else if (action === 'unlock') socket.send({ t: 'room:unlock', roomId: room });
  else if (action === 'knock') socket.send({ t: 'room:knock', roomId: room });
});

function onKnock(message) {
  state.knock = { roomId: message.roomId, userId: message.fromId };
  const room = roomById(state.office, message.roomId);
  els.knockText.textContent = `${message.fromName} is knocking on ${room?.name ?? 'the door'}`;
  els.knockBar.hidden = false;
  notify(`${message.fromName} is knocking`, `On ${room?.name ?? 'your room'}`);
  clearTimeout(onKnock.timer);
  onKnock.timer = setTimeout(() => {
    els.knockBar.hidden = true;
    state.knock = null;
  }, 20000);
}

els.knockAdmit.addEventListener('click', () => {
  if (state.knock) socket.send({ t: 'room:admit', roomId: state.knock.roomId, userId: state.knock.userId });
  els.knockBar.hidden = true;
  state.knock = null;
});

els.knockIgnore.addEventListener('click', () => {
  els.knockBar.hidden = true;
  state.knock = null;
});

/* Notifications ---------------------------------------------------------- */

function notificationsSupported() {
  return typeof Notification !== 'undefined';
}

function renderNotifyToggle() {
  if (!notificationsSupported()) {
    els.notifyToggle.hidden = true;
    return;
  }
  const on = state.notify && Notification.permission === 'granted';
  els.notifyToggle.textContent = on ? 'Notifications on' : 'Notifications off';
  els.notifyToggle.classList.toggle('active', on);
}

els.notifyToggle.addEventListener('click', async () => {
  if (!notificationsSupported()) return;
  if (state.notify && Notification.permission === 'granted') {
    state.notify = false;
  } else {
    const permission = Notification.permission === 'default' ? await Notification.requestPermission() : Notification.permission;
    state.notify = permission === 'granted';
    if (permission === 'denied') showToast('Notifications are blocked for this site in your browser settings.');
  }
  localStorage.setItem('vo.notify', state.notify ? 'on' : 'off');
  renderNotifyToggle();
});

// Only while this tab is in the background; in front, the chat shows it.
function notify(title, body) {
  if (!document.hidden || !state.notify || !notificationsSupported() || Notification.permission !== 'granted') return;
  try {
    const note = new Notification(title, { body, tag: 'virtual-office', silent: false });
    note.onclick = () => {
      window.focus();
      note.close();
    };
  } catch {
    // Some browsers only allow notifications from a service worker.
  }
}

function mentionsMe(body) {
  const name = state.self?.name;
  if (!name || typeof body !== 'string') return false;
  return body.toLowerCase().includes(`@${name.toLowerCase()}`);
}

/* Typing ----------------------------------------------------------------- */

function renderTyping() {
  const now = performance.now();
  const channelId = activeChannelId();
  const names = [];
  for (const [key, entry] of state.typing) {
    if (entry.until < now) state.typing.delete(key);
    else if (entry.channelId === channelId) names.push(entry.name);
  }
  els.typing.textContent =
    names.length === 0
      ? ''
      : names.length === 1
        ? `${names[0]} is typing…`
        : names.length === 2
          ? `${names[0]} and ${names[1]} are typing…`
          : 'Several people are typing…';
}

setInterval(renderTyping, 1000);

function currentChannelRequest() {
  if (state.tab === 'office') return { kind: 'office' };
  if (state.tab === 'room') {
    const roomId = currentRoomId();
    return roomId ? { kind: 'room', roomId } : null;
  }
  if (state.tab === 'dm') return state.dmPeer ? { kind: 'dm', peerId: state.dmPeer } : null;
  return null;
}

els.chatInput.addEventListener('input', () => {
  const now = performance.now();
  if (!els.chatInput.value.trim() || now - state.lastTypingSent < TYPING_SEND_MS) return;
  const channel = currentChannelRequest();
  if (!channel) return;
  state.lastTypingSent = now;
  socket.send({ t: 'typing', channel });
});

function onChatMessage(channelId, message) {
  const list = state.channels.get(channelId) ?? [];
  list.push(message);
  if (list.length > 200) list.splice(0, list.length - 200);
  state.channels.set(channelId, list);
  if (message.fromId !== state.self?.id && (channelId !== activeChannelId() || document.hidden)) {
    state.unread.set(channelId, (state.unread.get(channelId) ?? 0) + 1);
  }
  if (message.fromId !== state.self?.id) {
    state.typing.delete(`${channelId}|${message.fromId}`);
    if (channelId.startsWith('dm:')) notify(`${message.fromName} (nearby)`, message.body);
    else if (mentionsMe(message.body)) notify(`${message.fromName} mentioned you`, message.body);
  }
  renderChat();
}

// Which tab a channel lives under, for the unread dots.
function tabForChannel(channelId) {
  if (channelId === OFFICE_CHANNEL) return 'office';
  if (channelId.startsWith('room:')) return 'room';
  if (channelId.startsWith('dm:')) return 'dm';
  return null;
}

function renderUnread() {
  const active = activeChannelId();
  if (active && !document.hidden) state.unread.delete(active);
  const counts = { office: 0, room: 0, dm: 0 };
  for (const [channelId, count] of state.unread) {
    const tab = tabForChannel(channelId);
    if (tab) counts[tab] += count;
  }
  for (const tab of els.tabs) {
    const count = counts[tab.dataset.tab] ?? 0;
    tab.classList.toggle('unread', count > 0);
    if (count > 0) tab.dataset.unread = count > 99 ? '99+' : String(count);
    else delete tab.dataset.unread;
  }
  // The tab title carries the total, so a message is noticed from another tab.
  const total = counts.office + counts.room + counts.dm;
  const base = state.officeName || 'Virtual Office';
  document.title = total > 0 ? `(${total > 99 ? '99+' : total}) ${base}` : base;
}

document.addEventListener('visibilitychange', () => {
  if (!document.hidden) renderUnread();
});

/* Movement --------------------------------------------------------------- */

const KEY_MAP = {
  arrowup: 'up',
  w: 'up',
  arrowdown: 'down',
  s: 'down',
  arrowleft: 'left',
  a: 'left',
  arrowright: 'right',
  d: 'right',
};

window.addEventListener('keydown', (event) => {
  const tag = event.target?.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
  if (event.ctrlKey || event.metaKey || event.altKey) return;
  if (/^[1-8]$/.test(event.key ?? '') && !event.repeat && state.self) {
    sendReaction(REACTIONS[Number(event.key) - 1]);
    return;
  }
  if (event.key === 'Escape') {
    stopWalking();
    els.profile.hidden = true;
    return;
  }
  if (event.key === '+' || event.key === '=') {
    renderer.zoomBy(1.25);
    return;
  }
  if (event.key === '-' || event.key === '_') {
    renderer.zoomBy(1 / 1.25);
    return;
  }
  if (event.key === '0') {
    renderer.setZoom(1);
    return;
  }
  const direction = KEY_MAP[event.key?.toLowerCase()];
  if (!direction) return;
  event.preventDefault();
  state.keys.add(direction);
});

window.addEventListener('keyup', (event) => {
  const direction = KEY_MAP[event.key?.toLowerCase()];
  if (direction) state.keys.delete(direction);
});

// A key released while another window has focus never sends keyup, which left
// the avatar walking on its own after an alt-tab.
window.addEventListener('blur', () => state.keys.clear());

els.canvas.addEventListener('pointerdown', (event) => {
  const world = renderer.screenToWorld(event.clientX, event.clientY);
  if (editor.isOpen()) {
    els.canvas.setPointerCapture(event.pointerId);
    editor.handleDown(world);
    return;
  }
  walkTo(world);
});

function stopWalking() {
  state.target = null;
  state.path = [];
  state.stopWithin = 0;
}

// Walk to a point by a route around the walls. `stopWithin` stops short of
// the goal, which is how walking up to a person ends next to them.
function walkTo(point, { stopWithin = 0, quiet = false } = {}) {
  if (!state.office) return;
  const route = findPath(state.office, state.walls, state.me, point);
  if (!route || route.length === 0) {
    stopWalking();
    if (!quiet) showToast('There is no way to walk there.');
    return;
  }
  const goalRoom = roomAt(state.office, point.x, point.y);
  const last = route[route.length - 1];
  if (!quiet && goalRoom && lockedOut(lockFor(goalRoom.id)) && roomAt(state.office, last.x, last.y)?.id !== goalRoom.id) {
    showToast(`${goalRoom.name} is private. Walk to the door and knock.`);
  }
  state.path = route;
  state.target = route[route.length - 1];
  state.stopWithin = stopWithin;
}

function sendReaction(emoji) {
  if (!emoji) return;
  socket.send({ t: 'react', emoji });
}

for (const [index, emoji] of REACTIONS.entries()) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'reaction';
  button.textContent = emoji;
  button.title = `React with ${emoji} (key ${index + 1})`;
  button.setAttribute('aria-label', `React with ${emoji}`);
  button.addEventListener('click', () => sendReaction(emoji));
  els.reactions.append(button);
}

// Zoom with the wheel or a trackpad pinch; the camera follows your avatar.
els.canvas.addEventListener(
  'wheel',
  (event) => {
    event.preventDefault();
    renderer.zoomBy(Math.exp(-event.deltaY * 0.0015));
  },
  { passive: false },
);

els.zoomIn.addEventListener('click', () => renderer.zoomBy(1.25));
els.zoomOut.addEventListener('click', () => renderer.zoomBy(1 / 1.25));
els.zoomFit.addEventListener('click', () => renderer.setZoom(1));

els.canvas.addEventListener('pointermove', (event) => {
  if (!editor.isOpen()) return;
  editor.handleMove(renderer.screenToWorld(event.clientX, event.clientY));
});

els.canvas.addEventListener('pointerup', (event) => {
  if (!editor.isOpen()) return;
  editor.handleUp(renderer.screenToWorld(event.clientX, event.clientY));
});

function moveTo(x, y) {
  const resolved = resolveMove(state.office, state.walls, state.me, { x, y }, AVATAR_RADIUS);
  if (Math.abs(resolved.x - state.me.x) < 0.01 && Math.abs(resolved.y - state.me.y) < 0.01) {
    stopWalking();
    return;
  }
  state.me = resolved;
  state.dirty = true;
}

function step(delta) {
  if (editor.isOpen()) return;
  let dx = 0;
  let dy = 0;
  if (state.keys.has('left')) dx -= 1;
  if (state.keys.has('right')) dx += 1;
  if (state.keys.has('up')) dy -= 1;
  if (state.keys.has('down')) dy += 1;

  if (dx !== 0 || dy !== 0) {
    stopWalking();
    const length = Math.hypot(dx, dy) || 1;
    moveTo(state.me.x + (dx / length) * WALK_SPEED * delta, state.me.y + (dy / length) * WALK_SPEED * delta);
    return;
  }

  if (state.target && state.stopWithin > 0) {
    if (Math.hypot(state.target.x - state.me.x, state.target.y - state.me.y) <= state.stopWithin) {
      stopWalking();
      return;
    }
  }

  // Walk the route one waypoint at a time, spending the whole frame's
  // distance even when it passes a waypoint, so corners do not slow you down.
  let budget = WALK_SPEED * delta;
  while (budget > 0 && state.path.length > 0) {
    const waypoint = state.path[0];
    const dx2 = waypoint.x - state.me.x;
    const dy2 = waypoint.y - state.me.y;
    const distance = Math.hypot(dx2, dy2);
    if (distance < 1) {
      state.path.shift();
      continue;
    }
    const stepLength = Math.min(budget, distance);
    const before = state.me;
    moveTo(state.me.x + (dx2 / distance) * stepLength, state.me.y + (dy2 / distance) * stepLength);
    if (state.me === before) return; // a wall stopped us and cleared the route
    budget -= stepLength;
    if (stepLength >= distance - 1e-6) state.path.shift();
  }
  if (state.path.length === 0 && state.target) state.target = null;
}

// Quieter with distance, inside your own room's call only.
function updateSpatialAudio(now) {
  if (now - state.lastSpatial < SPATIAL_UPDATE_MS) return;
  state.lastSpatial = now;
  if (!media.state.roomId) return;
  for (const [id, tile] of state.tiles) {
    if (id === 'self') continue;
    const avatar = state.avatars.get(id);
    const gain = state.spatial && avatar ? spatialGain(Math.hypot(avatar.x - state.me.x, avatar.y - state.me.y)) : 1;
    if (Math.abs(tile.video.volume - gain) > 0.01) tile.video.volume = gain;
  }
}

function frame(now) {
  const delta = state.lastFrame ? Math.min(0.06, (now - state.lastFrame) / 1000) : 0;
  state.lastFrame = now;

  if (state.office) {
    step(delta);
    flushMove(now);
    updateSpatialAudio(now);
    if (now - (frame.lastRoomBar ?? 0) > 250) {
      frame.lastRoomBar = now;
      renderRoomBar();
      renderDeskBar();
    }
    const roomId = currentRoomId();
    if (roomId !== state.roomId) {
      state.roomId = roomId;
      syncCurrentCall();
      renderRoomBar();
      updateChatContext();
      maybeShowJoinBar();
      if (media.state.roomId && media.state.roomId !== roomId) {
        media.leave();
        showToast('You left the room, so the call ended.');
        renderCall();
      }
    }
    draw();
  }

  requestAnimationFrame(frame);
}

function flushMove(now) {
  if (!state.dirty) return;
  if (now - state.lastMoveSent < MOVE_SEND_MS) return;
  state.lastMoveSent = now;
  state.dirty = false;
  socket.send({ t: 'move', x: Math.round(state.me.x * 10) / 10, y: Math.round(state.me.y * 10) / 10 });
}

function draw() {
  if (!state.office) return;
  const selfAvatar = state.avatars.get(state.self?.id);
  if (selfAvatar) {
    selfAvatar.x = state.me.x;
    selfAvatar.y = state.me.y;
  }
  renderer.draw({
    office: state.office,
    avatars: state.avatars,
    selfId: state.self?.id,
    near: state.near,
    target: state.target,
    path: state.path,
    reactions: activeReactions(),
    locks: state.locks,
    desks: state.desks,
    callPeers: allCallPeerIds(),
    proximityRadius: state.proximityRadius,
    editor: editor.isOpen() ? editor.scene() : {},
  });
}

function activeReactions() {
  const now = performance.now();
  const result = new Map();
  for (const [id, reaction] of state.reactions) {
    const age = now - reaction.at;
    if (age > REACTION_MS) state.reactions.delete(id);
    else result.set(id, { emoji: reaction.emoji, progress: age / REACTION_MS });
  }
  return result;
}

/* People ----------------------------------------------------------------- */

const STATUS_LABEL = { available: 'available', busy: 'busy', away: 'away' };

function renderPeople() {
  const office = state.office;
  if (!office) return;
  const callIds = allCallPeerIds();
  const nearIds = new Set(state.near);
  const groups = new Map();

  for (const avatar of state.avatars.values()) {
    const roomName = avatar.roomId ? roomById(office, avatar.roomId)?.name ?? 'Elsewhere' : 'Hallway';
    if (!groups.has(roomName)) groups.set(roomName, []);
    groups.get(roomName).push(avatar);
  }

  els.onlineCount.textContent = String(state.avatars.size);
  els.peopleList.innerHTML = '';

  for (const [roomName, people] of [...groups.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const heading = document.createElement('li');
    heading.className = 'room-group';
    heading.textContent = `${roomName} (${people.length})`;
    els.peopleList.append(heading);

    for (const person of people.sort((a, b) => a.name.localeCompare(b.name))) {
      const item = document.createElement('li');
      item.className = 'person';

      const swatch = document.createElement('span');
      swatch.className = 'swatch';
      swatch.style.background = person.color;

      const who = document.createElement('span');
      who.className = 'who';
      who.textContent = person.id === state.self?.id ? `${person.name} (you)` : person.name;
      if (person.statusText) {
        const line = document.createElement('span');
        line.className = 'status-text';
        line.textContent = person.statusText;
        who.append(line);
      }

      const tag = document.createElement('span');
      tag.className = 'tag';
      if (callIds.has(person.id)) {
        tag.classList.add('call');
        tag.textContent = 'on call';
      } else {
        tag.textContent = STATUS_LABEL[person.status] ?? person.status;
      }

      item.append(swatch, who, tag);
      // The owner can remove someone from the office (it ends their sign-in).
      if (state.self?.isOwner && person.id !== state.self.id) {
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.className = 'ghost danger remove';
        remove.textContent = 'Remove';
        remove.title = `Remove ${person.name} from the office`;
        remove.addEventListener('click', (event) => {
          event.stopPropagation();
          if (window.confirm(`Remove ${person.name} from the office? They will be signed out.`)) {
            socket.send({ t: 'admin:kick', userId: person.id });
          }
        });
        item.append(remove);
      }
      // Someone within earshot can be picked for the Nearby chat, which
      // matters when more than one person is standing close.
      // Anyone further away can be walked to, around the walls, so finding a
      // colleague is one click.
      if (person.id !== state.self?.id) {
        const near = nearIds.has(person.id);
        item.classList.add(near ? 'near' : 'far');
        item.tabIndex = 0;
        item.title = near ? `Chat with ${person.name}` : `Walk to ${person.name}`;
        const pick = () => {
          if (!near) {
            const target = state.avatars.get(person.id);
            if (target) walkTo({ x: target.x, y: target.y }, { stopWithin: Math.min(70, state.proximityRadius * 0.6) });
            return;
          }
          state.dmPeer = person.id;
          state.tab = 'dm';
          renderChat();
          els.chatInput.focus();
        };
        item.addEventListener('click', pick);
        item.addEventListener('keydown', (event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            pick();
          }
        });
      }
      els.peopleList.append(item);
    }
  }
}

/* Chat ------------------------------------------------------------------- */

function currentRoomId() {
  if (!state.office) return null;
  return roomAt(state.office, state.me.x, state.me.y)?.id ?? null;
}

function activeChannelId() {
  if (state.tab === 'office') return OFFICE_CHANNEL;
  if (state.tab === 'room') return roomChannelId(currentRoomId());
  if (state.tab === 'dm') return state.dmPeer && state.self ? dmChannelId(state.self.id, state.dmPeer) : null;
  return OFFICE_CHANNEL;
}

function peerName(peerId) {
  return state.avatars.get(peerId)?.name ?? 'Someone';
}

function updateChatContext() {
  const roomId = currentRoomId();
  const roomName = roomId ? roomById(state.office, roomId)?.name : null;
  let text = '';
  if (state.tab === 'office') text = 'Everyone in the office';
  else if (state.tab === 'room') text = roomName ? `Everyone in ${roomName}` : 'Walk into a room to use its channel';
  else if (state.tab === 'dm') {
    text = state.dmPeer ? `Close to ${peerName(state.dmPeer)}` : 'Walk up to someone and a chat opens';
  }
  els.chatContext.textContent = text;

  const channelId = activeChannelId();
  const disabled = !channelId;
  els.chatInput.disabled = disabled;
  els.chatInput.placeholder = disabled
    ? state.tab === 'dm'
      ? 'Nobody close enough to chat'
      : 'Walk into a room first'
    : 'Say something';

  for (const tab of els.tabs) {
    tab.classList.toggle('active', tab.dataset.tab === state.tab);
    tab.setAttribute('aria-selected', String(tab.dataset.tab === state.tab));
  }

  renderUnread();
  renderMessages(channelId);
}

function renderMessages(channelId) {
  els.messages.innerHTML = '';
  const list = channelId ? state.channels.get(channelId) ?? [] : [];
  if (list.length === 0) {
    const empty = document.createElement('li');
    empty.className = 'empty';
    empty.textContent =
      state.tab === 'dm' ? 'Say hello while you are standing next to each other.' : 'No messages yet.';
    els.messages.append(empty);
    return;
  }

  for (const message of list.slice(-60)) {
    const item = document.createElement('li');
    if (message.fromId === state.self?.id) item.classList.add('mine');
    const who = document.createElement('span');
    who.className = 'who';
    who.textContent = message.fromId === state.self?.id ? 'You' : message.fromName;
    const body = document.createElement('span');
    body.className = 'body';
    // Web addresses become links that open in a new tab; nothing in a
    // message is ever treated as HTML.
    for (const part of linkParts(message.body)) {
      if (!part.href) {
        body.append(document.createTextNode(part.text));
        continue;
      }
      const link = document.createElement('a');
      link.href = part.href;
      link.textContent = part.text;
      link.target = '_blank';
      link.rel = 'noopener noreferrer nofollow';
      body.append(link);
    }
    if (message.fromId !== state.self?.id && mentionsMe(message.body)) item.classList.add('mention');
    item.append(who, body);
    if (message.id && (message.fromId === state.self?.id || state.self?.isOwner)) {
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'delete';
      remove.textContent = '×';
      remove.title = 'Delete this message';
      remove.setAttribute('aria-label', 'Delete this message');
      remove.addEventListener('click', () => socket.send({ t: 'chat:delete', channelId, messageId: message.id }));
      who.append(remove);
    }
    els.messages.append(item);
  }
  els.messages.scrollTop = els.messages.scrollHeight;
}

function renderChat() {
  updateChatContext();
  renderTyping();
}

for (const tab of els.tabs) {
  tab.addEventListener('click', () => {
    state.tab = tab.dataset.tab;
    if (state.tab === 'dm' && !state.dmPeer && state.near.length > 0) state.dmPeer = state.near[0];
    renderChat();
  });
}

els.chatForm.addEventListener('submit', (event) => {
  event.preventDefault();
  const body = els.chatInput.value.trim();
  if (!body) return;

  let channel = null;
  if (state.tab === 'office') channel = { kind: 'office' };
  else if (state.tab === 'room') {
    const roomId = currentRoomId();
    if (!roomId) return;
    channel = { kind: 'room', roomId };
  } else if (state.tab === 'dm') {
    if (!state.dmPeer) return;
    channel = { kind: 'dm', peerId: state.dmPeer };
  }
  if (!channel) return;

  socket.send({ t: 'chat', channel, body });
  els.chatInput.value = '';
});

/* Calls ------------------------------------------------------------------ */

function handleMediaEvent(event) {
  switch (event.type) {
    case 'track':
      state.remoteStreams.set(event.peerId, event.stream);
      renderCall();
      break;
    case 'peer-removed':
      state.remoteStreams.delete(event.peerId);
      renderCall();
      break;
    case 'local':
    case 'joined':
    case 'roster':
      syncCurrentCall();
      renderCall();
      break;
    case 'note':
      els.callNote.textContent = event.message;
      break;
    case 'error':
      showToast(event.message);
      break;
    case 'left':
      state.remoteStreams.clear();
      syncCurrentCall();
      renderCall();
      maybeShowJoinBar();
      break;
    default:
      break;
  }
}

function tileFor(id, name, color) {
  let tile = state.tiles.get(id);
  if (tile) return tile;

  const el = document.createElement('div');
  el.className = 'tile';

  const video = document.createElement('video');
  video.autoplay = true;
  video.playsInline = true;
  video.muted = id === 'self';

  const fallback = document.createElement('div');
  fallback.className = 'tile-fallback';
  fallback.style.background = color;
  fallback.textContent = name.slice(0, 1).toUpperCase();

  const label = document.createElement('span');
  label.className = 'tile-name';
  label.textContent = name;

  el.append(video, fallback, label);
  els.callTiles.append(el);
  // Double-click a tile to see a shared screen or a face full screen.
  el.addEventListener('dblclick', () => {
    if (document.fullscreenElement) document.exitFullscreen?.().catch(() => {});
    else el.requestFullscreen?.().catch(() => {});
  });
  el.title = 'Double-click for full screen';

  tile = { el, video, fallback, label };
  state.tiles.set(id, tile);
  return tile;
}

function renderCall() {
  const activeRoom = media.state.roomId;
  els.callPanel.hidden = !activeRoom;
  if (!activeRoom) {
    for (const tile of state.tiles.values()) tile.el.remove();
    state.tiles.clear();
    return;
  }

  els.callTitle.textContent = roomById(state.office, activeRoom)?.name ?? 'Call';
  els.callMode.textContent = media.state.mode === 'audio' ? 'audio only' : 'video';

  const roster = state.calls.get(activeRoom)?.peers ?? [];
  const peers = roster.filter((peer) => peer.id !== state.self?.id);
  els.callTiles.classList.toggle('single', peers.length === 0);

  const wanted = new Set(['self', ...peers.map((peer) => peer.id)]);
  for (const [id, tile] of state.tiles) {
    if (!wanted.has(id)) {
      tile.el.remove();
      state.tiles.delete(id);
    }
  }

  const selfTile = tileFor('self', `${state.self?.name ?? 'You'} (you)`, state.self?.color ?? '#4f7cff');
  const localStream = media.localStream;
  if (localStream && selfTile.video.srcObject !== localStream) {
    selfTile.video.srcObject = localStream;
  }
  const sendingVideo = Boolean(media.state.cameraOn || media.state.screenOn) && Boolean(localStream?.getVideoTracks().length);
  selfTile.el.classList.toggle('audio-only', !sendingVideo);
  selfTile.el.classList.toggle('screen', Boolean(media.state.screenOn));
  selfTile.el.classList.toggle('muted', !media.state.micOn);
  selfTile.video.play?.().catch(() => {});
  els.callTiles.prepend(selfTile.el);

  for (const peer of peers) {
    const tile = tileFor(peer.id, peer.name, peer.color);
    const stream = state.remoteStreams.get(peer.id) ?? null;
    if (stream && tile.video.srcObject !== stream) {
      tile.video.srcObject = stream;
      tile.video.play?.().catch(() => {});
    }
    // Whether a tile shows video follows the roster the server sends (who has
    // their camera on in a video-mode room), not a guess from the track state.
    tile.el.classList.toggle('audio-only', peer.video === false);
    tile.el.classList.toggle('muted', peer.audio === false);
    tile.el.classList.toggle('screen', peer.screen === true);
  }
  // A shared screen goes first and full width, like a presenter's stage.
  for (const peer of peers) {
    if (peer.screen) els.callTiles.prepend(state.tiles.get(peer.id).el);
  }

  els.callMute.textContent = media.state.micOn ? 'Mute' : 'Unmute';
  els.callCamera.textContent = media.state.cameraOn ? 'Camera off' : 'Camera on';
  els.callCamera.disabled = media.state.mode === 'audio';
  els.callScreen.textContent = media.state.screenOn ? 'Stop sharing' : 'Share screen';
  els.callScreen.disabled = media.state.mode === 'audio' || !media.canShareScreen();
  els.spatialToggle.checked = state.spatial;
  els.callNote.textContent =
    media.state.mode === 'audio'
      ? 'More than eight people here, so the call is audio only.'
      : 'Video for up to eight people in a room.';
}

async function joinCall(withVideo) {
  const roomId = currentRoomId();
  if (!roomId) {
    showToast('Walk into a room before joining a call.');
    return;
  }
  els.joinBar.hidden = true;
  state.joinDismissedFor = null;

  let error = null;
  try {
    await media.join({ roomId, withVideo });
  } catch (firstError) {
    error = firstError;
    if (withVideo) {
      try {
        await media.join({ roomId, withVideo: false });
        showToast('Camera unavailable, so you joined with audio only.');
        return;
      } catch (secondError) {
        error = secondError;
      }
    }
  }

  if (error) {
    media.leave({ notify: false });
    state.joinDismissedFor = roomId;
    const denied = error.name === 'NotAllowedError' || error.name === 'SecurityError';
    showToast(
      denied
        ? 'No camera or microphone access. You are still in the room as an avatar, and text chat works.'
        : `Could not start the call: ${error.message}`,
    );
    els.callNote.textContent = 'No microphone or camera. You are still here as an avatar.';
  }
  renderCall();
}

els.joinCamera.addEventListener('click', () => joinCall(true));
els.joinAudio.addEventListener('click', () => joinCall(false));
els.joinDismiss.addEventListener('click', () => {
  state.joinDismissedFor = currentRoomId();
  els.joinBar.hidden = true;
});

els.callMute.addEventListener('click', () => media.setMic(!media.state.micOn));
els.callCamera.addEventListener('click', () => media.setCamera(!media.state.cameraOn));
els.callScreen.addEventListener('click', () => media.setScreen(!media.state.screenOn));
els.spatialToggle.addEventListener('change', () => {
  state.spatial = els.spatialToggle.checked;
  localStorage.setItem('vo.spatial', state.spatial ? 'on' : 'off');
  state.lastSpatial = 0;
});
els.callLeave.addEventListener('click', () => {
  media.leave();
  renderCall();
  maybeShowJoinBar();
});

function maybeShowJoinBar() {
  if (!state.office || !state.self) return;
  if (media.state.roomId) {
    els.joinBar.hidden = true;
    return;
  }
  const roomId = currentRoomId();
  if (!roomId || state.joinDismissedFor === roomId) {
    els.joinBar.hidden = true;
    return;
  }

  const others = [...state.avatars.values()].filter(
    (avatar) => avatar.id !== state.self.id && avatar.roomId === roomId,
  );
  const callHere = (state.calls.get(roomId)?.peers.length ?? 0) > 0;
  if (others.length === 0 && !callHere) {
    els.joinBar.hidden = true;
    return;
  }

  const roomName = roomById(state.office, roomId)?.name ?? 'this room';
  els.joinText.textContent = `${roomName} · ${others.length} ${others.length === 1 ? 'person' : 'people'} here`;
  els.joinBar.hidden = false;
}

/* Floor plan editor ------------------------------------------------------ */

function showEditorError(message) {
  els.editorError.textContent = message;
}

async function saveOffice(layout) {
  els.editorError.textContent = '';
  try {
    const { office } = await api('/api/office', { method: 'PUT', body: { office: layout }, token: state.token });
    onOffice(office);
  } catch (error) {
    showEditorError(error.message);
    throw error;
  }
}

els.editToggle.addEventListener('click', () => {
  const open = !editor.isOpen();
  editor.setOpen(open);
  els.editor.hidden = !open;
  els.editToggle.textContent = open ? 'Stop editing' : 'Edit floor plan';
  if (open) {
    // The editor shows the whole floor, so a room can be drawn anywhere.
    renderer.setZoom(1);
    editor.renderList(els.editorRooms, { onError: showEditorError });
  }
});

els.editorDraw.addEventListener('click', () => {
  editor.startDraw();
  showToast('Drag on the floor to draw a room.');
});

els.editorDone.addEventListener('click', () => {
  editor.setOpen(false);
  els.editor.hidden = true;
  els.editToggle.textContent = 'Edit floor plan';
});

/* Start ------------------------------------------------------------------ */

boot();

// Exposed for the end-to-end script, which drives a real browser.
window.__virtualOffice = {
  state,
  media,
  socket,
  worldToScreen: (x, y) => {
    const view = renderer.view;
    const rect = els.canvas.getBoundingClientRect();
    return { x: rect.left + view.offsetX + x * view.scale, y: rect.top + view.offsetY + y * view.scale };
  },
  tiles: () =>
    [...els.callTiles.querySelectorAll('video')].map((video) => ({
      width: video.videoWidth,
      height: video.videoHeight,
      readyState: video.readyState,
      paused: video.paused,
      hasStream: Boolean(video.srcObject),
    })),
  debug: () => ({
    me: state.me,
    roomId: currentRoomId(),
    near: state.near,
    avatars: [...state.avatars.values()].map((avatar) => ({ id: avatar.id, name: avatar.name, roomId: avatar.roomId })),
    call: state.call,
    media: media.debug(),
    channels: [...state.channels.keys()],
  }),
};
