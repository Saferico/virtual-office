// Development runner: rebuild the client on change and restart the server on
// change, in one process tree.

import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function run(command, args, label) {
  const child = spawn(command, args, { cwd: root, stdio: 'inherit', env: process.env });
  child.on('exit', (code) => {
    if (code && code !== 0) console.error(`${label} exited with code ${code}`);
  });
  return child;
}

const children = [
  run(process.execPath, ['scripts/build.mjs', '--watch'], 'build'),
  run(process.execPath, ['--watch', 'server/index.js'], 'server'),
];

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    for (const child of children) child.kill();
    process.exit(0);
  });
}
