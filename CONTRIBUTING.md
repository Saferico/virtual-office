# Contributing

Thanks for taking a look. This is a small, deliberately boring codebase: plain
JavaScript modules, no framework, no build step beyond one esbuild bundle.

## Getting set up

```bash
npm install
npm run build
npm run dev     # rebuilds the client and restarts the server on change
```

Open <http://localhost:8080>. Two browser windows with different names is the
fastest way to see presence, proximity chat and a call.

## Before you open a pull request

```bash
npm run check   # lint, tests and a build
```

That is exactly what CI runs. If you changed anything about calls, also run:

```bash
npm run screenshot
```

It drives a real browser with fake camera and microphone devices and proves the
media path end to end. If it fails, the media path is broken even if the unit
tests pass.

## What a good change looks like

- **Keep the rules shared.** Movement rules live in `shared/`, used by both the
  browser and the server. If you change how walls or doorways work, change them
  once, and add a test.
- **Keep presence pure.** `server/presence.js` and `server/media.js` take data and
  return data. Sockets and DOM live elsewhere. That is what makes the room and
  proximity rules testable.
- **Prove media changes with media.** Hiding a tile is not muting. If a change
  touches tracks, check the byte counters the way `scripts/screenshot.mjs` does.
- **No paid services, no external APIs.** The stack has to stay runnable by
  anyone on a small server, offline apart from your own TURN server.
- **No frameworks.** Vanilla modules and canvas are a feature: a stranger can read
  the whole client in an afternoon.

## Style

- ES modules, two-space indent, single quotes, semicolons.
- Name things after what they are in the office: `room`, `avatar`, `proximity`,
  `call`, `roster`.
- Comments explain why, not what. If a rule is surprising (a direct message needs
  both people close; the video ceiling is eight), say so where it lives.
- `npm run lint` must pass. It is eslint's recommended set plus `eqeqeq` and
  `prefer-const`.

## Reporting a bug

Say what you did, what you expected, and what happened. If it is about calls, say
which browsers and whether a TURN server was configured, because "video does not
connect" is usually a network path problem rather than a code problem.
