// Owner-only floor plan editing: draw rooms, rename them, move the door, delete.
// The server validates every save, so a bad rectangle is rejected instead of
// corrupting the office for everyone.

import { ROOM_TYPES, roomAt } from '../shared/layout.js';

const MIN_SIZE = 140;

export function createEditor({ getOffice, save, onChange }) {
  let open = false;
  let drawing = false;
  let dragStart = null;
  let preview = null;
  let selectedId = null;

  function isOpen() {
    return open;
  }

  function setOpen(next) {
    open = Boolean(next);
    if (!open) {
      drawing = false;
      dragStart = null;
      preview = null;
      selectedId = null;
    }
    onChange?.();
  }

  function startDraw() {
    drawing = true;
    preview = null;
    dragStart = null;
    onChange?.();
  }

  function scene() {
    return { preview, selectedId, drawing };
  }

  function handleDown(world) {
    if (!open) return false;
    if (!drawing) {
      const office = getOffice();
      // Rooms drawn later sit on top, so pick the last one under the pointer,
      // the same rule roomAt uses for where an avatar is standing.
      const hit = roomAt(office, world.x, world.y);
      selectedId = hit ? hit.id : null;
      onChange?.();
      return true;
    }
    dragStart = world;
    preview = { x: world.x, y: world.y, w: 0, h: 0 };
    onChange?.();
    return true;
  }

  function handleMove(world) {
    if (!open || !drawing || !dragStart) return;
    preview = {
      x: Math.min(dragStart.x, world.x),
      y: Math.min(dragStart.y, world.y),
      w: Math.abs(world.x - dragStart.x),
      h: Math.abs(world.y - dragStart.y),
    };
    onChange?.();
  }

  async function handleUp(world) {
    if (!open || !drawing || !dragStart) return;
    const rect = {
      x: Math.min(dragStart.x, world.x),
      y: Math.min(dragStart.y, world.y),
      w: Math.abs(world.x - dragStart.x),
      h: Math.abs(world.y - dragStart.y),
    };
    dragStart = null;
    preview = null;
    drawing = false;

    if (rect.w < MIN_SIZE || rect.h < MIN_SIZE) {
      onChange?.();
      return;
    }

    const office = getOffice();
    const room = {
      id: `room-${Date.now().toString(36)}`,
      name: `Room ${office.rooms.length + 1}`,
      type: 'office',
      x: Math.round(rect.x),
      y: Math.round(rect.y),
      w: Math.round(rect.w),
      h: Math.round(rect.h),
      doors: [{ side: 's', offset: Math.max(0, Math.round((rect.w - 100) / 2)), width: 100 }],
    };
    selectedId = room.id;
    await save({ ...office, rooms: [...office.rooms, room] });
    onChange?.();
  }

  async function renameRoom(roomId, name) {
    const office = getOffice();
    await save({
      ...office,
      rooms: office.rooms.map((room) => (room.id === roomId ? { ...room, name } : room)),
    });
  }

  async function setRoomType(roomId, type) {
    const office = getOffice();
    await save({
      ...office,
      rooms: office.rooms.map((room) => (room.id === roomId ? { ...room, type } : room)),
    });
  }

  async function setDoorSide(roomId, side) {
    const office = getOffice();
    await save({
      ...office,
      rooms: office.rooms.map((room) => {
        if (room.id !== roomId) return room;
        const door = room.doors?.[0] ?? { offset: 0, width: 100 };
        const along = side === 'n' || side === 's' ? room.w : room.h;
        return {
          ...room,
          doors: [{ side, width: door.width ?? 100, offset: Math.max(0, Math.round((along - (door.width ?? 100)) / 2)) }],
        };
      }),
    });
  }

  async function deleteRoom(roomId) {
    const office = getOffice();
    await save({ ...office, rooms: office.rooms.filter((room) => room.id !== roomId) });
  }

  function renderList(container, { onError } = {}) {
    const office = getOffice();
    container.innerHTML = '';
    for (const room of office.rooms) {
      const item = document.createElement('li');

      const name = document.createElement('input');
      name.value = room.name;
      name.maxLength = 40;
      name.setAttribute('aria-label', `Name of ${room.name}`);
      name.addEventListener('change', () => {
        renameRoom(room.id, name.value.trim() || room.name).catch((error) => onError?.(error.message));
      });

      const type = document.createElement('select');
      for (const value of ROOM_TYPES) {
        const option = document.createElement('option');
        option.value = value;
        option.textContent = value;
        option.selected = value === room.type;
        type.append(option);
      }
      type.addEventListener('change', () => {
        setRoomType(room.id, type.value).catch((error) => onError?.(error.message));
      });

      const door = document.createElement('select');
      for (const [value, label] of [['n', 'Door north'], ['s', 'Door south'], ['e', 'Door east'], ['w', 'Door west']]) {
        const option = document.createElement('option');
        option.value = value;
        option.textContent = label;
        option.selected = (room.doors?.[0]?.side ?? 's') === value;
        door.append(option);
      }
      door.addEventListener('change', () => {
        setDoorSide(room.id, door.value).catch((error) => onError?.(error.message));
      });

      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'ghost danger';
      remove.textContent = 'Remove';
      remove.addEventListener('click', () => {
        deleteRoom(room.id).catch((error) => onError?.(error.message));
      });

      const rowOne = document.createElement('div');
      rowOne.className = 'row';
      rowOne.append(name, type);

      const rowTwo = document.createElement('div');
      rowTwo.className = 'row';
      rowTwo.append(door, remove);

      item.append(rowOne, rowTwo);
      container.append(item);
    }
  }

  return {
    isOpen,
    setOpen,
    startDraw,
    scene,
    handleDown,
    handleMove,
    handleUp,
    renderList,
  };
}
