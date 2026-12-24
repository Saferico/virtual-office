// The WebSocket side of the office: who is connected, where they are, who can
// hear whom, and which chat messages go to which sockets.

import { WebSocketServer } from 'ws';
import * as presence from './presence.js';
import * as media from './media.js';
import { createLimiter } from './ratelimit.js';
import { isReaction } from '../shared/reactions.js';
import { DOOR_REACH, distanceToRoom } from '../shared/locks.js';
import { roomAt, roomById } from '../shared/layout.js';
import { DESK_REACH } from '../shared/profile.js';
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
} from './chat.js';

// WebRTC offers and answers travel over this socket. A browser's SDP for audio
// plus video with every codec it supports is routinely 6-10 KB before JSON
// escaping, so an 8 KB cap made the socket close mid-handshake (ws closes with
// 1009 when a frame exceeds maxPayload). Chat bodies keep their own limit.
const MAX_MESSAGE_BYTES = 64 * 1024;
const MAX_BODY_LENGTH = 2000;
// Someone who drops and comes back within this window reappears where they
// were standing instead of at the front door.
const REJOIN_WINDOW_MS = 15 * 60 * 1000;
const CHAT_SAVE_DELAY_MS = 1000;

const TYPING_LIMIT = { capacity: 3, refillPerSecond: 0.5 };
const PROFILE_LIMIT = { capacity: 5, refillPerSecond: 0.2 };
const ANNOUNCE_LIMIT = { capacity: 2, refillPerSecond: 1 / 30 };
const ANNOUNCE_MAX = 280;
// A new arrival still sees an announcement made in the last few hours.
const ANNOUNCE_KEEP_MS = 6 * 60 * 60 * 1000;

const KNOCK_LIMIT = { capacity: 1, refillPerSecond: 0.2 };

export function createRealtime({ store, config, authenticate, revokeUser = () => {}, officeName, logger = console }) {
  const state = presence.createPresence(store.getLayout(), { proximityRadius: config.proximityRadius });
  const calls = media.createMediaState();
  const history = createHistory(config.historyLimit);
  if (config.persistChat && store.loadChat) {
    for (const [channelId, list] of Object.entries(store.loadChat())) {
      history.byChannel.set(channelId, list.slice(-history.limit));
    }
  }
  // Eight messages in a burst, then one a second: enough for a fast typist,
  // not enough to flood a room.
  const chatLimiter = createLimiter({ capacity: 8, refillPerSecond: 1 });
  const reactionLimiter = createLimiter({ capacity: 4, refillPerSecond: 1 });
  const typingLimiter = createLimiter(TYPING_LIMIT);
  const knockLimiter = createLimiter(KNOCK_LIMIT);
  const profileLimiter = createLimiter(PROFILE_LIMIT);
  const announceLimiter = createLimiter(ANNOUNCE_LIMIT);
  let announcement = null;
  const counters = { chatMessages: 0, reactions: 0, knocks: 0, callJoins: 0 };
  const lastPositions = new Map();
  let chatSaveTimer = null;
  let ticks = 0;
  const socketsByUser = new Map();
  const nearByUser = new Map();
  const moved = new Set();
  let wss = null;
  let ticker = null;
  let heartbeat = null;

  function send(ws, payload) {
    if (ws.readyState === 1) ws.send(JSON.stringify(payload));
  }

  function flushChat() {
    clearTimeout(chatSaveTimer);
    chatSaveTimer = null;
    if (!config.persistChat || !store.saveChat) return;
    try {
      store.saveChat(Object.fromEntries(history.byChannel));
    } catch (error) {
      logger.warn?.('could not save chat history', error?.message);
    }
  }

  function scheduleChatSave() {
    if (!config.persistChat || !store.saveChat || chatSaveTimer) return;
    chatSaveTimer = setTimeout(flushChat, CHAT_SAVE_DELAY_MS);
    chatSaveTimer.unref?.();
  }

  function socketsFor(userId) {
    return socketsByUser.get(userId) ?? new Set();
  }

  function sendToUsers(userIds, payload) {
    const seen = new Set();
    for (const userId of userIds) {
      if (seen.has(userId)) continue;
      seen.add(userId);
      for (const ws of socketsFor(userId)) send(ws, payload);
    }
  }

  function broadcastAll(payload) {
    for (const ws of wss?.clients ?? []) send(ws, payload);
  }

  function desksPayload() {
    return { t: 'desks', desks: store.deskClaims?.() ?? {} };
  }

  function locksPayload() {
    return { t: 'locks', locks: presence.locksSnapshot(state) };
  }

  // A room opens again once none of the people let in are inside.
  function releaseLocks() {
    const released = presence.releaseEmptyLocks(state);
    if (released.length > 0) broadcastAll(locksPayload());
    return released;
  }

  function usersInRoom(roomId) {
    return [...state.users.values()].filter((user) => user.roomId === roomId).map((user) => user.id);
  }

  function avatarsPayload() {
    return { t: 'avatars', avatars: presence.snapshot(state) };
  }

  function nearList(userId) {
    return presence.nearbyIds(state, userId);
  }

  // Roster for one room's call, with the names and colours the tiles need.
  function callState(roomId) {
    const mode = media.roomMode(calls, roomId);
    if (!mode) return { t: 'call:state', roomId, mode: null, peers: [] };
    const peers = media.callMembers(calls, roomId).map(({ userId, wantsVideo, audioOn, screen }) => {
      const user = presence.getUser(state, userId);
      return {
        id: userId,
        name: user?.name ?? 'Someone',
        color: user?.color ?? '#4f7cff',
        video: Boolean(wantsVideo) && mode === 'video',
        screen: Boolean(screen) && mode === 'video',
        // Follows the person's mute button, not their presence status.
        audio: audioOn !== false,
      };
    });
    return { t: 'call:state', roomId, mode, limit: media.VIDEO_PARTICIPANT_LIMIT, peers };
  }

  function broadcastCallState(roomId) {
    if (!roomId) return;
    broadcastAll(callState(roomId));
  }

  // Every call in progress, so a newcomer sees who is on a call and gets the
  // join prompt without waiting for the next roster change.
  function activeCalls() {
    return [...calls.calls.keys()].map((roomId) => callState(roomId));
  }

  // Walking out of a room, or a room being deleted, hangs up that call.
  function reconcileCalls() {
    const touched = new Set();
    for (const user of state.users.values()) {
      for (const [roomId, call] of [...calls.calls.entries()]) {
        if (call.has(user.id) && user.roomId !== roomId) {
          media.leaveCall(calls, roomId, user.id);
          touched.add(roomId);
          sendToUsers([user.id], { t: 'call:left', roomId, reason: 'You left the room' });
        }
      }
    }
    for (const roomId of touched) broadcastCallState(roomId);
    return touched;
  }

  // Recompute who is within earshot and tell only the people whose neighbours
  // changed. New pairs also get their direct-message history replayed.
  function refreshProximity({ announce = true } = {}) {
    const changed = [];
    for (const userId of state.users.keys()) {
      const next = nearList(userId);
      const previous = nearByUser.get(userId) ?? [];
      const same = next.length === previous.length && next.every((id, index) => id === previous[index]);
      if (!same) {
        nearByUser.set(userId, next);
        changed.push({ userId, next, previous });
      }
    }

    if (!announce) return changed;

    for (const { userId, next, previous } of changed) {
      sendToUsers([userId], { t: 'near', peers: next });
      for (const peerId of next) {
        if (previous.includes(peerId)) continue;
        const channelId = dmChannelId(userId, peerId);
        sendToUsers([userId], {
          t: 'chat:history',
          channelId,
          messages: channelMessages(history, channelId),
        });
      }
    }
    return changed;
  }

  function handleMove(user, ws, message) {
    if (!Number.isFinite(message.x) || !Number.isFinite(message.y)) return;
    const before = { x: user.x, y: user.y };
    const previousRoom = user.roomId;
    const accepted = presence.setPosition(state, user.id, message.x, message.y, {
      maxStep: config.maxStepPerMessage,
    });
    const roomChanged = presence.getUser(state, user.id)?.roomId !== previousRoom;
    if (accepted.x !== before.x || accepted.y !== before.y) {
      moved.add(user.id);
      // A wall can swallow a step; tell the client so it can re-anchor.
      if (Math.abs(accepted.x - message.x) > 1 || Math.abs(accepted.y - message.y) > 1) {
        send(ws, { t: 'correct', x: accepted.x, y: accepted.y });
      }
    }
    if (roomChanged) {
      // Everyone's people list and call badges depend on which room an avatar is in.
      broadcastAll(avatarsPayload());
      reconcileCalls();
      if (previousRoom && state.locks.has(previousRoom)) releaseLocks();
    }
  }

  function handleLock(user, ws) {
    const result = presence.lockRoom(state, user.id);
    if (result.error) {
      send(ws, { t: 'error', message: result.error });
      return;
    }
    broadcastAll(locksPayload());
  }

  function handleUnlock(user, ws, message) {
    const roomId = String(message.roomId ?? user.roomId ?? '');
    const result = presence.unlockRoom(state, user.id, roomId, { force: store.isOwner(user.id) });
    if (result.error) {
      send(ws, { t: 'error', message: result.error });
      return;
    }
    broadcastAll(locksPayload());
  }

  // Knocking only works from close to the room, and the people inside hear it.
  function handleKnock(user, ws, message) {
    const roomId = String(message.roomId ?? '');
    const room = roomById(state.layout, roomId);
    if (!room || !state.locks.has(roomId)) {
      send(ws, { t: 'error', message: 'That room is open, walk right in' });
      return;
    }
    if (distanceToRoom(room, user.x, user.y) > DOOR_REACH) {
      send(ws, { t: 'error', message: 'Walk up to the door to knock' });
      return;
    }
    if (!knockLimiter.take(user.id)) {
      send(ws, { t: 'error', message: 'You just knocked. Give them a moment.' });
      return;
    }
    counters.knocks += 1;
    sendToUsers(usersInRoom(roomId), { t: 'room:knock', roomId, fromId: user.id, fromName: user.name });
    send(ws, { t: 'room:knocked', roomId });
  }

  function handleAdmit(user, ws, message) {
    const roomId = String(message.roomId ?? user.roomId ?? '');
    const guestId = String(message.userId ?? '');
    const result = presence.admitToRoom(state, user.id, roomId, guestId);
    if (result.error) {
      send(ws, { t: 'error', message: result.error });
      return;
    }
    broadcastAll(locksPayload());
    const room = roomById(state.layout, roomId);
    sendToUsers([guestId], { t: 'room:admitted', roomId, byName: user.name, roomName: room?.name ?? 'the room' });
  }

  // "Ada is typing" for the people who would receive the message.
  function handleTyping(user, ws, message) {
    if (!typingLimiter.take(user.id)) return;
    const channel = resolveChannel(message.channel, {
      selfId: user.id,
      roomId: user.roomId,
      near: nearByUser.get(user.id) ?? [],
    });
    if (channel.error) return;
    const recipients = channelRecipients(channel, state).filter((id) => id !== user.id);
    sendToUsers(recipients, { t: 'typing', channelId: channel.id, id: user.id, name: user.name });
  }

  // People can take back their own messages; the office owner can remove any.
  function handleDelete(user, ws, message) {
    const channelId = String(message.channelId ?? '');
    const messageId = String(message.messageId ?? '');
    const list = history.byChannel.get(channelId);
    const index = list ? list.findIndex((entry) => entry.id === messageId) : -1;
    if (index < 0) {
      send(ws, { t: 'error', message: 'That message is already gone' });
      return;
    }
    const entry = list[index];
    if (entry.fromId !== user.id && !store.isOwner(user.id)) {
      send(ws, { t: 'error', message: 'You can only delete your own messages' });
      return;
    }
    list.splice(index, 1);
    scheduleChatSave();
    const payload = { t: 'chat:deleted', channelId, messageId };
    // A direct message's deletion goes only to the two people in it.
    if (channelId.startsWith('dm:')) sendToUsers(channelId.slice(3).split('|'), payload);
    else broadcastAll(payload);
  }

  // Your own colour and status line, saved with your account.
  function handleProfile(user, ws, message) {
    if (!store.updateProfile) return;
    if (!profileLimiter.take(user.id)) {
      send(ws, { t: 'error', message: 'Slow down a little with profile changes' });
      return;
    }
    try {
      const saved = store.updateProfile(user.id, {
        color: message.color === undefined ? undefined : message.color,
        statusText: message.statusText === undefined ? undefined : message.statusText,
      });
      user.color = saved.color;
      user.statusText = saved.statusText;
      send(ws, { t: 'profile', self: saved });
      broadcastAll(avatarsPayload());
    } catch (error) {
      send(ws, { t: 'error', message: error.message });
    }
  }

  // Claim the desk you are standing at, or give yours back.
  function handleDesk(user, ws, message) {
    if (!store.claimDesk) return;
    const deskId = message.deskId === null ? null : String(message.deskId ?? '');
    if (deskId !== null) {
      const desk = state.layout.desks.find((candidate) => candidate.id === deskId);
      if (!desk) {
        send(ws, { t: 'error', message: 'That desk is not on the floor plan' });
        return;
      }
      const cx = desk.x + desk.w / 2;
      const cy = desk.y + desk.h / 2;
      if (Math.hypot(user.x - cx, user.y - cy) > DESK_REACH + Math.max(desk.w, desk.h) / 2) {
        send(ws, { t: 'error', message: 'Walk up to the desk to claim it' });
        return;
      }
    }
    try {
      const saved = store.claimDesk(user.id, deskId);
      send(ws, { t: 'profile', self: saved });
      broadcastAll(desksPayload());
    } catch (error) {
      send(ws, { t: 'error', message: error.message });
    }
  }

  // Owner only: a banner for everyone in the office. An empty body clears it.
  function handleAnnounce(user, ws, message) {
    if (!store.isOwner(user.id)) {
      send(ws, { t: 'error', message: 'Only the office owner can make announcements' });
      return;
    }
    const body = String(message.body ?? '').trim();
    if (body.length > ANNOUNCE_MAX) {
      send(ws, { t: 'error', message: `Announcements are limited to ${ANNOUNCE_MAX} characters` });
      return;
    }
    if (body && !announceLimiter.take(user.id)) {
      send(ws, { t: 'error', message: 'You just made an announcement. Wait a little.' });
      return;
    }
    announcement = body ? { body, fromName: user.name, ts: new Date().toISOString(), at: Date.now() } : null;
    broadcastAll({ t: 'announce', body, fromName: user.name, ts: announcement?.ts ?? null });
  }

  function currentAnnouncement() {
    if (!announcement || Date.now() - announcement.at > ANNOUNCE_KEEP_MS) return null;
    return { body: announcement.body, fromName: announcement.fromName, ts: announcement.ts };
  }

  // Owner only: disconnect someone and end their sign-ins.
  function handleKick(user, ws, message) {
    if (!store.isOwner(user.id)) {
      send(ws, { t: 'error', message: 'Only the office owner can remove people' });
      return;
    }
    const targetId = String(message.userId ?? '');
    if (!targetId || targetId === user.id) return;
    const target = store.getUser(targetId);
    if (!target) return;
    revokeUser(targetId);
    lastPositions.delete(targetId);
    for (const socket of [...socketsFor(targetId)]) socket.close(4403, 'removed');
    send(ws, { t: 'notice', message: `${target.name} was removed from the office` });
  }

  function handleChat(user, ws, message) {
    const body = String(message.body ?? '').trim();
    if (!body) return;
    if (body.length > MAX_BODY_LENGTH) {
      send(ws, { t: 'error', message: `Messages are limited to ${MAX_BODY_LENGTH} characters` });
      return;
    }

    if (!chatLimiter.take(user.id)) {
      send(ws, { t: 'error', message: 'You are sending messages too fast. Wait a moment.' });
      return;
    }

    const near = nearByUser.get(user.id) ?? [];
    const channel = resolveChannel(message.channel, {
      selfId: user.id,
      roomId: user.roomId,
      near,
    });
    if (channel.error) {
      send(ws, { t: 'error', message: channel.error });
      return;
    }

    const entry = {
      id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      channelId: channel.id,
      kind: channel.kind,
      fromId: user.id,
      fromName: user.name,
      body,
      ts: new Date().toISOString(),
    };
    appendMessage(history, channel.id, entry);
    counters.chatMessages += 1;
    scheduleChatSave();
    sendToUsers(channelRecipients(channel, state), { t: 'chat', channelId: channel.id, message: entry });
  }

  // A short-lived emoji over the avatar, seen by everyone in the office.
  function handleReaction(user, ws, message) {
    if (!isReaction(message.emoji)) return;
    if (!reactionLimiter.take(user.id)) return;
    counters.reactions += 1;
    broadcastAll({ t: 'react', id: user.id, emoji: message.emoji });
  }

  function handleCallJoin(user, ws, message) {
    if (!user.roomId) {
      send(ws, { t: 'error', message: 'Walk into a room before joining its call' });
      return;
    }
    const wantsVideo = message.mode !== 'audio';
    const result = media.joinCall(calls, { roomId: user.roomId, userId: user.id, wantsVideo });
    if (result.error) {
      send(ws, { t: 'error', message: result.error });
      return;
    }
    // Everyone in the room learns the roster changed, including the newcomer,
    // whose client uses it to decide who dials whom.
    counters.callJoins += 1;
    sendToUsers([user.id], { t: 'call:joined', roomId: user.roomId, mode: result.mode });
    broadcastCallState(user.roomId);
  }

  function handleCallLeave(user, ws) {
    // Leave every call, not just the one in the current room, and tell each
    // room whose roster changed.
    const rooms = media.leaveEveryCall(calls, user.id);
    for (const roomId of rooms) broadcastCallState(roomId);
    if (rooms.length > 0) {
      send(ws, { t: 'call:left', roomId: rooms[0], reason: 'You left the call' });
    }
  }

  function handleCallTracks(user, ws, message) {
    if (!user.roomId) return;
    media.setTrackFlags(calls, user.roomId, user.id, {
      video: typeof message.video === 'boolean' ? message.video : undefined,
      audio: typeof message.audio === 'boolean' ? message.audio : undefined,
      screen: typeof message.screen === 'boolean' ? message.screen : undefined,
    });
    broadcastCallState(user.roomId);
  }

  // Pure signalling relay: an offer, answer or ICE candidate for one peer.
  function handleSignal(user, ws, message) {
    const to = String(message.to ?? '');
    if (!message.signal || typeof message.signal !== 'object') return;
    if (!to || to === user.id || !media.shareACall(calls, user.id, to)) {
      send(ws, { t: 'error', message: 'That person is not on your call' });
      return;
    }
    sendToUsers([to], { t: 'rtc:signal', from: user.id, signal: message.signal });
  }

  function handleConnection(ws, request) {
    const url = new URL(request.url, 'http://localhost');
    const token = url.searchParams.get('token') ?? '';
    const user = authenticate(token);
    if (!user) {
      ws.close(4401, 'unauthorized');
      return;
    }

    ws.isAlive = true;
    ws.on('pong', () => {
      ws.isAlive = true;
    });

    const last = lastPositions.get(user.id);
    let rejoin = last && Date.now() - last.at < REJOIN_WINDOW_MS ? last : null;
    // Never drop someone back inside a room that was locked without them.
    const rejoinRoom = rejoin ? roomAt(state.layout, rejoin.x, rejoin.y) : null;
    if (rejoinRoom && state.locks.has(rejoinRoom.id) && !state.locks.get(rejoinRoom.id).allowed.has(user.id)) {
      rejoin = null;
    }
    presence.addUser(state, {
      id: user.id,
      name: user.name,
      color: user.color,
      statusText: user.statusText ?? '',
      x: rejoin?.x,
      y: rejoin?.y,
      status: rejoin?.status,
    });
    lastPositions.delete(user.id);
    if (!socketsByUser.has(user.id)) socketsByUser.set(user.id, new Set());
    socketsByUser.get(user.id).add(ws);
    nearByUser.set(user.id, presence.nearbyIds(state, user.id));

    const avatar = presence.getUser(state, user.id);
    const channels = {};
    for (const channelId of initialChannels(state, user.id)) {
      channels[channelId] = channelMessages(history, channelId);
    }

    send(ws, {
      t: 'welcome',
      self: store.publicUser?.(user.id) ?? { id: user.id, name: user.name, color: user.color, isOwner: store.isOwner(user.id) },
      office: store.getLayout(),
      officeName,
      proximityRadius: config.proximityRadius,
      you: { x: avatar.x, y: avatar.y, roomId: avatar.roomId, status: avatar.status },
      avatars: presence.snapshot(state),
      channels,
      near: nearByUser.get(user.id),
      iceServers: config.iceServers,
      mediaLimit: media.VIDEO_PARTICIPANT_LIMIT,
      calls: activeCalls(),
      locks: presence.locksSnapshot(state),
      desks: store.deskClaims?.() ?? {},
      announcement: currentAnnouncement(),
    });

    broadcastAll(avatarsPayload());
    refreshProximity();

    ws.on('message', (raw) => {
      if (raw.length > MAX_MESSAGE_BYTES) return;
      let message;
      try {
        message = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (!message || typeof message !== 'object') return;

      switch (message.t) {
        case 'move':
          handleMove(avatar, ws, message);
          break;
        case 'status':
          try {
            presence.setStatus(state, user.id, message.status);
            broadcastAll(avatarsPayload());
          } catch {
            send(ws, { t: 'error', message: 'Unknown status' });
          }
          break;
        case 'chat':
          handleChat(avatar, ws, message);
          break;
        case 'call:join':
          handleCallJoin(avatar, ws, message);
          break;
        case 'call:leave':
          handleCallLeave(avatar, ws);
          break;
        case 'call:tracks':
          handleCallTracks(avatar, ws, message);
          break;
        case 'rtc:signal':
          handleSignal(avatar, ws, message);
          break;
        case 'react':
          handleReaction(avatar, ws, message);
          break;
        case 'room:lock':
          handleLock(avatar, ws);
          break;
        case 'room:unlock':
          handleUnlock(avatar, ws, message);
          break;
        case 'room:knock':
          handleKnock(avatar, ws, message);
          break;
        case 'room:admit':
          handleAdmit(avatar, ws, message);
          break;
        case 'typing':
          handleTyping(avatar, ws, message);
          break;
        case 'chat:delete':
          handleDelete(avatar, ws, message);
          break;
        case 'admin:kick':
          handleKick(avatar, ws, message);
          break;
        case 'profile':
          handleProfile(avatar, ws, message);
          break;
        case 'desk:claim':
          handleDesk(avatar, ws, message);
          break;
        case 'announce':
          handleAnnounce(avatar, ws, message);
          break;
        case 'ping':
          send(ws, { t: 'pong' });
          break;
        default:
          break;
      }
    });

    ws.on('close', () => {
      const set = socketsByUser.get(user.id);
      if (set) {
        set.delete(ws);
        if (set.size === 0) socketsByUser.delete(user.id);
      }
      if (!socketsByUser.has(user.id)) {
        const gone = presence.getUser(state, user.id);
        if (gone) lastPositions.set(user.id, { x: gone.x, y: gone.y, status: gone.status, at: Date.now() });
        const callRooms = media.leaveEveryCall(calls, user.id);
        presence.removeUser(state, user.id);
        nearByUser.delete(user.id);
        broadcastAll(avatarsPayload());
        refreshProximity();
        for (const roomId of callRooms) broadcastCallState(roomId);
        releaseLocks();
      }
    });

    ws.on('error', (error) => logger.warn?.('websocket error', error?.message));
  }

  function attach(server) {
    wss = new WebSocketServer({ server, path: '/ws', maxPayload: MAX_MESSAGE_BYTES });
    wss.on('connection', handleConnection);
    return wss;
  }

  function start() {
    if (ticker) return;
    ticker = setInterval(() => {
      refreshProximity();
      ticks += 1;
      if (ticks % 1000 === 0) {
        chatLimiter.prune();
        reactionLimiter.prune();
        typingLimiter.prune();
        knockLimiter.prune();
        profileLimiter.prune();
        announceLimiter.prune();
        const cutoff = Date.now() - REJOIN_WINDOW_MS;
        for (const [userId, entry] of lastPositions) if (entry.at < cutoff) lastPositions.delete(userId);
      }
      if (moved.size > 0) {
        const items = [];
        for (const userId of moved) {
          const user = presence.getUser(state, userId);
          if (user) items.push([user.id, Math.round(user.x * 10) / 10, Math.round(user.y * 10) / 10]);
        }
        moved.clear();
        if (items.length > 0) broadcastAll({ t: 'move', items });
      }
    }, config.tickMs);
    ticker.unref?.();

    heartbeat = setInterval(() => {
      for (const ws of wss?.clients ?? []) {
        if (ws.isAlive === false) {
          ws.terminate();
          continue;
        }
        ws.isAlive = false;
        ws.ping();
      }
    }, 30000);
    heartbeat.unref?.();
  }

  function stop() {
    if (chatSaveTimer) flushChat();
    clearInterval(ticker);
    clearInterval(heartbeat);
    ticker = null;
    heartbeat = null;
    for (const ws of wss?.clients ?? []) ws.terminate();
    wss?.close();
  }

  // Called after the owner saves a new floor plan.
  function applyLayout(layout) {
    presence.setLayout(state, layout);
    nearByUser.clear();
    broadcastAll({ t: 'office', office: layout });
    broadcastAll(avatarsPayload());
    refreshProximity();
    reconcileCalls();
    broadcastAll(locksPayload());
    broadcastAll(desksPayload());
    releaseLocks();
    return layout;
  }

  function metrics(extra = {}) {
    const callSizes = [...calls.calls.values()].map((call) => call.size);
    const lines = [
      ['vo_online_people', 'gauge', 'People connected right now', presence.onlineCount(state)],
      ['vo_accounts', 'gauge', 'Accounts on this server', extra.users ?? 0],
      ['vo_sessions', 'gauge', 'Active sign-in sessions', extra.sessions ?? 0],
      ['vo_rooms', 'gauge', 'Rooms on the floor plan', state.layout.rooms.length],
      ['vo_locked_rooms', 'gauge', 'Rooms locked right now', state.locks.size],
      ['vo_calls', 'gauge', 'Room calls in progress', callSizes.length],
      ['vo_call_participants', 'gauge', 'People on a call', callSizes.reduce((sum, size) => sum + size, 0)],
      ['vo_chat_channels', 'gauge', 'Chat channels with history', history.byChannel.size],
      ['vo_chat_messages_total', 'counter', 'Chat messages since start', counters.chatMessages],
      ['vo_reactions_total', 'counter', 'Reactions since start', counters.reactions],
      ['vo_knocks_total', 'counter', 'Knocks since start', counters.knocks],
      ['vo_call_joins_total', 'counter', 'Call joins since start', counters.callJoins],
      ['vo_uptime_seconds', 'gauge', 'Seconds since the process started', Math.round(process.uptime())],
    ];
    return lines.map(([name, type, help, value]) => `# HELP ${name} ${help}\n# TYPE ${name} ${type}\n${name} ${value}`).join('\n') + '\n';
  }

  function stats() {
    return {
      online: presence.onlineCount(state),
      rooms: state.layout.rooms.length,
      channels: history.byChannel.size,
      officeChannel: OFFICE_CHANNEL,
      roomChannels: state.layout.rooms.map((room) => roomChannelId(room.id)),
      calls: [...calls.calls.entries()].map(([roomId, call]) => ({ roomId, size: call.size, mode: media.roomMode(calls, roomId) })),
    };
  }

  return { attach, start, stop, applyLayout, stats, metrics, state, history, calls, flushChat };
}
