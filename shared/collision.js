// Wall building and movement resolution. The browser uses this to predict a
// step, the server uses it to accept or reject that step, so the two never
// disagree about where a wall is.

import { clamp, segmentsIntersect, pointSegmentDistance } from './geometry.js';

export const AVATAR_RADIUS = 14;

// How close an avatar may end a step to a wall. Small on purpose: the crossing
// test is what stops movement, this only stops an avatar resting inside a wall.
// A large value here makes doorways feel sticky, because the wall stubs either
// side of a door are then "too close" to walk past.
export const WALL_CLEARANCE = 4;

// Each room is a rectangle with doorways cut out of its four sides.
// Door offsets are measured from the top (north/south sides) or from the left
// (west/east sides), along the side, in world pixels.
export function roomWalls(room) {
  const { x, y, w, h } = room;
  const doors = Array.isArray(room.doors) ? room.doors : [];
  const sides = [
    { side: 'n', x1: x, y1: y, x2: x + w, y2: y, length: w },
    { side: 's', x1: x, y1: y + h, x2: x + w, y2: y + h, length: w },
    { side: 'w', x1: x, y1: y, x2: x, y2: y + h, length: h },
    { side: 'e', x1: x + w, y1: y, x2: x + w, y2: y + h, length: h },
  ];

  const walls = [];
  for (const side of sides) {
    if (side.length <= 0) continue;
    const gaps = doors
      .filter((door) => door && door.side === side.side)
      .map((door) => {
        const start = clamp(Number(door.offset) || 0, 0, side.length);
        const end = clamp(start + (Number(door.width) || 0), start, side.length);
        return [start, end];
      })
      .filter(([start, end]) => end > start)
      .sort((a, b) => a[0] - b[0]);

    const ux = (side.x2 - side.x1) / side.length;
    const uy = (side.y2 - side.y1) / side.length;
    const at = (t) => [side.x1 + ux * t, side.y1 + uy * t];

    let cursor = 0;
    for (const [start, end] of gaps) {
      if (start > cursor) {
        const [ax, ay] = at(cursor);
        const [bx, by] = at(start);
        walls.push({ x1: ax, y1: ay, x2: bx, y2: by, roomId: room.id, side: side.side });
      }
      cursor = Math.max(cursor, end);
    }
    if (cursor < side.length) {
      const [ax, ay] = at(cursor);
      const [bx, by] = at(side.length);
      walls.push({ x1: ax, y1: ay, x2: bx, y2: by, roomId: room.id, side: side.side });
    }
  }
  return walls;
}

export function buildWalls(layout) {
  const walls = [];
  for (const room of layout.rooms ?? []) walls.push(...roomWalls(room));
  return walls;
}

// A step is blocked when the line the avatar would trace crosses a wall.
export function isBlocked(walls, fromX, fromY, toX, toY) {
  if (fromX === toX && fromY === toY) return false;
  for (const wall of walls) {
    if (segmentsIntersect(fromX, fromY, toX, toY, wall.x1, wall.y1, wall.x2, wall.y2)) {
      return true;
    }
  }
  return false;
}

// Guards against a rounded corner: never let an avatar settle inside a wall
// even when its centre is technically on the walkable side of the line.
export function overlapsWall(walls, x, y, radius = WALL_CLEARANCE) {
  for (const wall of walls) {
    if (pointSegmentDistance(x, y, wall.x1, wall.y1, wall.x2, wall.y2) < radius) {
      return true;
    }
  }
  return false;
}

export function clampToBounds(layout, x, y, radius = AVATAR_RADIUS) {
  const width = layout.width ?? 1600;
  const height = layout.height ?? 1000;
  return {
    x: clamp(x, radius, width - radius),
    y: clamp(y, radius, height - radius),
  };
}

// Walk from `from` toward `to`, sliding along whichever axis stays clear.
export function resolveMove(layout, walls, from, to, radius = AVATAR_RADIUS) {
  const clearance = Math.min(radius, WALL_CLEARANCE);
  const target = clampToBounds(layout, to.x, to.y, radius);
  const straight = { x: target.x, y: target.y };
  if (!isBlocked(walls, from.x, from.y, straight.x, straight.y) && !overlapsWall(walls, straight.x, straight.y, clearance)) {
    return straight;
  }

  const alongX = clampToBounds(layout, target.x, from.y, radius);
  if (!isBlocked(walls, from.x, from.y, alongX.x, alongX.y) && !overlapsWall(walls, alongX.x, alongX.y, clearance)) {
    return alongX;
  }

  const alongY = clampToBounds(layout, from.x, target.y, radius);
  if (!isBlocked(walls, from.x, from.y, alongY.x, alongY.y) && !overlapsWall(walls, alongY.x, alongY.y, clearance)) {
    return alongY;
  }

  return { x: from.x, y: from.y };
}
