// Bundles the browser client into public/. No framework, no dev server needed:
// the output is plain files the Node server hands out.

import { build, context } from 'esbuild';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const publicDir = path.join(root, 'public');
const staticFiles = ['index.html', 'styles.css', 'favicon.svg'];
const watch = process.argv.includes('--watch');

async function copyStatic() {
  await fs.mkdir(publicDir, { recursive: true });
  for (const file of staticFiles) {
    await fs.copyFile(path.join(root, 'web', file), path.join(publicDir, file));
  }
}

const options = {
  entryPoints: [path.join(root, 'web', 'app.js')],
  bundle: true,
  format: 'esm',
  target: ['es2021'],
  outfile: path.join(publicDir, 'app.js'),
  sourcemap: watch,
  minify: !watch,
  logLevel: 'info',
};

await copyStatic();

if (watch) {
  const ctx = await context(options);
  await ctx.watch();
  for (const file of staticFiles) {
    const source = path.join(root, 'web', file);
    const target = path.join(publicDir, file);
    (await import('node:fs')).watch(source, () => {
      fs.copyFile(source, target).catch(() => {});
    });
  }
  console.log('Watching web/ for changes.');
} else {
  await build(options);
  console.log(`Built ${staticFiles.length + 1} files into public/`);
}
