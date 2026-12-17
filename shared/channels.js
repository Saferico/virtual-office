// Channel ids are shared so the browser and the server agree on the key for
// every conversation.

export const OFFICE_CHANNEL = 'office';

export function dmChannelId(a, b) {
  return `dm:${[a, b].sort().join('|')}`;
}

export function roomChannelId(roomId) {
  return roomId ? `room:${roomId}` : null;
}
