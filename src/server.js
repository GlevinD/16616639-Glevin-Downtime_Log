'use strict';

// HTTPS-only entry point. Certs are mkcert files in ./certs (key.pem, cert.pem).
const https = require('https');
const fs = require('fs');
const path = require('path');
const { config, assertRuntimeConfig } = require('./config');
const { openDb, isInitialized } = require('./db');
const { createApp } = require('./app');

assertRuntimeConfig(config);

const keyPath = path.join(config.certDir, 'key.pem');
const certPath = path.join(config.certDir, 'cert.pem');
if (!fs.existsSync(keyPath) || !fs.existsSync(certPath)) {
  console.error('TLS certificate files not found in ' + config.certDir);
  console.error('Create them with mkcert (see README):');
  console.error('  mkcert -install');
  console.error('  mkcert -cert-file certs/cert.pem -key-file certs/key.pem localhost 127.0.0.1 ::1');
  process.exit(1);
}

if (!fs.existsSync(config.dbPath)) {
  console.error('Database not found at ' + config.dbPath + '. Run "npm run seed" first.');
  process.exit(1);
}

const db = openDb(config.dbPath);
if (!isInitialized(db)) {
  db.close();
  console.error('Database is not initialized. Run "npm run seed" first.');
  process.exit(1);
}

const app = createApp({ config: config, db: db });
const server = https.createServer({
  key: fs.readFileSync(keyPath),
  cert: fs.readFileSync(certPath),
  minVersion: 'TLSv1.2'
}, app);

server.listen(config.port, config.host, function () {
  console.log('CNC Downtime Log listening on https://localhost:' + config.port);
});

function shutdown() {
  server.close(function () {
    try { db.close(); } catch (e) { /* already closed */ }
    process.exit(0);
  });
  // Do not hang forever on open SSE connections.
  setTimeout(function () { process.exit(0); }, 2000).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
