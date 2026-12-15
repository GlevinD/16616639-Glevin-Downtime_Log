'use strict';

// Shared test helpers. Sets a test AUTH_SECRET before config/app are loaded (real env wins over .env).
process.env.AUTH_SECRET = process.env.AUTH_SECRET || 'test-secret-0123456789abcdef';

const { once } = require('node:events');
const { openDb, initSchema } = require('../src/db');
const { seedDatabase } = require('../src/seed');
const { createApp } = require('../src/app');
const { config } = require('../src/config');

function makeSeededDb() {
  const db = openDb(':memory:');
  initSchema(db);
  seedDatabase(db);
  return db;
}

async function createTestServer() {
  const db = makeSeededDb();
  const testConfig = Object.assign({}, config, {
    authSecret: process.env.AUTH_SECRET,
    tokenTtlSeconds: 1800
  });
  const app = createApp({ db: db, config: testConfig });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  return {
    db: db,
    app: app,
    server: server,
    base: base,
    close: function () {
      return new Promise(function (resolve) {
        if (server.closeAllConnections) server.closeAllConnections();
        server.close(function () {
          try { db.close(); } catch (e) { /* already closed */ }
          resolve();
        });
      });
    }
  };
}

async function request(base, method, path, options) {
  const opts = options || {};
  const headers = {};
  if (opts.token) headers.Authorization = 'Bearer ' + opts.token;
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(base + path, {
    method: method,
    headers: headers,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body)
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch (e) { data = text; }
  return { status: res.status, data: data, headers: res.headers };
}

async function login(base, username, pin) {
  const res = await request(base, 'POST', '/auth/login', { body: { username: username, pin: pin } });
  if (res.status !== 200) throw new Error('login failed for ' + username + ': ' + res.status + ' ' + JSON.stringify(res.data));
  return res.data.token;
}

// Deterministic valid UUID v4 strings for tests.
function testUuid(n) {
  return '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
}

// Test user objects for direct domain function calls.
const USERS = {
  ravi: { id: 'ravi', role: 'operator', name: 'Ravi' },
  meena: { id: 'meena', role: 'operator', name: 'Meena' },
  karthik: { id: 'karthik', role: 'operator', name: 'Karthik' },
  anitha: { id: 'anitha', role: 'supervisor', name: 'Anitha' },
  suresh: { id: 'suresh', role: 'manager', name: 'Suresh' }
};

module.exports = { makeSeededDb, createTestServer, request, login, testUuid, USERS };
