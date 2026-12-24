// HTTP + WebSocket entry point. One process serves the static client, the small
// JSON API and the realtime socket, so a single small server runs the office.

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { loadConfig } from './config.js';
import { createStore, AuthError } from './store.js';
import { createRealtime } from './realtime.js';

const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.map': 'application/json; charset=utf-8',
};

const SESSION_TTL_MS = 1000 * 60 * 60 * 24 * 30;
const SESSION_SWEEP_MS = 1000 * 60 * 60;
const MAX_BODY_BYTES = 256 * 1024;

// Sent with every response. The client is one bundled script and one
// stylesheet from this origin, so a strict policy costs nothing and stops an
// injected script from running if a bug ever lets markup through.
const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-frame-options': 'DENY',
  'cross-origin-opener-policy': 'same-origin',
  'permissions-policy': 'camera=(self), microphone=(self), display-capture=(self), geolocation=()',
  'content-security-policy': [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self' data: blob:",
    "media-src 'self' blob:",
    "connect-src 'self' ws: wss:",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'self'",
  ].join('; '),
};

function json(res, status, body, extraHeaders = {}) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
    ...extraHeaders,
  });
  res.end(payload);
}

function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('base64url');
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new AuthError('Request body too large', 413));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new AuthError('Body must be JSON', 400));
      }
    });
    req.on('error', reject);
  });
}

function serveStatic(config, req, res, pathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    res.writeHead(400, { ...SECURITY_HEADERS, 'content-type': 'text/plain; charset=utf-8' });
    res.end('Bad request\n');
    return;
  }
  const relative = decoded === '/' ? 'index.html' : decoded.replace(/^\/+/, '');
  const root = path.resolve(config.publicDir);
  const target = path.resolve(root, relative);
  // A bare prefix check would also accept a sibling such as "public-old/".
  if (relative.includes('\0') || (target !== root && !target.startsWith(`${root}${path.sep}`))) {
    res.writeHead(403, { ...SECURITY_HEADERS, 'content-type': 'text/plain; charset=utf-8' });
    res.end('Forbidden\n');
    return;
  }
  fs.stat(target, (error, stats) => {
    if (error || !stats.isFile()) {
      if (relative === 'index.html') {
        res.writeHead(503, { ...SECURITY_HEADERS, 'content-type': 'text/plain; charset=utf-8' });
        res.end('The client has not been built yet. Run "npm run build" first.\n');
        return;
      }
      res.writeHead(404, { ...SECURITY_HEADERS, 'content-type': 'text/plain; charset=utf-8' });
      res.end('Not found\n');
      return;
    }
    const type = CONTENT_TYPES[path.extname(target)] ?? 'application/octet-stream';
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      'content-type': type,
      'content-length': stats.size,
      'cache-control': relative === 'index.html' ? 'no-store' : 'public, max-age=60',
    });
    fs.createReadStream(target).pipe(res);
  });
}

export function createApp({ config = loadConfig(), store = null, logger = console } = {}) {
  const dataStore = store ?? createStore({
    dataDir: config.dataDir,
    defaultLayoutPath: config.defaultLayoutPath,
    ownerName: config.ownerName,
    inviteCode: config.inviteCode,
  });

  // Keyed by a hash of the token. Saved to disk so a restart or a deploy does
  // not sign the whole office out.
  const sessions = new Map();
  for (const entry of dataStore.loadSessions?.() ?? []) {
    if (Date.now() - entry.createdAt <= SESSION_TTL_MS) {
      sessions.set(entry.hash, { userId: entry.userId, createdAt: entry.createdAt });
    }
  }

  let saveTimer = null;
  function persistSessions() {
    if (!dataStore.saveSessions) return;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(flushSessions, 250);
    saveTimer.unref?.();
  }

  function flushSessions() {
    clearTimeout(saveTimer);
    saveTimer = null;
    if (!dataStore.saveSessions) return;
    try {
      dataStore.saveSessions([...sessions.entries()].map(([hash, session]) => ({ hash, ...session })));
    } catch (error) {
      logger.warn?.('could not save sessions', error?.message);
    }
  }

  function issueToken(userId) {
    const token = crypto.randomBytes(24).toString('base64url');
    sessions.set(hashToken(token), { userId, createdAt: Date.now() });
    persistSessions();
    return token;
  }

  // The single place a token turns into a user, used by the HTTP API and the
  // WebSocket alike, so an expired session is refused on both.
  function userForToken(token) {
    if (!token) return null;
    const key = hashToken(token);
    const session = sessions.get(key);
    if (!session) return null;
    if (Date.now() - session.createdAt > SESSION_TTL_MS) {
      sessions.delete(key);
      persistSessions();
      return null;
    }
    return dataStore.getUser(session.userId);
  }

  function bearerToken(req) {
    const header = req.headers.authorization ?? '';
    return header.startsWith('Bearer ') ? header.slice(7) : '';
  }

  function sessionUser(req) {
    return userForToken(bearerToken(req));
  }

  function sweepSessions() {
    const now = Date.now();
    let removed = false;
    for (const [key, session] of sessions) {
      if (now - session.createdAt > SESSION_TTL_MS) {
        sessions.delete(key);
        removed = true;
      }
    }
    if (removed) persistSessions();
  }

  // Ends every sign-in a person has, used when the owner removes someone.
  function revokeUser(userId) {
    let removed = false;
    for (const [key, session] of sessions) {
      if (session.userId === userId) {
        sessions.delete(key);
        removed = true;
      }
    }
    if (removed) persistSessions();
  }

  const realtime = createRealtime({
    store: dataStore,
    config,
    authenticate: userForToken,
    revokeUser,
    officeName: config.officeName,
    logger,
  });
  let sweeper = null;

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    const { pathname } = url;

    try {
      // Prometheus text format, for whoever runs the server. Off unless
      // METRICS_TOKEN is set, and then only with that token.
      if (pathname === '/metrics') {
        const token = bearerToken(req);
        if (!config.metricsToken || !token || hashToken(token) !== hashToken(config.metricsToken)) {
          json(res, 404, { error: 'Unknown endpoint' });
          return;
        }
        const body = realtime.metrics({ sessions: sessions.size, users: dataStore.userCount?.() ?? 0 });
        res.writeHead(200, {
          ...SECURITY_HEADERS,
          'content-type': 'text/plain; version=0.0.4; charset=utf-8',
          'cache-control': 'no-store',
          'content-length': Buffer.byteLength(body),
        });
        res.end(body);
        return;
      }

      if (pathname === '/healthz') {
        json(res, 200, { ok: true, uptime: Math.round(process.uptime()), ...realtime.stats() });
        return;
      }

      if (pathname === '/api/office' && req.method === 'GET') {
        json(res, 200, {
          office: dataStore.getLayout(),
          officeName: config.officeName,
          inviteRequired: dataStore.inviteRequired?.() ?? false,
        });
        return;
      }

      if (pathname === '/api/office' && (req.method === 'PUT' || req.method === 'POST')) {
        const user = sessionUser(req);
        if (!user) {
          json(res, 401, { error: 'Sign in first' });
          return;
        }
        if (!dataStore.isOwner(user.id)) {
          json(res, 403, { error: 'Only the office owner can change the floor plan' });
          return;
        }
        const body = await readBody(req);
        const saved = dataStore.saveLayout(body.office ?? body);
        realtime.applyLayout(saved);
        json(res, 200, { office: saved });
        return;
      }

      if (pathname === '/api/session' && req.method === 'POST') {
        const body = await readBody(req);
        const user = await dataStore.signIn(body.name, body.password, body.invite);
        const token = issueToken(user.id);
        json(res, 200, { token, user, officeName: config.officeName });
        return;
      }

      if (pathname === '/api/session' && req.method === 'GET') {
        const user = sessionUser(req);
        if (!user) {
          json(res, 401, { error: 'Not signed in' });
          return;
        }
        json(res, 200, {
          user: dataStore.publicUser?.(user.id) ?? { id: user.id, name: user.name, color: user.color, isOwner: dataStore.isOwner(user.id) },
          officeName: config.officeName,
        });
        return;
      }

      if (pathname === '/api/session' && req.method === 'DELETE') {
        const token = bearerToken(req);
        if (token && sessions.delete(hashToken(token))) persistSessions();
        json(res, 200, { ok: true });
        return;
      }

      if (pathname.startsWith('/api/')) {
        json(res, 404, { error: 'Unknown endpoint' });
        return;
      }

      if (req.method !== 'GET' && req.method !== 'HEAD') {
        json(res, 405, { error: 'Method not allowed' });
        return;
      }

      serveStatic(config, req, res, pathname);
    } catch (error) {
      if (error instanceof AuthError) {
        const extra = error.status === 429 ? { 'retry-after': '15' } : {};
        json(res, error.status ?? 400, { error: error.message, errors: error.errors }, extra);
        return;
      }
      logger.error?.('request failed', error);
      json(res, 500, { error: 'Something went wrong' });
    }
  });

  realtime.attach(server);

  return {
    server,
    realtime,
    store: dataStore,
    sessions,
    async listen(port = config.port, host = config.host) {
      realtime.start();
      if (!sweeper) {
        sweeper = setInterval(sweepSessions, SESSION_SWEEP_MS);
        sweeper.unref?.();
      }
      await new Promise((resolve) => server.listen(port, host, resolve));
      return server.address();
    },
    async close() {
      clearInterval(sweeper);
      sweeper = null;
      if (saveTimer) flushSessions();
      realtime.stop();
      await new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    },
  };
}

const isMain = process.argv[1] && import.meta.url === `file://${path.resolve(process.argv[1])}`;
if (isMain) {
  const config = loadConfig();
  const app = createApp({ config });
  app.listen().then((address) => {
    const port = typeof address === 'object' && address ? address.port : config.port;
    console.log(`Virtual Office running at http://localhost:${port}`);
    if (config.iceServers.length === 0) {
      console.log('No STUN/TURN configured: calls work on a local network only. Set TURN_URL for a public server.');
    }
  });

  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => {
      app.close().finally(() => process.exit(0));
    });
  }
}
