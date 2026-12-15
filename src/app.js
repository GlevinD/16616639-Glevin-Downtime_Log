'use strict';

const express = require('express');
const path = require('path');
const { config: defaultConfig } = require('./config');

// Builds the Express app. Dependencies are injected so tests can use a temporary DB.
function createApp(options) {
  const opts = options || {};
  const cfg = opts.config || defaultConfig;
  const publicDir = opts.publicDir || cfg.publicDir;

  const app = express();
  app.disable('x-powered-by');

  // Security headers on every response (HTTPS is terminated by the Node https server).
  app.use(function securityHeaders(req, res, next) {
    res.setHeader('Strict-Transport-Security', 'max-age=15552000; includeSubDomains');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy',
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
      "img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'");
    next();
  });

  app.use(express.json({ limit: '100kb' }));

  app.get('/health', function (req, res) {
    res.json({
      status: 'ok',
      service: 'cnc-shop-floor-downtime-log',
      time: new Date().toISOString()
    });
  });

  // Static app shell (public/). dotfiles are never served.
  app.use(express.static(publicDir, { index: 'index.html', dotfiles: 'ignore' }));

  app.use(function notFound(req, res) {
    res.status(404).json({ error: 'Not found' });
  });

  // Central error handler: malformed JSON, payload too large, and thrown errors.
  app.use(function errorHandler(err, req, res, next) {
    if (res.headersSent) return next(err);
    if (err && err.type === 'entity.parse.failed') {
      return res.status(400).json({ error: 'Request body is not valid JSON' });
    }
    if (err && err.type === 'entity.too.large') {
      return res.status(413).json({ error: 'Request body is too large' });
    }
    const status = (err && Number.isInteger(err.status)) ? err.status : 500;
    if (status >= 500) console.error('Unhandled error:', err && err.message ? err.message : err);
    res.status(status).json({ error: status >= 500 ? 'Internal server error' : String(err.message || 'Request failed') });
  });

  return app;
}

module.exports = { createApp };
