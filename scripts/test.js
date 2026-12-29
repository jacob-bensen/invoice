'use strict';

/*
 * Runs every tests/*.test.js in its own process, a few at a time.
 *   npm test                 all files
 *   npm test -- billing csrf only files whose name contains a given word
 */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const root = path.join(__dirname, '..');
const filters = process.argv.slice(2);
const files = fs.readdirSync(path.join(root, 'tests'))
  .filter((f) => f.endsWith('.test.js'))
  .filter((f) => !filters.length || filters.some((w) => f.includes(w)))
  .sort();

if (!files.length) {
  console.error('No test files match.');
  process.exit(1);
}

// Settings from the developer's shell must not change what is tested.
const env = { ...process.env, NODE_ENV: 'test' };
for (const name of Object.keys(env)) {
  if (/^(APP_URL$|OPERATOR_EMAIL$|EMAIL_FROM$|RESEND_|STRIPE_)/.test(name)) delete env[name];
}

const started = Date.now();
const failed = [];
let next = 0;

function run(file) {
  return new Promise((resolve) => {
    let output = '';
    const child = spawn(process.execPath, [path.join('tests', file)], {
      cwd: root,
      env
    });
    child.stdout.on('data', (d) => { output += d; });
    child.stderr.on('data', (d) => { output += d; });
    child.on('close', (code) => {
      if (code === 0) {
        console.log(`ok    ${file}`);
      } else {
        failed.push(file);
        console.log(`FAIL  ${file}\n${output}`);
      }
      resolve();
    });
  });
}

async function worker() {
  while (next < files.length) await run(files[next++]);
}

const workers = Math.max(2, Math.min(os.availableParallelism(), 8));
Promise.all(Array.from({ length: workers }, worker)).then(() => {
  const secs = ((Date.now() - started) / 1000).toFixed(1);
  console.log(`\n${files.length - failed.length}/${files.length} test files passed in ${secs}s`);
  if (failed.length) {
    console.log('Failed: ' + failed.join(', '));
    process.exit(1);
  }
});
