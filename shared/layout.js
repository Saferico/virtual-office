// Floor plan shape, validation and lookups. The same file is imported by the
// server (to validate what an owner saves) and by the browser (to render).

export const ROOM_TYPES = ['open', 'office', 'meeting', 'lounge', 'kitchen', 'lobby', 'other'];

export const DEFAULT_ROOM_SIZE = { w: 320, h: 240 };
export const DEFAULT_DOOR_WIDTH = 100;

// Generous ceilings, there only so one save cannot bloat every client.
export const MAX_ROOMS = 60;
export const MAX_DOORS_PER_ROOM = 8;
export const MAX_ITEMS = 500;
const MAX_ID_LENGTH = 64;

export function roomById(layout, roomId) {
  return (layout.rooms ?? []).find((room) => room.id === roomId) ?? null;
}

export function roomAt(layout, x, y) {
  const rooms = layout.rooms ?? [];
  for (let i = rooms.length - 1; i >= 0; i -= 1) {
    const room = rooms[i];
    if (x >= room.x && x <= room.x + room.w && y >= room.y && y <= room.y + room.h) {
      return room;
    }
  }
  return null;
}

export function roomNameAt(layout, x, y) {
  const room = roomAt(layout, x, y);
  return room ? room.name : 'Hallway';
}

export function spawnPoint(layout) {
  const spawn = layout.spawn ?? {};
  return {
    x: Number.isFinite(spawn.x) ? spawn.x : (layout.width ?? 1600) / 2,
    y: Number.isFinite(spawn.y) ? spawn.y : (layout.height ?? 1000) / 2,
  };
}

function isObject(value) {
  return Boolean(value) && typeof value === 'object';
}

// Fill in defaults so the renderer and the collision code can trust the shape.
export function normalizeLayout(raw) {
  const layout = raw && typeof raw === 'object' ? raw : {};
  const rooms = Array.isArray(layout.rooms) ? layout.rooms : [];
  return {
    width: Number(layout.width) > 0 ? Number(layout.width) : 1600,
    height: Number(layout.height) > 0 ? Number(layout.height) : 1000,
    spawn: spawnPoint(layout),
    rooms: rooms.filter(isObject).map((room, index) => ({
      id: String(room.id ?? `room-${index + 1}`),
      name: String(room.name ?? `Room ${index + 1}`),
      type: ROOM_TYPES.includes(room.type) ? room.type : 'other',
      x: Number(room.x) || 0,
      y: Number(room.y) || 0,
      w: Number(room.w) || DEFAULT_ROOM_SIZE.w,
      h: Number(room.h) || DEFAULT_ROOM_SIZE.h,
      doors: (Array.isArray(room.doors) ? room.doors : []).map((door) => ({
        side: ['n', 's', 'e', 'w'].includes(door?.side) ? door.side : 's',
        offset: Number(door?.offset) || 0,
        width: Number(door?.width) || DEFAULT_DOOR_WIDTH,
      })),
    })),
    desks: (Array.isArray(layout.desks) ? layout.desks : []).filter(isObject).map((desk, index) => ({
      id: String(desk.id ?? `desk-${index + 1}`),
      label: String(desk.label ?? ''),
      x: Number(desk.x) || 0,
      y: Number(desk.y) || 0,
      w: Number(desk.w) || 90,
      h: Number(desk.h) || 50,
    })),
    props: (Array.isArray(layout.props) ? layout.props : []).filter(isObject).map((prop, index) => ({
      id: String(prop.id ?? `prop-${index + 1}`),
      kind: String(prop.kind ?? 'plant'),
      x: Number(prop.x) || 0,
      y: Number(prop.y) || 0,
      w: Number(prop.w) || 40,
      h: Number(prop.h) || 40,
    })),
  };
}

// Returns { ok, errors }. Errors are human readable so the editor can show them.
export function validateLayout(raw) {
  const errors = [];
  if (!raw || typeof raw !== 'object') {
    return { ok: false, errors: ['layout must be an object'] };
  }

  const width = Number(raw.width);
  const height = Number(raw.height);
  if (!Number.isFinite(width) || width < 400 || width > 8000) errors.push('width must be between 400 and 8000');
  if (!Number.isFinite(height) || height < 400 || height > 8000) errors.push('height must be between 400 and 8000');

  if (!Array.isArray(raw.rooms)) {
    errors.push('rooms must be an array');
  } else {
    if (raw.rooms.length > MAX_ROOMS) errors.push(`a floor plan can hold at most ${MAX_ROOMS} rooms`);
    const seen = new Set();
    raw.rooms.forEach((room, index) => {
      const at = `rooms[${index}]`;
      if (!room || typeof room !== 'object') {
        errors.push(`${at} must be an object`);
        return;
      }
      if (!room.id || typeof room.id !== 'string') errors.push(`${at}.id is required`);
      else if (room.id.length > MAX_ID_LENGTH) errors.push(`${at}.id must be at most ${MAX_ID_LENGTH} characters`);
      if (seen.has(room.id)) errors.push(`${at}.id "${room.id}" is duplicated`);
      seen.add(room.id);
      if (!room.name || typeof room.name !== 'string' || room.name.length > 40) {
        errors.push(`${at}.name must be 1-40 characters`);
      }
      if (!ROOM_TYPES.includes(room.type)) errors.push(`${at}.type must be one of ${ROOM_TYPES.join(', ')}`);
      for (const key of ['x', 'y', 'w', 'h']) {
        if (!Number.isFinite(Number(room[key]))) errors.push(`${at}.${key} must be a number`);
      }
      if (Number(room.w) < 120 || Number(room.h) < 120) errors.push(`${at} must be at least 120x120`);
      if (Number(room.x) < 0 || Number(room.y) < 0) errors.push(`${at} must start inside the floor`);
      if (Number(room.x) + Number(room.w) > width || Number(room.y) + Number(room.h) > height) {
        errors.push(`${at} extends past the floor`);
      }
      if (room.doors !== undefined) {
        if (!Array.isArray(room.doors)) {
          errors.push(`${at}.doors must be an array`);
        } else if (room.doors.length > MAX_DOORS_PER_ROOM) {
          errors.push(`${at} can have at most ${MAX_DOORS_PER_ROOM} doors`);
        } else {
          room.doors.forEach((door, doorIndex) => {
            const doorAt = `${at}.doors[${doorIndex}]`;
            if (!['n', 's', 'e', 'w'].includes(door?.side)) errors.push(`${doorAt}.side must be n, s, e or w`);
            if (!Number.isFinite(Number(door?.offset)) || Number(door.offset) < 0) errors.push(`${doorAt}.offset must be >= 0`);
            if (!Number.isFinite(Number(door?.width)) || Number(door.width) < 60 || Number(door.width) > 400) {
              errors.push(`${doorAt}.width must be between 60 and 400`);
            }
          });
        }
      }
    });
  }

  for (const key of ['desks', 'props']) {
    if (raw[key] === undefined) continue;
    if (!Array.isArray(raw[key])) {
      errors.push(`${key} must be an array`);
    } else if (raw[key].length > MAX_ITEMS) {
      errors.push(`a floor plan can hold at most ${MAX_ITEMS} ${key}`);
    } else if (raw[key].some((item) => !isObject(item))) {
      errors.push(`every entry in ${key} must be an object`);
    }
  }

  if (raw.spawn !== undefined && raw.spawn !== null) {
    const sx = Number(raw.spawn?.x);
    const sy = Number(raw.spawn?.y);
    if (!Number.isFinite(sx) || !Number.isFinite(sy) || sx < 0 || sy < 0 || sx > width || sy > height) {
      errors.push('spawn must be a point inside the floor');
    }
  }

  return { ok: errors.length === 0, errors };
}
