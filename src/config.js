'use strict';

// Configuration comes from .env (KEY=VALUE lines). Real process env vars win over .env,
// which lets tests set AUTH_SECRET / DB_PATH without touching the file.
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

function loadEnvFile(file) {
  if (!fs.existsSync(file)) return;
  const text = fs.readFileSync(file, 'utf8');
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed || trimmed.charAt(0) === '#') continue;
    const eq = trimmed.indexOf('=');
    if (eq < 1) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    const quoted = value.length >= 2 &&
      ((value.charAt(0) === '"' && value.charAt(value.length - 1) === '"') ||
       (value.charAt(0) === "'" && value.charAt(value.length - 1) === "'"));
    if (quoted) value = value.slice(1, -1);
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

function readInt(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = parseInt(raw, 10);
  return isFinite(n) ? n : fallback;
}

loadEnvFile(path.join(ROOT, '.env'));

const config = {
  root: ROOT,
  port: readInt('PORT', 8080),
  host: process.env.HOST || '0.0.0.0',
  authSecret: process.env.AUTH_SECRET || '',
  tokenTtlSeconds: readInt('TOKEN_TTL_SECONDS', 1800),
  dbPath: path.resolve(ROOT, process.env.DB_PATH || 'data/cnc.db'),
  certDir: path.resolve(ROOT, process.env.CERTS_DIR || 'certs'),
  publicDir: path.join(ROOT, 'public'),
  schemaPath: path.join(__dirname, 'schema.sql'),
  // The seeded demo day; used only as the default date in the UI.
  demoDate: process.env.DEMO_DATE || '2026-11-10'
};

function assertRuntimeConfig(cfg) {
  const c = cfg || config;
  if (!c.authSecret || c.authSecret.length < 16) {
    throw new Error('AUTH_SECRET is missing or too short. Run "node scripts/init-env.js" to create .env.');
  }
  if (!Number.isInteger(c.port) || c.port < 1 || c.port > 65535) {
    throw new Error('PORT in .env must be a valid TCP port.');
  }
  if (c.tokenTtlSeconds < 30) {
    throw new Error('TOKEN_TTL_SECONDS must be at least 30 seconds.');
  }
}

module.exports = { config, loadEnvFile, assertRuntimeConfig, ROOT };
