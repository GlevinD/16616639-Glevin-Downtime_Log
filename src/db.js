'use strict';

const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const { config } = require('./config');

// Opens (and creates parent folder for) a SQLite database with the pragmas we rely on.
function openDb(dbPath) {
  const target = dbPath || config.dbPath;
  if (target !== ':memory:') fs.mkdirSync(path.dirname(target), { recursive: true });
  const db = new Database(target);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  return db;
}

function initSchema(db, schemaPath) {
  const file = schemaPath || config.schemaPath;
  db.exec(fs.readFileSync(file, 'utf8'));
}

function isInitialized(db) {
  const row = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'plants'").get();
  return !!row;
}

module.exports = { openDb, initSchema, isInitialized };
