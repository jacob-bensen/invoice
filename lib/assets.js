'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const DIR = path.join(__dirname, '..', 'public', 'assets');
const cache = new Map();

// Returns the URL of a built asset with a content hash, so browsers can cache
// it forever and still pick up a new build immediately.
function assetUrl(name) {
  const dev = process.env.NODE_ENV !== 'production';
  if (!dev && cache.has(name)) return cache.get(name);
  let url = `/assets/${name}`;
  try {
    const hash = crypto.createHash('sha256').update(fs.readFileSync(path.join(DIR, name))).digest('hex');
    url += `?v=${hash.slice(0, 10)}`;
  } catch (_) { /* not built yet: the plain URL 404s, and the server warns at boot */ }
  cache.set(name, url);
  return url;
}

function assetsBuilt() {
  return fs.existsSync(path.join(DIR, 'app.css'));
}

module.exports = { assetUrl, assetsBuilt };
