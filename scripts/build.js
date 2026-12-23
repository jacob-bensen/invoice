'use strict';

/*
 * Builds the front-end assets into public/assets/. Everything the browser
 * loads is served from our own origin — no CDN scripts, no runtime CSS
 * compiler.
 *
 *   node scripts/build.js           one-off production build
 *   node scripts/build.js --watch   rebuild CSS on change
 */

const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const esbuild = require('esbuild');

const root = path.join(__dirname, '..');
const out = path.join(root, 'public', 'assets');
const watch = process.argv.includes('--watch');

fs.mkdirSync(out, { recursive: true });

const copies = [
  ['node_modules/alpinejs/dist/cdn.min.js', 'alpine.js'],
  ['node_modules/@fontsource-variable/geist/files/geist-latin-wght-normal.woff2', 'geist.woff2'],
  ['node_modules/@fontsource-variable/geist/files/geist-latin-ext-wght-normal.woff2', 'geist-ext.woff2']
];
for (const [from, to] of copies) {
  fs.copyFileSync(path.join(root, from), path.join(out, to));
}

esbuild.buildSync({
  absWorkingDir: root,
  entryPoints: ['assets/app.js'],
  outfile: path.join(out, 'app.js'),
  minify: true,
  target: 'es2020'
});
esbuild.buildSync({
  absWorkingDir: root,
  entryPoints: [require.resolve('qrcode/lib/browser.js')],
  outfile: path.join(out, 'qrcode.js'),
  bundle: true,
  minify: true,
  format: 'iife',
  globalName: 'QRCode',
  target: 'es2020'
});

const cli = path.join(root, 'node_modules', '@tailwindcss', 'cli', 'dist', 'index.mjs');
const args = [cli, '-i', 'assets/app.css', '-o', 'public/assets/app.css', '--minify'];
if (watch) {
  spawn(process.execPath, [...args, '--watch=always'], { cwd: root, stdio: 'inherit' });
} else {
  const r = spawnSync(process.execPath, args, { cwd: root, stdio: 'inherit' });
  process.exit(r.status === null ? 1 : r.status);
}
