// Spatial audio inside a room call: people standing close are at full volume,
// people across the room are quieter but never silent, so nobody on the call
// is lost entirely.

export const SPATIAL_NEAR = 90;
export const SPATIAL_FAR = 520;
export const SPATIAL_MIN_GAIN = 0.18;

export function spatialGain(distance, { near = SPATIAL_NEAR, far = SPATIAL_FAR, min = SPATIAL_MIN_GAIN } = {}) {
  if (!Number.isFinite(distance) || distance <= near) return 1;
  if (distance >= far) return min;
  const t = (distance - near) / (far - near);
  // Ease-out so volume falls gently at first, like a real room.
  const eased = 1 - (1 - t) * (1 - t);
  return Math.round((1 - eased * (1 - min)) * 1000) / 1000;
}
