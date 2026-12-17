// Channel rules for text. A direct message only exists between two avatars who
// are standing close together; room channels follow the room the avatar is in;
// the office channel is always open.

import { proximityPairs } from './presence.js';
import { OFFICE_CHANNEL, dmChannelId, roomChannelId } from '../shared/channels.js';

export { OFFICE_CHANNEL, dmChannelId, roomChannelId };

export function createHistory(limit = 200) {
  return { limit, byChannel: new Map() };
}

export function appendMessage(history, channelId, message) {
  const list = history.byChannel.get(channelId) ?? [];
  list.push(message);
  if (list.length > history.limit) list.splice(0, list.length - history.limit);
  history.byChannel.set(channelId, list);
  return message;
}

export function channelMessages(history, channelId, limit = 50) {
  const list = history.byChannel.get(channelId) ?? [];
  return list.slice(-limit);
}

// Resolve a client's channel request into a concrete channel, or an error the
// client can show. `near` is the set of ids currently within earshot.
export function resolveChannel(channel, { selfId, roomId, near }) {
  if (!channel || typeof channel !== 'object') return { error: 'Missing channel' };

  if (channel.kind === 'office') {
    return { id: OFFICE_CHANNEL, kind: 'office', audience: 'office' };
  }

  if (channel.kind === 'room') {
    if (!roomId) return { error: 'You are in the hallway, not a room' };
    if (channel.roomId && channel.roomId !== roomId) {
      return { error: 'You can only post in the room you are standing in' };
    }
    return { id: roomChannelId(roomId), kind: 'room', roomId, audience: 'room' };
  }

  if (channel.kind === 'dm') {
    const peerId = String(channel.peerId ?? '');
    if (!peerId) return { error: 'Missing peer' };
    if (peerId === selfId) return { error: 'You cannot message yourself' };
    if (!near || !near.includes(peerId)) {
      return { error: 'Walk closer to that person to chat' };
    }
    return { id: dmChannelId(selfId, peerId), kind: 'dm', peerId, audience: 'dm' };
  }

  return { error: 'Unknown channel' };
}

// Who should receive a message posted to this channel.
export function channelRecipients(channel, state) {
  if (channel.audience === 'office') return [...state.users.keys()];
  if (channel.audience === 'room') {
    return [...state.users.values()].filter((user) => user.roomId === channel.roomId).map((user) => user.id);
  }
  if (channel.audience === 'dm') {
    const pair = channel.id.slice('dm:'.length).split('|');
    return pair;
  }
  return [];
}

// Channels that should be preloaded for a user: office, current room, and every
// direct message with someone standing nearby.
export function initialChannels(state, userId) {
  const user = state.users.get(userId);
  const channels = [OFFICE_CHANNEL];
  if (user?.roomId) channels.push(roomChannelId(user.roomId));
  for (const [a, b] of proximityPairs(state)) {
    if (a === userId) channels.push(dmChannelId(a, b));
    if (b === userId) channels.push(dmChannelId(a, b));
  }
  return channels;
}
