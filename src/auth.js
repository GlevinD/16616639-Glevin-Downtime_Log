'use strict';

// Authentication: hashed-PIN login, HMAC-signed short-lived tokens, role middleware.
const crypto = require('crypto');
const { config: defaultConfig } = require('./config');
const { verifyPin, hashPin } = require('./pins');
const { httpError } = require('./errors');

function hmac(body, secret) {
  return crypto.createHmac('sha256', secret).update(body).digest('base64url');
}

// Token = base64url(JSON payload) + "." + base64url(HMAC-SHA256(payload, secret))
function signToken(user, cfg) {
  const c = cfg || defaultConfig;
  if (!c.authSecret) throw new Error('AUTH_SECRET is not configured');
  const now = Math.floor(Date.now() / 1000);
  const payload = {
    sub: user.id,
    username: user.username,
    name: user.display_name || user.name || user.username,
    role: user.role,
    plant_id: user.plant_id,
    iat: now,
    exp: now + c.tokenTtlSeconds
  };
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  return body + '.' + hmac(body, c.authSecret);
}

function verifyToken(token, cfg) {
  const c = cfg || defaultConfig;
  if (!c.authSecret) throw new Error('AUTH_SECRET is not configured');
  if (typeof token !== 'string' || token.length > 4096) throw httpError(401, 'Authentication required');
  const parts = token.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) throw httpError(401, 'Invalid or expired token');
  const expected = Buffer.from(hmac(parts[0], c.authSecret), 'utf8');
  const actual = Buffer.from(parts[1], 'utf8');
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) {
    throw httpError(401, 'Invalid or expired token');
  }
  let payload;
  try {
    payload = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
  } catch (e) {
    throw httpError(401, 'Invalid or expired token');
  }
  const now = Math.floor(Date.now() / 1000);
  if (!payload || typeof payload.sub !== 'string' || typeof payload.exp !== 'number' || payload.exp <= now) {
    throw httpError(401, 'Invalid or expired token');
  }
  return payload;
}

function publicUser(row) {
  return {
    id: row.id,
    username: row.username,
    name: row.display_name || row.name || row.username,
    role: row.role,
    plant_id: row.plant_id
  };
}

const MAX_FAILURES = 5;
const FAILURE_WINDOW_MS = 5 * 60 * 1000;
const MAX_THROTTLE_KEYS = 5000; // bound the in-memory throttle against random-username floods

function createAuth(options) {
  const db = options.db;
  const cfg = options.config || defaultConfig;

  // Failed logins are throttled in memory per (IP, username).
  const failures = new Map();
  // Dummy hash so a missing username still pays the scrypt cost (less user enumeration by timing).
  const dummySalt = crypto.randomBytes(16).toString('hex');
  const dummyHash = hashPin('0000', dummySalt);

  function login(req, res, next) {
    try {
      const body = req.body || {};
      const rawUsername = body.username;
      const rawPin = body.pin;
      const pin = (typeof rawPin === 'number') ? String(rawPin) : rawPin;
      if (typeof rawUsername !== 'string' || !rawUsername.trim() || typeof pin !== 'string' || !pin) {
        throw httpError(400, 'username and pin are required');
      }
      const username = rawUsername.trim().toLowerCase();
      if (username.length > 64) throw httpError(400, 'username is too long');
      const key = (req.ip || 'unknown') + '|' + username;
      const now = Date.now();
      const recent = (failures.get(key) || []).filter(function (t) { return t > now - FAILURE_WINDOW_MS; });
      if (recent.length >= MAX_FAILURES) {
        failures.set(key, recent);
        const waitSec = Math.ceil((recent[0] + FAILURE_WINDOW_MS - now) / 1000);
        res.setHeader('Retry-After', String(Math.max(waitSec, 1)));
        throw httpError(429, 'Too many failed login attempts. Try again in ' + Math.max(waitSec, 1) + ' seconds.');
      }

      const row = db.prepare('SELECT * FROM users WHERE username = ? AND active = 1').get(username);
      let ok = false;
      if (row) {
        ok = verifyPin(pin, row.pin_salt, row.pin_hash);
      } else {
        verifyPin(pin, dummySalt, dummyHash);
      }
      if (!ok) {
        if (!failures.has(key) && failures.size >= MAX_THROTTLE_KEYS) {
          const oldestKey = failures.keys().next().value;
          if (oldestKey !== undefined) failures.delete(oldestKey);
        }
        recent.push(now);
        failures.set(key, recent);
        throw httpError(401, 'Invalid username or PIN');
      }

      failures.delete(key);
      const token = signToken(row, cfg);
      res.json({
        token: token,
        token_type: 'Bearer',
        expires_in: cfg.tokenTtlSeconds,
        user: publicUser(row)
      });
    } catch (err) {
      next(err);
    }
  }

  // Verifies the bearer token (or ?token= for the SSE endpoint only), then reloads the user
  // from the database so deactivation and role changes take effect immediately.
  function authenticate(req, res, next) {
    try {
      let token = null;
      const header = req.headers.authorization || '';
      if (header.indexOf('Bearer ') === 0) token = header.slice(7).trim();
      if (!token && req.path === '/events' && typeof req.query.token === 'string') token = req.query.token;
      if (!token) throw httpError(401, 'Authentication required');
      const payload = verifyToken(token, cfg);
      if (!db) throw httpError(503, 'Database is not initialized');
      const row = db.prepare('SELECT id, username, display_name, role, plant_id FROM users WHERE id = ? AND active = 1').get(payload.sub);
      if (!row) throw httpError(401, 'Invalid or expired token');
      req.user = publicUser(row);
      req.tokenExp = payload.exp;
      next();
    } catch (err) {
      next(err);
    }
  }

  function requireRole() {
    const roles = Array.prototype.slice.call(arguments);
    return function roleGuard(req, res, next) {
      if (!req.user) return next(httpError(401, 'Authentication required'));
      if (roles.indexOf(req.user.role) === -1) {
        return next(httpError(403, 'This action requires role: ' + roles.join(' or ')));
      }
      next();
    };
  }

  return { login, authenticate, requireRole };
}

module.exports = { signToken, verifyToken, publicUser, createAuth };
