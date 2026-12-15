'use strict';

// Creates .env with a fresh random AUTH_SECRET. Never prints the secret.
// Usage: node scripts/init-env.js [--force]
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const root = path.resolve(__dirname, '..');
const envPath = path.join(root, '.env');
const force = process.argv.indexOf('--force') !== -1;

if (fs.existsSync(envPath) && !force) {
  console.log('.env already exists; leaving it untouched (use --force to regenerate).');
  process.exit(0);
}

const secret = crypto.randomBytes(32).toString('hex');
const lines = [
  'PORT=8080',
  'HOST=0.0.0.0',
  'AUTH_SECRET=' + secret,
  'TOKEN_TTL_SECONDS=1800',
  'DB_PATH=./data/cnc.db',
  'CERTS_DIR=./certs',
  ''
];
fs.writeFileSync(envPath, lines.join('\n'), { encoding: 'utf8', mode: 0o600 });
console.log('Wrote .env with a freshly generated AUTH_SECRET (value not displayed).');
