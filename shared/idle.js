// Automatic away: someone who has not touched the office for a while shows as
// away, and comes back as available the moment they do. A status the person
// chose themselves (busy, or away on purpose) is never overridden.

export const IDLE_AWAY_MS = 10 * 60 * 1000;

// Returns the status to switch to, or null to leave it alone.
export function autoStatus({ status, auto, idleMs, threshold = IDLE_AWAY_MS }) {
  if (status === 'available' && idleMs >= threshold) return { status: 'away', auto: true };
  if (status === 'away' && auto && idleMs < threshold) return { status: 'available', auto: false };
  return null;
}
