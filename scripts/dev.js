'use strict';

// Runs the asset watcher and the server (with restart-on-change) together.
const { spawn } = require('child_process');
const path = require('path');

const root = path.join(__dirname, '..');
const children = [
  spawn(process.execPath, ['scripts/build.js', '--watch'], { cwd: root, stdio: 'inherit' }),
  spawn(process.execPath, ['--watch', 'server.js'], { cwd: root, stdio: 'inherit' })
];
const stop = () => children.forEach((c) => c.kill());
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
children.forEach((c) => c.on('exit', stop));
