# Roadmap

Voice and video shipped in v1. This is what comes next, and where each piece
plugs in.

## Next

1. **Screen sharing.** Add a `screen` track alongside the camera in
   `web/media.js` and a tile in `renderCall` in `web/app.js`. The transceiver
   pattern already there means no renegotiation.
2. **Spatial audio.** Volume by distance inside a room. The server already sends
   positions and proximity pairs; the client maps distance to a gain node in the
   audio path in `web/media.js`.
3. **An SFU for large rooms.** A mesh is right up to about eight people. Past
   that, `server/media.js` gains a third mode next to `video` and `audio`, and
   the client stops opening one connection per person.
4. **Desks in the floor plan editor.** Rooms can be drawn today; desks are in
   `office.json`. Same editor, one more shape.
5. **Chat history on disk.** Today it lives in memory and resets with the
   process. `server/chat.js` is the only place that would change.
6. **More than one process.** A shared presence store (Redis or similar) so the
   server can run as two instances behind a load balancer.

## Where voice and video plug in

- `server/media.js` — who is on a call, in which room, in which mode.
- `server/realtime.js` — relays `rtc:signal` between people on the same call.
- `web/media.js` — peer connections, tracks, mute and camera state.
- `web/app.js` — the join prompt, the tiles, the mute and leave buttons.

Anything new about media starts at one of those four and stays out of the rest.
