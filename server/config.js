import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(here, '..');

// STUN/TURN servers handed to the browser for WebRTC. Local development needs
// none (peers find each other on the same machine); a VPS behind NAT needs the
// bundled coturn.
export function parseIceServers(env = process.env) {
  const servers = [];
  const stunUrl = (env.STUN_URL ?? '').trim();
  if (stunUrl) servers.push({ urls: stunUrl });

  const turnUrls = (env.TURN_URL ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
  if (turnUrls.length > 0) {
    const entry = { urls: turnUrls.length === 1 ? turnUrls[0] : turnUrls };
    if (env.TURN_USERNAME) entry.username = env.TURN_USERNAME;
    if (env.TURN_PASSWORD) entry.credential = env.TURN_PASSWORD;
    servers.push(entry);
  }
  return servers;
}

export function loadConfig(env = process.env) {
  return {
    port: Number(env.PORT ?? 8080),
    host: env.HOST ?? '0.0.0.0',
    officeName: env.OFFICE_NAME ?? 'Acme Studio',
    ownerName: (env.OWNER_NAME ?? '').trim(),
    // New accounts need this code when it is set. Empty keeps sign-up open.
    inviteCode: (env.INVITE_CODE ?? '').trim(),
    // /metrics answers only with this token; empty turns the endpoint off.
    metricsToken: (env.METRICS_TOKEN ?? '').trim(),
    dataDir: env.DATA_DIR ? path.resolve(env.DATA_DIR) : path.join(ROOT, 'data'),
    publicDir: env.PUBLIC_DIR ? path.resolve(env.PUBLIC_DIR) : path.join(ROOT, 'public'),
    defaultLayoutPath: path.join(ROOT, 'office.json'),
    proximityRadius: Number(env.PROXIMITY_RADIUS ?? 130),
    tickMs: Number(env.TICK_MS ?? 80),
    maxStepPerMessage: 90,
    historyLimit: 200,
    // Chat history is written to DATA_DIR so a restart keeps conversations.
    // CHAT_HISTORY=off keeps it in memory only.
    persistChat: !['off', 'false', '0', 'no'].includes(String(env.CHAT_HISTORY ?? 'on').trim().toLowerCase()),
    iceServers: parseIceServers(env),
  };
}
