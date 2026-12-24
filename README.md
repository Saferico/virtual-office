# Virtual Office

Turn your company into a virtual office in the browser. A 2D floor plan with
rooms, desks and a kitchen, an avatar for every person, live presence, chat that
opens when two people get close, and voice and video for the people in the same
room.

Self-hosted, one command, no paid services anywhere in the stack.

![Two people in the same room, video tiles live and the proximity chat open](docs/screenshot.png)

## What you get

- **A floor plan you draw.** Rooms, desks and common areas, laid out by the owner
  in the browser and saved on the server. New rooms take a drag.
- **Avatars that move.** WASD or arrow keys, or click anywhere to walk there.
  A click on another room finds the way through the doorways, and the route is
  drawn on the floor. Walls and doorways are real: the server checks every
  step, so nobody walks through a wall.
- **Private rooms.** Lock a meeting room or an office from inside: its doors
  close for everyone else (the server enforces it, so nobody walks through).
  Outsiders walk up and knock, anyone inside can let them in, and the room
  opens again once its people leave.
- **Zoom and a mini-map.** Wheel, pinch, the + and − buttons or the keys zoom
  the floor; the camera follows you and a mini-map shows where you are.
- **Your own desk.** Walk up to a free desk and claim it; it then shows your
  name, and "Go to my desk" walks you back to it from anywhere.
- **Profiles.** Pick your avatar colour and set a short status line ("In a
  meeting until 3") that everyone sees in the people list.
- **Away when idle.** After ten minutes without touching the office you show
  as away, and you are back the moment you move. Busy, or away on purpose,
  is never overridden, and nobody on a call goes away.
- **Find anyone in one click.** Click a name in the people list and you walk
  over to them; once you are close, the same click opens a direct chat.
- **Presence.** Who is online, which room they are in, and a status each person
  sets: available, busy or away.
- **Proximity chat.** Walk up to someone and a direct chat opens. Walk away and it
  closes, with the history kept. Plus a channel per room and one for the whole
  office, unread counts on each tab and in the browser tab's title. You see
  when someone is typing, `@Name` mentions are highlighted, and anyone can
  delete their own messages.
- **Desktop notifications** (opt in) for direct messages, mentions and knocks
  while the tab is in the background.
- **Owner tools.** The owner edits the floor plan, can delete any message,
  can remove someone from the office (which ends their sign-in), and can post
  an announcement banner that everyone sees, newcomers included.
- **Links in chat.** Web addresses become links that open in a new tab;
  message text is never treated as HTML.
- **Invite-only offices.** Set `INVITE_CODE` and new accounts need it.
- **Chat that survives a restart.** History is saved to `DATA_DIR`, and so are
  sign-ins, so a deploy does not log the office out or wipe the conversation.
- **Reactions.** 👋 👍 ❤️ 😂 🎉 👏 ☕ ❓ float over your avatar for everyone to see.
  Keys 1 to 8, or the bar at the top of the floor.
- **Voice and video in rooms.** Join the call in the room you are standing in.
  Mute, camera off and leaving really stop the streams (they stop the tracks, not
  just the tile).
- **Screen sharing.** Share a screen or a window into the room call. It takes the
  full width of the call panel; double-click any tile for full screen.
- **Spatial audio.** Inside a room call, people across the room sound quieter
  than the person next to you, the way a real room works. One switch turns it
  off.
- **Works without a camera.** Deny the permission and you are still an avatar in
  the room with text chat. The app never blocks on media.
- **Safe defaults.** Passwords are scrypt hashes, sessions are stored only as
  hashes, wrong passwords lock that one name for a short while, chat floods are
  slowed down, and every response carries a strict Content Security Policy.
- **One command.** `docker compose up --build`, and a documented path for a
  single small VPS.

## Quick start

```bash
git clone https://github.com/Saferico/virtual-office.git
cd virtual-office
docker compose up --build
```

Open <http://localhost:8080>, pick a name, and you are in the office. Open a
second browser window with another name to see two avatars.

Calls work out of the box on one machine. On a server, set `TURN_URL` (see
[Configuration](#configuration)) so audio and video can cross NAT.

### Without Docker

Needs Node.js 20 or newer.

```bash
npm install
npm run build
npm start
```

`npm run dev` rebuilds the client and restarts the server as you edit.

### Try the whole thing in one minute

1. Open two browser windows at <http://localhost:8080> and sign in as two names.
2. Walk both avatars into the same room (click the floor, or use the keys).
3. The **Nearby** chat tab opens between them. Say hello.
4. Click **Join with camera** in either window. The call bar appears with a tile
   per person in the room.

## How calls work, and the ceiling

Each room call is a WebRTC mesh: every participant holds one peer connection per
other participant. The server keeps the roster, decides the mode and relays
signalling. Media never touches the server.

- **Up to 8 people in a room: video.** Everyone sends audio and video.
- **Above 8: audio only.** The server switches the room to audio, everyone's
  camera track stops, and the UI says so.
- **Calls are scoped to a room.** You only connect to people standing in the same
  room, and walking out of the room ends your call.
- **coturn is included** in `docker-compose.yml` for NAT traversal on a normal
  VPS. Point `TURN_URL` at your server to use it.

A mesh is the right shape for a company of tens in rooms of a handful. A room of
thirty on one call would need an SFU, which is on the roadmap.

## Configuration

Everything is an environment variable, read at start up.

| Variable | Default | What it does |
| --- | --- | --- |
| `PORT` | `8080` | Port the app listens on. |
| `OFFICE_NAME` | `Acme Studio` | Name in the top bar. |
| `OWNER_NAME` | empty | The person with this name owns the floor plan. Empty means the first person to sign in owns it. |
| `DATA_DIR` | `./data` | Where accounts and the saved floor plan are written. |
| `PROXIMITY_RADIUS` | `130` | How close two avatars must be, in floor pixels, before chat opens. |
| `TURN_URL` | empty | Your TURN server, e.g. `turn:office.example.com:3478`. Needed for calls between networks. |
| `TURN_USERNAME` | `office` | TURN username; must match the coturn service. |
| `TURN_PASSWORD` | `change-this-turn-password` | TURN password. **Change it before deploying.** |
| `STUN_URL` | empty | Optional extra STUN server. |
| `CHAT_HISTORY` | `on` | `off` keeps chat in memory only, so a restart clears it. |
| `INVITE_CODE` | empty | When set, a new account needs this code. The very first account and the `OWNER_NAME` account never do. |
| `METRICS_TOKEN` | empty | When set, `/metrics` serves Prometheus metrics to requests with `Authorization: Bearer <token>`. Empty turns it off. |

Accounts are a name and an optional password. No email, no OAuth, no invites: a
team can try it in a minute. Passwords are stored as scrypt hashes in
`data/users.json`.

## Architecture

```
browser ──HTTP──▶ Node server ──▶ data/users.json, data/office.json
   │                  │
   └──WebSocket───────┘  presence, movement, chat, call roster, WebRTC signalling
   │
   └──WebRTC (peer to peer, DTLS-SRTP) ── another browser in the same room
```

- **One process.** `server/index.js` serves the static client, a small JSON API
  and the WebSocket on the same port. No database, no queue, no sidecar.
- **Shared movement rules.** `shared/collision.js` builds walls from the room
  rectangles (doorways are gaps in the wall) and resolves a step. The browser uses
  it to predict, the server uses it to accept or reject, so the two cannot
  disagree about where a wall is.
- **Pure presence logic.** `server/presence.js` is plain data in, plain values
  out: join, leave, status, position, who is near whom. That is why the room and
  proximity rules are unit-testable without a socket.
- **Thin realtime layer.** `server/realtime.js` owns sockets, broadcasts position
  deltas at 12 Hz, tells only the people whose neighbours changed, and enforces
  the chat channel rules (a direct message needs both people close; a room
  channel needs you in that room).
- **Calls.** `server/media.js` keeps the roster and the video ceiling;
  `web/media.js` builds the mesh. Transceivers are created up front, so mute,
  camera off and an audio-only room never need a renegotiation.
- **State on disk** is four JSON files: accounts, the floor plan, sessions
  (stored as SHA-256 hashes of the tokens) and chat history (the last 200
  messages per channel, direct messages included; set `CHAT_HISTORY=off` to
  keep chat in memory). Restarting the server keeps all of it.
- **Route finding.** `shared/pathfind.js` runs A* over a 20 px grid of the floor
  plan, then straightens the route. Every leg is checked against the same walls
  the server enforces, and a test walks two hundred random routes to prove it.

Files worth knowing:

```
office.json          the default floor plan (rooms, desks, props, doorways)
shared/              geometry, collision, layout validation, channel ids
server/              http + api, websocket, presence, chat rules, media roster
web/                 canvas renderer, chat and call UI, WebRTC mesh
test/                unit tests and end-to-end socket tests
scripts/screenshot.mjs  real-browser proof: two participants, video, chat
```

### Testing

```bash
npm test     # node:test: collision, presence, chat rules, media roster, accounts, floor plans, sockets
npm run lint # eslint
npm run check   # lint, tests and a build
```

`npm run screenshot` is the honest one: it starts a real server, drives two real
Chrome profiles with fake camera and microphone devices, walks both avatars into
a room, checks that the proximity chat opens, that a call connects with video
flowing both ways, that muting and camera off actually stop the media (measured
in bytes at the other peer), that leaving releases the devices, and that a third
person who denies camera and microphone still works. It writes the screenshot
above.

### Deploying to one small server

See [docs/DEPLOY.md](docs/DEPLOY.md) for a copy-paste path: a VPS, Docker
Compose, Caddy for TLS, coturn with the right ports open, and the environment
variables to set. A 2 vCPU / 2 GB server handles a normal company; the load is
presence messages and signalling, because media goes peer to peer.

## Roadmap

Voice, video, screen sharing, spatial audio and saved chat history are in.
Next, in rough order:

- **An SFU for large rooms.** Above roughly eight people a mesh stops making
  sense. `server/media.js` is where the mode decision lives, so an SFU becomes a
  second mode next to `video` and `audio`.
- **A persistent floor plan editor with desks**, not just rooms.
- **Multiple office instances behind one presence store**, so the server stops
  being a single process.

Where voice and video plug in, precisely:

1. `server/media.js` decides who is on a call and in which mode.
2. `server/realtime.js` relays `rtc:signal` between people on the same call.
3. `web/media.js` owns the peer connections, tracks and mute state.
4. `web/app.js` (`renderCall`, `maybeShowJoinBar`) owns the tiles and the join
   prompt.

Screen sharing lives in step 3 (it replaces the camera track on the same
sender); adding an SFU replaces step 3 and adds a mode in step 1.

## Contributing

Issues and pull requests are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) for
how to run the project, the checks a pull request must pass, and the house style.

## License

MIT. See [LICENSE](LICENSE).
