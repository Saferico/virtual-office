# Architecture

The office is one Node process and a handful of browser tabs. This document
explains the moving parts and why they are shaped this way.

## Process map

```
                    ┌──────────────────────────────┐
  GET /  ──────────▶│ static files from public/    │
  POST /api/session │ accounts (scrypt), sessions  │──▶ data/users.json
  GET  /api/office  │ floor plan                   │──▶ data/office.json
  PUT  /api/office  │ owner only, validated        │
  GET  /healthz     │ liveness + counters          │
                    └──────────────────────────────┘
  WS /ws?token=…  ──▶ server/realtime.js
                        ├── server/presence.js   who is where, who is near
                        ├── server/chat.js       channel rules + history
                        └── server/media.js      call roster, video ceiling
  WebRTC ──────────▶ another browser in the same room (never the server)
```

## Movement

The floor plan is a list of rectangles with doorways. `shared/collision.js`
turns each rectangle into wall segments, cutting a gap wherever a door is
declared, and answers two questions:

- `isBlocked(walls, from, to)` — would this step cross a wall?
- `resolveMove(layout, walls, from, to)` — the position the step is allowed to
  reach, sliding along whichever axis stays clear.

The browser runs `resolveMove` every frame to move smoothly. The server runs the
same function on every `move` message, caps a single message to 90 pixels so a
client cannot teleport, and sends a `correct` message when it disagrees. One
implementation, two users of it, no drift.

## Presence

`server/presence.js` holds a `Map` of avatars: id, name, colour, status, position
and room. It exposes pure functions: `addUser`, `setPosition`, `setStatus`,
`nearbyIds`, `proximityPairs`, `snapshot`. No sockets, no timers, no I/O, which
is why the room and proximity rules are covered by unit tests.

`server/realtime.js` is the only place that knows about sockets. It:

- authenticates the socket from the session token,
- broadcasts position deltas every 80 ms (only for avatars that moved),
- recomputes proximity on the same tick and messages only the people whose
  neighbours changed,
- broadcasts the avatar list when someone joins, leaves, changes status or
  changes room.

## Chat

Channel ids are shared (`shared/channels.js`):

- `office` — everyone,
- `room:<id>` — everyone standing in that room,
- `dm:<a>|<b>` — a direct message, sorted so both sides compute the same id.

`server/chat.js` decides whether a client may post to a channel: a room channel
needs you in that room, a direct message needs the two people within the
proximity radius. History lives in memory, capped at 200 messages per channel.

## Calls

`server/media.js` keeps, per room, the set of people on the call. It computes the
mode from the size of that set: video up to eight, audio above. It never touches
media.

`server/realtime.js` relays `rtc:signal` messages, but only between two people on
the same call, and hangs up anyone who walks out of the room.

`web/media.js` builds a full mesh: one `RTCPeerConnection` per other person in
the room. Each connection gets an audio and a video transceiver up front and
local tracks are mapped onto them with `replaceTrack`. That choice is what makes
mute, camera off and an audio-only room cheap: the transceiver stays, the track
comes and goes, and nothing needs renegotiating.

Signalling glare is avoided by a rule both sides can compute: the participant
with the lower id makes the offer.

## What is deliberately not here

- No database. Two JSON files, written atomically.
- No framework, no bundler beyond one esbuild call, no CSS framework.
- No accounts system beyond a name and an optional password.
- No external API calls at runtime. The only outbound thing in the stack is your
  own TURN server.
