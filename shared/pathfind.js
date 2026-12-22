// Route finding across the floor plan, so clicking a far room walks through
// its doorway instead of stopping at the first wall. Shared so tests can prove
// a route exists and the browser can follow it with the same collision rules
// the server applies.

import { isBlocked, overlapsWall, clampToBounds, AVATAR_RADIUS, WALL_CLEARANCE } from './collision.js';
import { distance, pointSegmentDistance } from './geometry.js';

export const PATH_CELL = 20;
// Stay a little further from walls than the server insists on, so each step
// of a route is comfortably legal.
export const PATH_CLEARANCE = 8;
const MAX_EXPANSIONS = 40000;

// True when an avatar can walk the straight line a-b: it crosses no wall and
// never passes closer to one than the clearance. Segments that do not cross
// are closest at one of the four endpoints, so this is exact, not sampled.
export function segmentClear(walls, a, b, clearance = PATH_CLEARANCE) {
  if (isBlocked(walls, a.x, a.y, b.x, b.y)) return false;
  for (const wall of walls) {
    if (
      pointSegmentDistance(a.x, a.y, wall.x1, wall.y1, wall.x2, wall.y2) < clearance ||
      pointSegmentDistance(b.x, b.y, wall.x1, wall.y1, wall.x2, wall.y2) < clearance ||
      pointSegmentDistance(wall.x1, wall.y1, a.x, a.y, b.x, b.y) < clearance ||
      pointSegmentDistance(wall.x2, wall.y2, a.x, a.y, b.x, b.y) < clearance
    ) {
      return false;
    }
  }
  return true;
}

function grid(layout) {
  const width = layout.width ?? 1600;
  const height = layout.height ?? 1000;
  return { cols: Math.ceil(width / PATH_CELL), rows: Math.ceil(height / PATH_CELL), width, height };
}

function cellCenter(col, row) {
  return { x: col * PATH_CELL + PATH_CELL / 2, y: row * PATH_CELL + PATH_CELL / 2 };
}

function inBounds(layout, point) {
  const clamped = clampToBounds(layout, point.x, point.y, AVATAR_RADIUS);
  return Math.abs(clamped.x - point.x) < 1e-6 && Math.abs(clamped.y - point.y) < 1e-6;
}

// Small binary heap keyed on f-score.
function createHeap() {
  const items = [];
  return {
    get size() {
      return items.length;
    },
    push(item) {
      items.push(item);
      let i = items.length - 1;
      while (i > 0) {
        const parent = (i - 1) >> 1;
        if (items[parent].f <= items[i].f) break;
        [items[parent], items[i]] = [items[i], items[parent]];
        i = parent;
      }
    },
    pop() {
      const top = items[0];
      const last = items.pop();
      if (items.length > 0) {
        items[0] = last;
        let i = 0;
        for (;;) {
          const left = i * 2 + 1;
          const right = left + 1;
          let smallest = i;
          if (left < items.length && items[left].f < items[smallest].f) smallest = left;
          if (right < items.length && items[right].f < items[smallest].f) smallest = right;
          if (smallest === i) break;
          [items[smallest], items[i]] = [items[i], items[smallest]];
          i = smallest;
        }
      }
      return top;
    },
  };
}

// Returns a list of waypoints from `from` to `to` (the start excluded), or
// null when no route exists. A target inside a wall or off the floor snaps to
// the nearest walkable cell.
export function findPath(layout, walls, from, to) {
  // Legs that start where the avatar stands only need the server's own
  // clearance: someone resting close to a wall must still be able to leave.
  const clearFrom = (a, b) => segmentClear(walls, a, b, a === from ? WALL_CLEARANCE : PATH_CLEARANCE);
  if (clearFrom(from, to) && inBounds(layout, to)) return [{ x: to.x, y: to.y }];

  const { cols, rows } = grid(layout);
  const walkable = new Map();
  const isWalkable = (col, row) => {
    if (col < 0 || row < 0 || col >= cols || row >= rows) return false;
    const key = row * cols + col;
    if (!walkable.has(key)) {
      const center = cellCenter(col, row);
      walkable.set(key, inBounds(layout, center) && !overlapsWall(walls, center.x, center.y, PATH_CLEARANCE));
    }
    return walkable.get(key);
  };

  const toCell = (point) => ({
    col: Math.min(cols - 1, Math.max(0, Math.floor(point.x / PATH_CELL))),
    row: Math.min(rows - 1, Math.max(0, Math.floor(point.y / PATH_CELL))),
  });

  // Nearest walkable cell to a point, searched in growing rings.
  const nearestWalkable = (point, requireReach = null) => {
    const start = toCell(point);
    for (let radius = 0; radius < Math.max(cols, rows); radius += 1) {
      let best = null;
      for (let dr = -radius; dr <= radius; dr += 1) {
        for (let dc = -radius; dc <= radius; dc += 1) {
          if (Math.max(Math.abs(dr), Math.abs(dc)) !== radius) continue;
          const col = start.col + dc;
          const row = start.row + dr;
          if (!isWalkable(col, row)) continue;
          const center = cellCenter(col, row);
          if (requireReach && !clearFrom(requireReach, center)) continue;
          const d = distance(point.x, point.y, center.x, center.y);
          if (!best || d < best.d) best = { col, row, d };
        }
      }
      if (best) return best;
      if (radius > 6 && requireReach) return null;
    }
    return null;
  };

  const startCell = nearestWalkable(from, from);
  const goalCell = nearestWalkable(to);
  if (!startCell || !goalCell) return null;

  const goalKey = goalCell.row * cols + goalCell.col;
  const startKey = startCell.row * cols + startCell.col;
  const goalCenter = cellCenter(goalCell.col, goalCell.row);
  const heuristic = (col, row) => {
    const c = cellCenter(col, row);
    return distance(c.x, c.y, goalCenter.x, goalCenter.y);
  };

  const open = createHeap();
  const cameFrom = new Map();
  const gScore = new Map([[startKey, 0]]);
  open.push({ key: startKey, col: startCell.col, row: startCell.row, f: heuristic(startCell.col, startCell.row) });
  const steps = [
    [1, 0], [-1, 0], [0, 1], [0, -1],
    [1, 1], [1, -1], [-1, 1], [-1, -1],
  ];

  let expansions = 0;
  let found = false;
  while (open.size > 0 && expansions < MAX_EXPANSIONS) {
    const current = open.pop();
    if (current.key === goalKey) {
      found = true;
      break;
    }
    expansions += 1;
    const g = gScore.get(current.key);
    if (current.f - heuristic(current.col, current.row) > g + 1e-6) continue;
    const here = cellCenter(current.col, current.row);
    for (const [dc, dr] of steps) {
      const col = current.col + dc;
      const row = current.row + dr;
      if (!isWalkable(col, row)) continue;
      if (dc !== 0 && dr !== 0 && (!isWalkable(current.col + dc, current.row) || !isWalkable(current.col, current.row + dr))) {
        continue; // no cutting corners
      }
      const next = cellCenter(col, row);
      if (isBlocked(walls, here.x, here.y, next.x, next.y)) continue;
      const key = row * cols + col;
      const tentative = g + distance(here.x, here.y, next.x, next.y);
      if (tentative < (gScore.get(key) ?? Infinity)) {
        gScore.set(key, tentative);
        cameFrom.set(key, current.key);
        open.push({ key, col, row, f: tentative + heuristic(col, row) });
      }
    }
  }
  if (!found) return null;

  const cells = [];
  for (let key = goalKey; key !== undefined; key = cameFrom.get(key)) {
    cells.push(cellCenter(key % cols, Math.floor(key / cols)));
    if (key === startKey) break;
  }
  cells.reverse();

  const goalPoint = segmentClear(walls, goalCenter, to) && inBounds(layout, to) ? { x: to.x, y: to.y } : goalCenter;
  const raw = [...cells, goalPoint];

  // String-pulling: from each point, jump to the furthest one still in view.
  const route = [];
  let anchor = from;
  let index = 0;
  while (index < raw.length) {
    let furthest = index;
    for (let j = raw.length - 1; j > index; j -= 1) {
      if (clearFrom(anchor, raw[j])) {
        furthest = j;
        break;
      }
    }
    route.push(raw[furthest]);
    anchor = raw[furthest];
    index = furthest + 1;
  }
  return route;
}
