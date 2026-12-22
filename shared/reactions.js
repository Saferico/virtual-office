// Emoji reactions shown above an avatar for a few seconds. A fixed list keeps
// the server from relaying arbitrary text through a side channel.

export const REACTIONS = ['👋', '👍', '❤️', '😂', '🎉', '👏', '☕', '❓'];
export const REACTION_MS = 3200;

export function isReaction(value) {
  return typeof value === 'string' && REACTIONS.includes(value);
}
