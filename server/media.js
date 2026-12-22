// Who is on a call, and in what mode. Calls are scoped to a room: you can only
// be heard by people standing in the same room, and walking out hangs up.
//
// The server does not touch media. It keeps the roster, decides the ceiling
// (video for up to VIDEO_PARTICIPANT_LIMIT people in a room, audio only above
// that) and relays WebRTC signalling between the people in the same call.

export const VIDEO_PARTICIPANT_LIMIT = 8;

export function createMediaState() {
  return { calls: new Map() };
}

export function mediaModeFor(count) {
  return count > VIDEO_PARTICIPANT_LIMIT ? 'audio' : 'video';
}

export function joinCall(state, { roomId, userId, wantsVideo = true }) {
  if (!roomId) return { error: 'Stand in a room before joining the call' };
  let call = state.calls.get(roomId);
  if (!call) {
    call = new Map();
    state.calls.set(roomId, call);
  }
  call.set(userId, { wantsVideo: Boolean(wantsVideo) });
  return { roomId, mode: mediaModeFor(call.size) };
}

export function leaveCall(state, roomId, userId) {
  const call = state.calls.get(roomId);
  if (!call) return false;
  const removed = call.delete(userId);
  if (call.size === 0) state.calls.delete(roomId);
  return removed;
}

export function leaveEveryCall(state, userId) {
  const left = [];
  for (const [roomId, call] of state.calls) {
    if (call.delete(userId)) {
      left.push(roomId);
      if (call.size === 0) state.calls.delete(roomId);
    }
  }
  return left;
}

export function isInCall(state, roomId, userId) {
  return Boolean(roomId) && Boolean(state.calls.get(roomId)?.has(userId));
}

export function callMembers(state, roomId) {
  const call = state.calls.get(roomId);
  if (!call) return [];
  return [...call.entries()].map(([userId, meta]) => ({
    userId,
    wantsVideo: meta.wantsVideo,
    audioOn: meta.audioOn,
    screen: Boolean(meta.screen),
  }));
}

export function roomMode(state, roomId) {
  const call = state.calls.get(roomId);
  if (!call || call.size === 0) return null;
  return mediaModeFor(call.size);
}

// Both people are on the same call, so signalling between them is allowed.
export function shareACall(state, aId, bId) {
  for (const call of state.calls.values()) {
    if (call.has(aId) && call.has(bId)) return true;
  }
  return false;
}

// Screen sharing rides on the video sender (the shared screen replaces the
// camera track), so it needs no renegotiation and counts toward the same
// video ceiling.
export function setTrackFlags(state, roomId, userId, { video, audio, screen }) {
  const member = state.calls.get(roomId)?.get(userId);
  if (!member) return null;
  if (typeof video === 'boolean') member.wantsVideo = video;
  if (typeof audio === 'boolean') member.audioOn = audio;
  if (typeof screen === 'boolean') member.screen = screen;
  return member;
}

// Who is sharing a screen in a room's call, if anyone.
export function screenSharers(state, roomId) {
  const call = state.calls.get(roomId);
  if (!call) return [];
  return [...call.entries()].filter(([, meta]) => meta.screen).map(([userId]) => userId);
}
