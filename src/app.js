'use strict';

const express = require('express');
const { EventEmitter } = require('events');
const { config: defaultConfig } = require('./config');
const { createAuth } = require('./auth');
const { httpError } = require('./errors');
const { validateTagEventEnvelope, loadTaxonomy } = require('./validate');
const { TAXONOMY_VERSION } = require('./taxonomy-data');
const domain = require('./domain');

// Builds the Express app. Dependencies are injected so tests can use a temporary DB.
function createApp(options) {
  const opts = options || {};
  const cfg = opts.config || defaultConfig;
  const db = opts.db || null;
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
    const body = {
      status: 'ok',
      service: 'cnc-shop-floor-downtime-log',
      time: new Date().toISOString()
    };
    if (db) {
      try {
        db.prepare('SELECT 1 AS ok').get();
        body.db = 'ok';
      } catch (e) {
        body.status = 'error';
        body.db = 'error';
        return res.status(503).json(body);
      }
    }
    res.json(body);
  });

  const auth = db ? createAuth({ db: db, config: cfg }) : null;
  app.locals.db = db;
  app.locals.config = cfg;
  app.locals.auth = auth;

  // In-process event bus for the live manager screen (SSE).
  const bus = new EventEmitter();
  bus.setMaxListeners(0);
  app.locals.bus = bus;
  function broadcast(type, data) {
    bus.emit('event', { type: type, data: data, at: Date.now() });
  }

  function wrap(fn) {
    return function wrapped(req, res, next) {
      try { fn(req, res, next); } catch (err) { next(err); }
    };
  }

  if (auth) {
    const plantIdOf = function (req) { return req.user.plant_id; };
    const anyUser = auth.authenticate;
    const supervisor = [auth.authenticate, auth.requireRole('supervisor')];
    const supervisorOrManager = [auth.authenticate, auth.requireRole('supervisor', 'manager')];
    const tagger = [auth.authenticate, auth.requireRole('operator', 'supervisor')];

    app.post('/auth/login', auth.login);
    app.get('/auth/me', auth.authenticate, function (req, res) {
      res.json({ user: req.user });
    });

    // --- Taxonomy ---------------------------------------------------------
    app.get('/taxonomy', anyUser, wrap(function (req, res) {
      let version = TAXONOMY_VERSION;
      if (req.query.version !== undefined) {
        version = parseInt(req.query.version, 10);
        if (!Number.isInteger(version) || version < 1) throw httpError(400, 'version must be a positive integer');
      }
      const tax = loadTaxonomy(db, plantIdOf(req), version);
      if (!tax) throw httpError(404, 'Taxonomy v' + version + ' is not available');
      res.json(tax);
    }));

    // --- Tablet context ---------------------------------------------------
    app.get('/tablets/:tabletId/stops', anyUser, wrap(function (req, res) {
      const plantId = plantIdOf(req);
      const tablet = db.prepare('SELECT * FROM tablets WHERE id = ? AND plant_id = ?').get(req.params.tabletId, plantId);
      if (!tablet) throw httpError(404, 'Tablet ' + req.params.tabletId + ' not found');
      const cell = db.prepare('SELECT * FROM cells WHERE id = ?').get(tablet.cell_id) || {};
      const machines = db.prepare('SELECT id, name FROM machines WHERE cell_id = ? AND plant_id = ? ORDER BY id').all(tablet.cell_id, plantId);
      const stops = db.prepare(
        "SELECT s.*, m.cell_id AS cell_id FROM stops s JOIN machines m ON m.id = s.machine_id " +
        "WHERE s.plant_id = ? AND s.status = 'active' AND m.cell_id = ? ORDER BY s.start_at, s.id"
      ).all(plantId, tablet.cell_id);
      const now = Date.now();
      const getTax = domain.makeTaxCache(db, plantId);
      res.json({
        server_time: now,
        taxonomy_version: TAXONOMY_VERSION,
        tablet: { id: tablet.id, label: tablet.label, cell_id: tablet.cell_id },
        cell: { id: cell.id || tablet.cell_id, name: cell.name || tablet.cell_id },
        machines: machines,
        stops: stops.map(function (s) { return domain.getStopView(db, s, getTax, now); })
      });
    }));

    // --- Tag events (single + idempotent batch sync) ----------------------
    app.post('/tags', tagger, wrap(function (req, res) {
      const plantId = plantIdOf(req);
      const envelope = validateTagEventEnvelope(req.body);
      const now = Date.now();
      const getTax = domain.makeTaxCache(db, plantId);
      const outcome = db.transaction(function () {
        return domain.createTagEvent(db, {
          plantId: plantId, user: req.user, envelope: envelope, input: req.body, now: now, getTax: getTax
        });
      })();
      const stop = domain.getStopRow(db, plantId, outcome.stopId);
      const stopView = domain.getStopView(db, stop, getTax, now);
      if (outcome.duplicate) {
        return res.status(200).json({ status: 'duplicate', duplicate: true, event: outcome.event, stop: stopView });
      }
      broadcast('tag-created', {
        stop_id: outcome.stopId,
        event_id: outcome.event.event_id,
        event_uuid: outcome.event.event_uuid,
        state: stopView.state,
        needs_mapping: outcome.event.needs_mapping
      });
      res.status(201).json({ status: 'accepted', duplicate: false, event: outcome.event, stop: stopView });
    }));

    app.post('/sync', tagger, wrap(function (req, res) {
      const body = req.body;
      if (!body || typeof body !== 'object' || Array.isArray(body) || !Array.isArray(body.events)) {
        throw httpError(400, 'events must be an array');
      }
      if (body.events.length > 200) throw httpError(400, 'A sync batch can contain at most 200 events');
      const plantId = plantIdOf(req);
      const now = Date.now();
      const getTax = domain.makeTaxCache(db, plantId);
      const results = [];
      let accepted = 0, duplicate = 0, rejected = 0;

      for (let i = 0; i < body.events.length; i++) {
        const item = body.events[i];
        const rawUuid = (item && typeof item.event_uuid === 'string') ? item.event_uuid.trim().toLowerCase().slice(0, 64) : null;
        try {
          const envelope = validateTagEventEnvelope(item);
          const outcome = db.transaction(function () {
            return domain.createTagEvent(db, {
              plantId: plantId, user: req.user, envelope: envelope, input: item, now: now, getTax: getTax
            });
          })();
          if (outcome.duplicate) {
            duplicate++;
            results.push({
              event_uuid: envelope.event_uuid, status: 'duplicate', duplicate: true,
              event_id: outcome.event.event_id, stop_id: outcome.stopId
            });
          } else {
            accepted++;
            results.push({
              event_uuid: envelope.event_uuid, status: 'accepted', duplicate: false,
              event_id: outcome.event.event_id, stop_id: outcome.stopId, needs_mapping: outcome.event.needs_mapping
            });
            broadcast('tag-created', {
              stop_id: outcome.stopId,
              event_id: outcome.event.event_id,
              event_uuid: outcome.event.event_uuid,
              needs_mapping: outcome.event.needs_mapping
            });
          }
        } catch (err) {
          rejected++;
          const status = (err && Number.isInteger(err.status)) ? err.status : 500;
          if (status >= 500) console.error('Sync item failed:', err && err.message ? err.message : err);
          results.push({
            event_uuid: rawUuid, status: 'rejected',
            error: status >= 500 ? 'Internal server error' : String(err.message || 'Rejected'),
            http_status: status
          });
        }
      }
      res.json({
        results: results,
        summary: { total: body.events.length, accepted: accepted, duplicate: duplicate, rejected: rejected }
      });
    }));

    // --- Stops ------------------------------------------------------------
    app.get('/stops', supervisorOrManager, wrap(function (req, res) {
      const plantId = plantIdOf(req);
      const now = Date.now();
      const getTax = domain.makeTaxCache(db, plantId);
      const all = req.query.status === 'all';
      const rows = all
        ? db.prepare(
          'SELECT s.*, m.cell_id AS cell_id FROM stops s JOIN machines m ON m.id = s.machine_id ' +
          'WHERE s.plant_id = ? ORDER BY s.start_at, s.id'
        ).all(plantId)
        : db.prepare(
          "SELECT s.*, m.cell_id AS cell_id FROM stops s JOIN machines m ON m.id = s.machine_id " +
          "WHERE s.plant_id = ? AND s.status = 'active' ORDER BY s.start_at, s.id"
        ).all(plantId);
      let views = rows.map(function (s) { return domain.getStopView(db, s, getTax, now); });
      if (req.query.state) views = views.filter(function (v) { return v.state === req.query.state; });
      if (req.query.cell_id) views = views.filter(function (v) { return v.cell_id === req.query.cell_id; });
      res.json({ stops: views, server_time: now });
    }));

    app.get('/stops/:id', anyUser, wrap(function (req, res) {
      const plantId = plantIdOf(req);
      const now = Date.now();
      const getTax = domain.makeTaxCache(db, plantId);
      const stop = domain.getStopRow(db, plantId, req.params.id);
      res.json({
        stop: domain.getStopView(db, stop, getTax, now),
        signed_shift: domain.findSignedShiftForStop(db, stop, now)
      });
    }));

    app.post('/stops/:id/confirm', supervisor, wrap(function (req, res) {
      const plantId = plantIdOf(req);
      const now = Date.now();
      const getTax = domain.makeTaxCache(db, plantId);
      const result = db.transaction(function () {
        return domain.confirmStop(db, {
          plantId: plantId, stopId: req.params.id, user: req.user, body: req.body || {}, now: now, getTax: getTax
        });
      })();
      broadcast('stop-confirmed', { stop_id: result.stop.id, state: result.stop.state });
      res.json(result);
    }));

    app.post('/stops/:id/resolve', supervisor, wrap(function (req, res) {
      const body = req.body || {};
      if (body.event_id === undefined || body.event_id === null) throw httpError(400, 'event_id is required');
      const plantId = plantIdOf(req);
      const now = Date.now();
      const getTax = domain.makeTaxCache(db, plantId);
      const result = db.transaction(function () {
        return domain.resolveDispute(db, {
          plantId: plantId, stopId: req.params.id, user: req.user, eventId: body.event_id, note: body.note, now: now, getTax: getTax
        });
      })();
      broadcast('dispute-resolved', { stop_id: result.stop.id, state: result.stop.state });
      res.json(result);
    }));

    app.post('/stops/:id/split', supervisor, wrap(function (req, res) {
      const body = req.body || {};
      const plantId = plantIdOf(req);
      const now = Date.now();
      const getTax = domain.makeTaxCache(db, plantId);
      const result = db.transaction(function () {
        return domain.splitStop(db, {
          plantId: plantId, stopId: req.params.id, user: req.user, parts: body.parts, now: now, getTax: getTax
        });
      })();
      broadcast('stop-split', {
        original_stop_id: result.original.id,
        part_ids: result.parts.map(function (p) { return p.id; })
      });
      res.status(201).json(result);
    }));

    function handleMerge(req, res, next) {
      try {
        const body = req.body || {};
        let ids = body.stop_ids;
        if (!ids && req.params.id) {
          ids = [req.params.id];
          if (Array.isArray(body.other_stop_ids)) ids = ids.concat(body.other_stop_ids);
          if (typeof body.other_stop_id === 'string') ids.push(body.other_stop_id);
        }
        const plantId = plantIdOf(req);
        const now = Date.now();
        const getTax = domain.makeTaxCache(db, plantId);
        const result = db.transaction(function () {
          return domain.mergeStops(db, { plantId: plantId, user: req.user, stopIds: ids, now: now, getTax: getTax });
        })();
        broadcast('stop-merged', {
          merged_stop_id: result.merged.id,
          source_ids: result.sources.map(function (s) { return s.id; })
        });
        res.status(201).json(result);
      } catch (err) {
        next(err);
      }
    }
    app.post('/stops/merge', supervisor, handleMerge);
    app.post('/stops/:id/merge', supervisor, handleMerge);

    // --- Reports ----------------------------------------------------------
    app.get('/reports/shift', supervisorOrManager, wrap(function (req, res) {
      const date = req.query.date;
      const shift = req.query.shift;
      if (!date || !shift) throw httpError(400, 'Query parameters date=YYYY-MM-DD and shift=A|B|C are required');
      res.json(domain.getShiftReport(db, plantIdOf(req), String(date), String(shift), Date.now()));
    }));

    app.get('/reports/daily', supervisorOrManager, wrap(function (req, res) {
      const date = req.query.date;
      if (!date) throw httpError(400, 'Query parameter date=YYYY-MM-DD is required');
      res.json(domain.getDailyReport(db, plantIdOf(req), String(date), Date.now()));
    }));

    // --- Sign-off and amendments -----------------------------------------
    app.post('/shifts/signoff', supervisor, wrap(function (req, res) {
      const body = req.body || {};
      const shiftDate = body.shift_date || body.date;
      const shiftCode = body.shift_code || body.shift;
      if (!shiftDate || !shiftCode) throw httpError(400, 'shift_date and shift_code are required');
      const plantId = plantIdOf(req);
      const result = db.transaction(function () {
        return domain.signOffShift(db, {
          plantId: plantId, user: req.user, shiftDate: String(shiftDate), shiftCode: String(shiftCode), now: Date.now()
        });
      })();
      broadcast('shift-signed-off', {
        shift_date: result.signoff.shift_date, shift_code: result.signoff.shift_code, signoff_id: result.signoff.id
      });
      res.status(201).json(result);
    }));

    app.post('/amendments', supervisor, wrap(function (req, res) {
      const body = req.body || {};
      const shiftDate = body.shift_date || body.date;
      const shiftCode = body.shift_code || body.shift;
      if (!shiftDate || !shiftCode) throw httpError(400, 'shift_date and shift_code are required');
      if (!body.stop_id || typeof body.stop_id !== 'string') throw httpError(400, 'stop_id is required');
      const plantId = plantIdOf(req);
      const result = db.transaction(function () {
        return domain.createAmendment(db, {
          plantId: plantId, user: req.user, shiftDate: String(shiftDate), shiftCode: String(shiftCode),
          stopId: body.stop_id.trim(), newValueInput: body.new_value, why: body.why, now: Date.now()
        });
      })();
      broadcast('amendment-filed', {
        signoff_id: result.signoff_id, shift_date: result.shift_date, shift_code: result.shift_code,
        stop_id: result.amendment.stop_id, amendment_id: result.amendment.id
      });
      res.status(201).json({ amendment: result.amendment });
    }));

    app.get('/amendments', supervisorOrManager, wrap(function (req, res) {
      const plantId = plantIdOf(req);
      if (req.query.shift_date || req.query.shift_code) {
        if (!req.query.shift_date || !req.query.shift_code) throw httpError(400, 'Provide both shift_date and shift_code');
        const report = domain.getShiftReport(db, plantId, String(req.query.shift_date), String(req.query.shift_code), Date.now());
        return res.json({ amendments: report.amendments });
      }
      res.json({ amendments: domain.listAllAmendments(db, plantId) });
    }));

    // --- Audit ------------------------------------------------------------
    app.get('/audit/verify', supervisorOrManager, wrap(function (req, res) {
      res.json(domain.verifyAudit(db, plantIdOf(req)));
    }));

    // --- SSE stream for the live manager screen ---------------------------
    app.get('/events', supervisorOrManager, function (req, res) {
      res.status(200);
      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      if (typeof res.flushHeaders === 'function') res.flushHeaders();

      res.write('retry: 5000\n\n');
      res.write('event: hello\ndata: ' + JSON.stringify({ type: 'hello', server_time: Date.now(), user: { id: req.user.id, role: req.user.role } }) + '\n\n');

      function onEvent(evt) {
        try {
          res.write('event: ' + evt.type + '\ndata: ' + JSON.stringify(evt) + '\n\n');
        } catch (e) { /* client went away; close handler cleans up */ }
      }
      bus.on('event', onEvent);

      const heartbeat = setInterval(function () {
        try { res.write(': ping\n\n'); } catch (e) { /* ignore */ }
      }, 15000);
      if (heartbeat.unref) heartbeat.unref();

      let expiryTimer = null;
      if (req.tokenExp) {
        const ms = req.tokenExp * 1000 - Date.now();
        if (ms > 0) {
          expiryTimer = setTimeout(function () {
            try { res.write('event: expired\ndata: {"type":"expired"}\n\n'); res.end(); } catch (e) { /* ignore */ }
          }, Math.min(ms + 50, 2147483647));
          if (expiryTimer.unref) expiryTimer.unref();
        }
      }

      function cleanup() {
        clearInterval(heartbeat);
        if (expiryTimer) clearTimeout(expiryTimer);
        bus.removeListener('event', onEvent);
      }
      req.on('close', cleanup);
      res.on('close', cleanup);
    });
  }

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
