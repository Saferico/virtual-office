// Canvas renderer. Everything is drawn in screen space so labels and avatars
// stay legible at any window size, while positions stay in world units.

import { roomWalls, AVATAR_RADIUS } from '../shared/collision.js';
import { doorWalls } from '../shared/locks.js';

export const MIN_ZOOM = 1;
export const MAX_ZOOM = 4;

const ROOM_STYLE = {
  open: { fill: '#16223a', edge: '#2c4166' },
  office: { fill: '#172a2c', edge: '#2b5355' },
  meeting: { fill: '#241f38', edge: '#443a6b' },
  kitchen: { fill: '#2a2320', edge: '#5a463a' },
  lobby: { fill: '#1b2438', edge: '#33456b' },
  lounge: { fill: '#251f2e', edge: '#4a3a5c' },
  other: { fill: '#1a2133', edge: '#2e3a54' },
};

const STATUS_COLOR = { available: '#3ecf8e', busy: '#f6709b', away: '#ffd166' };

export function createRenderer(canvas) {
  const ctx = canvas.getContext('2d');
  const view = { scale: 1, offsetX: 0, offsetY: 0, width: 0, height: 0, zoom: 1 };

  function resize() {
    const rect = canvas.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.max(1, Math.round(rect.width * dpr));
    canvas.height = Math.max(1, Math.round(rect.height * dpr));
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    view.width = rect.width;
    view.height = rect.height;
  }

  // At zoom 1 the whole office fits. Zoomed in, the camera centres on the
  // focus (your avatar) but never scrolls past the edge of the floor.
  function fit(office, focus) {
    const padding = 24;
    const base = Math.min(
      (view.width - padding * 2) / office.width,
      (view.height - padding * 2) / office.height,
    );
    view.scale = Math.max(0.15, base) * view.zoom;
    const axis = (size, worldSize, centre) => {
      const span = worldSize * view.scale;
      if (span <= size - padding * 2 || !Number.isFinite(centre)) return (size - span) / 2;
      const offset = size / 2 - centre * view.scale;
      return Math.min(padding, Math.max(size - span - padding, offset));
    };
    view.offsetX = axis(view.width, office.width, focus?.x);
    view.offsetY = axis(view.height, office.height, focus?.y);
  }

  function setZoom(value) {
    view.zoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Number(value) || 1));
    return view.zoom;
  }

  function zoomBy(factor) {
    return setZoom(view.zoom * factor);
  }

  const px = (x) => view.offsetX + x * view.scale;
  const py = (y) => view.offsetY + y * view.scale;
  const s = (value) => value * view.scale;

  function screenToWorld(clientX, clientY) {
    const rect = canvas.getBoundingClientRect();
    return {
      x: (clientX - rect.left - view.offsetX) / view.scale,
      y: (clientY - rect.top - view.offsetY) / view.scale,
    };
  }

  function roundedRect(x, y, w, h, r) {
    const radius = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + radius, y);
    ctx.arcTo(x + w, y, x + w, y + h, radius);
    ctx.arcTo(x + w, y + h, x, y + h, radius);
    ctx.arcTo(x, y + h, x, y, radius);
    ctx.arcTo(x, y, x + w, y, radius);
    ctx.closePath();
  }

  function drawFloor(office) {
    ctx.fillStyle = '#080c15';
    ctx.fillRect(0, 0, view.width, view.height);

    ctx.fillStyle = '#0d1421';
    ctx.fillRect(px(0), py(0), s(office.width), s(office.height));

    ctx.strokeStyle = 'rgba(120, 150, 200, 0.07)';
    ctx.lineWidth = 1;
    const step = 80;
    for (let x = step; x < office.width; x += step) {
      ctx.beginPath();
      ctx.moveTo(px(x), py(0));
      ctx.lineTo(px(x), py(office.height));
      ctx.stroke();
    }
    for (let y = step; y < office.height; y += step) {
      ctx.beginPath();
      ctx.moveTo(px(0), py(y));
      ctx.lineTo(px(office.width), py(y));
      ctx.stroke();
    }
  }

  function drawRooms(office) {
    for (const room of office.rooms) {
      const style = ROOM_STYLE[room.type] ?? ROOM_STYLE.other;
      ctx.fillStyle = style.fill;
      roundedRect(px(room.x), py(room.y), s(room.w), s(room.h), 10);
      ctx.fill();
    }
  }

  function drawProps(office, desks, selfId) {
    for (const desk of office.desks) {
      const claim = desks?.[desk.id];
      ctx.fillStyle = claim?.userId === selfId ? '#2a3d63' : '#22304a';
      ctx.strokeStyle = claim?.userId === selfId ? '#4f7cff' : claim ? '#3e5580' : '#33456b';
      ctx.lineWidth = 1;
      roundedRect(px(desk.x), py(desk.y), s(desk.w), s(desk.h), 5);
      ctx.fill();
      ctx.stroke();
    }

    for (const prop of office.props) {
      if (prop.kind === 'plant') {
        ctx.fillStyle = '#2f6b4a';
        ctx.beginPath();
        ctx.arc(px(prop.x + prop.w / 2), py(prop.y + prop.h / 2), Math.max(4, s(prop.w / 2)), 0, Math.PI * 2);
        ctx.fill();
        continue;
      }
      const color =
        prop.kind === 'sofa' ? '#3a2f47' : prop.kind === 'whiteboard' ? '#4a5a7a' : prop.kind === 'table' ? '#2b3a55' : '#333f57';
      ctx.fillStyle = color;
      roundedRect(px(prop.x), py(prop.y), s(prop.w), s(prop.h), prop.kind === 'sofa' ? 12 : 6);
      ctx.fill();
    }
  }

  function drawWalls(office) {
    ctx.lineCap = 'round';
    for (const room of office.rooms) {
      const style = ROOM_STYLE[room.type] ?? ROOM_STYLE.other;
      ctx.strokeStyle = style.edge;
      ctx.lineWidth = Math.max(2, s(4));
      for (const wall of roomWalls(room)) {
        ctx.beginPath();
        ctx.moveTo(px(wall.x1), py(wall.y1));
        ctx.lineTo(px(wall.x2), py(wall.y2));
        ctx.stroke();
      }
    }
  }

  // A locked room's doorways are drawn shut, in red.
  function drawLocks(office, locks) {
    if (!locks || locks.length === 0) return;
    ctx.save();
    ctx.lineCap = 'round';
    ctx.strokeStyle = 'rgba(246, 112, 155, 0.85)';
    ctx.lineWidth = Math.max(2, s(4));
    ctx.setLineDash([6, 5]);
    for (const lock of locks) {
      const room = office.rooms.find((candidate) => candidate.id === lock.roomId);
      if (!room) continue;
      for (const wall of doorWalls(room)) {
        ctx.beginPath();
        ctx.moveTo(px(wall.x1), py(wall.y1));
        ctx.lineTo(px(wall.x2), py(wall.y2));
        ctx.stroke();
      }
    }
    ctx.restore();
  }

  function drawRoomLabels(office, locks, desks) {
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const locked = new Set((locks ?? []).map((lock) => lock.roomId));
    for (const room of office.rooms) {
      const cx = px(room.x + room.w / 2);
      const cy = py(room.y) + 14;
      ctx.font = '600 11px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
      ctx.fillStyle = locked.has(room.id) ? 'rgba(246, 112, 155, 0.95)' : 'rgba(200, 214, 238, 0.78)';
      ctx.fillText(locked.has(room.id) ? `🔒 ${room.name}` : room.name, cx, cy);
    }
    ctx.font = '9px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
    ctx.fillStyle = 'rgba(160, 176, 205, 0.45)';
    // A claimed desk shows whose it is.
    for (const desk of office.desks) {
      const claim = desks?.[desk.id];
      const label = claim ? claim.name : desk.label;
      if (!label) continue;
      ctx.fillStyle = claim ? 'rgba(200, 214, 238, 0.8)' : 'rgba(160, 176, 205, 0.45)';
      ctx.fillText(label, px(desk.x + desk.w / 2), py(desk.y + desk.h / 2));
    }
  }

  function drawNearLinks(avatars, near, selfId) {
    if (!near || near.length === 0) return;
    const me = avatars.get(selfId);
    if (!me) return;
    ctx.save();
    ctx.setLineDash([4, 5]);
    ctx.strokeStyle = 'rgba(62, 207, 142, 0.35)';
    ctx.lineWidth = 1.5;
    for (const peerId of near) {
      const peer = avatars.get(peerId);
      if (!peer) continue;
      ctx.beginPath();
      ctx.moveTo(px(me.x), py(me.y));
      ctx.lineTo(px(peer.x), py(peer.y));
      ctx.stroke();
    }
    ctx.restore();
  }

  function drawAvatar(avatar, { selfId, callRoomPeers, proximityRadius }) {
    const cx = px(avatar.x);
    const cy = py(avatar.y);
    const radius = Math.max(9, s(AVATAR_RADIUS));

    if (callRoomPeers?.has(avatar.id)) {
      ctx.beginPath();
      ctx.arc(cx, cy, radius + 5, 0, Math.PI * 2);
      ctx.strokeStyle = 'rgba(62, 207, 142, 0.55)';
      ctx.lineWidth = 2;
      ctx.stroke();
    }

    ctx.beginPath();
    ctx.arc(cx, cy, radius, 0, Math.PI * 2);
    ctx.fillStyle = avatar.color;
    ctx.fill();
    if (avatar.id === selfId) {
      ctx.lineWidth = 2.5;
      ctx.strokeStyle = '#ffffff';
      ctx.stroke();
    } else {
      ctx.lineWidth = 1.5;
      ctx.strokeStyle = 'rgba(8, 12, 21, 0.65)';
      ctx.stroke();
    }

    ctx.beginPath();
    ctx.arc(cx + radius * 0.72, cy - radius * 0.72, Math.max(3, radius * 0.32), 0, Math.PI * 2);
    ctx.fillStyle = STATUS_COLOR[avatar.status] ?? STATUS_COLOR.available;
    ctx.fill();
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = '#080c15';
    ctx.stroke();

    ctx.font = '600 10px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const label = avatar.id === selfId ? `${avatar.name} (you)` : avatar.name;
    const textWidth = ctx.measureText(label).width;
    const pillW = textWidth + 14;
    const pillH = 16;
    const pillX = cx - pillW / 2;
    const pillY = cy + radius + 5;
    ctx.fillStyle = 'rgba(8, 12, 21, 0.78)';
    roundedRect(pillX, pillY, pillW, pillH, 8);
    ctx.fill();
    ctx.fillStyle = avatar.id === selfId ? '#ffffff' : 'rgba(220, 230, 245, 0.9)';
    ctx.fillText(label, cx, pillY + pillH / 2 + 0.5);

    if (proximityRadius) {
      // Faint earshot ring so the proximity rule is visible, not a surprise.
      if (avatar.id === selfId) {
        ctx.beginPath();
        ctx.arc(cx, cy, s(proximityRadius), 0, Math.PI * 2);
        ctx.strokeStyle = 'rgba(62, 207, 142, 0.12)';
        ctx.lineWidth = 1;
        ctx.stroke();
      }
    }
  }

  // The route ahead, so a click on a far room shows the way the avatar will go.
  function drawPath(from, path) {
    if (!from || !path || path.length < 2) return;
    ctx.save();
    ctx.setLineDash([3, 6]);
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.22)';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(px(from.x), py(from.y));
    for (const point of path) ctx.lineTo(px(point.x), py(point.y));
    ctx.stroke();
    ctx.restore();
  }

  // An emoji that floats up and fades over the avatar that sent it.
  function drawReaction(avatar, reaction) {
    if (!reaction) return;
    const radius = Math.max(9, s(AVATAR_RADIUS));
    const rise = reaction.progress * 14;
    const fadeIn = Math.min(1, reaction.progress / 0.08);
    const fadeOut = reaction.progress > 0.8 ? (1 - reaction.progress) / 0.2 : 1;
    ctx.save();
    ctx.globalAlpha = Math.max(0, Math.min(fadeIn, fadeOut));
    const x = px(avatar.x);
    const y = py(avatar.y) - radius - 16 - rise;
    ctx.fillStyle = 'rgba(8, 12, 21, 0.82)';
    ctx.beginPath();
    ctx.arc(x, y, 15, 0, Math.PI * 2);
    ctx.fill();
    ctx.font = '18px "Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji", sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(reaction.emoji, x, y + 1);
    ctx.restore();
  }

  function drawTarget(target) {
    if (!target) return;
    const x = px(target.x);
    const y = py(target.y);
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.45)';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.arc(x, y, 7, 0, Math.PI * 2);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(x - 10, y);
    ctx.lineTo(x + 10, y);
    ctx.moveTo(x, y - 10);
    ctx.lineTo(x, y + 10);
    ctx.stroke();
  }

  function drawEditor(office, { preview, selectedId, drawing }) {
    if (preview) {
      ctx.fillStyle = 'rgba(79, 124, 255, 0.16)';
      ctx.strokeStyle = 'rgba(79, 124, 255, 0.75)';
      ctx.lineWidth = 1.5;
      ctx.setLineDash([6, 4]);
      roundedRect(px(preview.x), py(preview.y), s(preview.w), s(preview.h), 8);
      ctx.fill();
      ctx.stroke();
      ctx.setLineDash([]);
    }
    if (selectedId) {
      const room = office.rooms.find((candidate) => candidate.id === selectedId);
      if (room) {
        ctx.strokeStyle = 'rgba(79, 124, 255, 0.9)';
        ctx.lineWidth = 2;
        roundedRect(px(room.x) - 2, py(room.y) - 2, s(room.w) + 4, s(room.h) + 4, 12);
        ctx.stroke();
      }
    }
    if (drawing) {
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.25)';
      ctx.lineWidth = 1;
      ctx.strokeRect(px(0), py(0), s(office.width), s(office.height));
    }
  }

  // Zoomed in, a small overview in the corner shows where you are.
  function drawMinimap(office, avatars, selfId, locks) {
    if (view.zoom <= 1.01) return;
    const width = Math.min(180, view.width * 0.3);
    const scale = width / office.width;
    const height = office.height * scale;
    const left = view.width - width - 14;
    const top = view.height - height - 14;
    ctx.save();
    ctx.fillStyle = 'rgba(8, 12, 21, 0.86)';
    ctx.strokeStyle = 'rgba(120, 150, 200, 0.35)';
    ctx.lineWidth = 1;
    roundedRect(left - 4, top - 4, width + 8, height + 8, 8);
    ctx.fill();
    ctx.stroke();
    const locked = new Set((locks ?? []).map((lock) => lock.roomId));
    for (const room of office.rooms) {
      ctx.fillStyle = locked.has(room.id) ? 'rgba(246, 112, 155, 0.35)' : 'rgba(79, 124, 255, 0.22)';
      ctx.fillRect(left + room.x * scale, top + room.y * scale, room.w * scale, room.h * scale);
    }
    for (const avatar of avatars.values()) {
      ctx.fillStyle = avatar.id === selfId ? '#ffffff' : avatar.color;
      ctx.beginPath();
      ctx.arc(left + avatar.x * scale, top + avatar.y * scale, avatar.id === selfId ? 3 : 2.2, 0, Math.PI * 2);
      ctx.fill();
    }
    // The part of the floor on screen right now.
    const viewX = (-view.offsetX / view.scale) * scale;
    const viewY = (-view.offsetY / view.scale) * scale;
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.7)';
    ctx.strokeRect(
      left + Math.max(0, viewX),
      top + Math.max(0, viewY),
      Math.min(width, (view.width / view.scale) * scale),
      Math.min(height, (view.height / view.scale) * scale),
    );
    ctx.restore();
  }

  function draw(scene) {
    const { office, avatars, selfId, near, target, path, reactions, locks, desks, callPeers, proximityRadius, editor } = scene;
    resizeIfNeeded();
    fit(office, avatars.get(selfId));
    drawFloor(office);
    drawRooms(office);
    drawProps(office, desks, selfId);
    drawEditor(office, editor ?? {});
    drawWalls(office);
    drawLocks(office, locks);
    drawRoomLabels(office, locks, desks);
    drawNearLinks(avatars, near, selfId);
    drawPath(avatars.get(selfId), path);
    drawTarget(target);

    const list = [...avatars.values()].sort((a, b) => (a.id === selfId ? 1 : b.id === selfId ? -1 : a.y - b.y));
    for (const avatar of list) {
      drawAvatar(avatar, { selfId, callRoomPeers: callPeers, proximityRadius });
    }
    for (const avatar of list) drawReaction(avatar, reactions?.get(avatar.id));
    drawMinimap(office, avatars, selfId, locks);
  }

  let lastWidth = 0;
  let lastHeight = 0;
  function resizeIfNeeded() {
    const rect = canvas.getBoundingClientRect();
    if (rect.width !== lastWidth || rect.height !== lastHeight) {
      lastWidth = rect.width;
      lastHeight = rect.height;
      resize();
    }
  }

  resize();
  return { draw, screenToWorld, view, setZoom, zoomBy };
}
