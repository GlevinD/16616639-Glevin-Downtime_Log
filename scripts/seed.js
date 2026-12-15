'use strict';

// Resets the database file and seeds the demo data: npm run seed
const fs = require('fs');
const { config } = require('../src/config');
const { openDb, initSchema } = require('../src/db');
const { seedDatabase } = require('../src/seed');

const dbPath = config.dbPath;
if (dbPath === ':memory:') {
  console.error('DB_PATH must be a file path for seeding.');
  process.exit(1);
}

// Remove the old database and its WAL sidecar files so seeding is repeatable.
[dbPath, dbPath + '-wal', dbPath + '-shm'].forEach(function (file) {
  if (fs.existsSync(file)) fs.rmSync(file);
});

const db = openDb(dbPath);
try {
  initSchema(db);
  const summary = seedDatabase(db);
  console.log('Seeded ' + dbPath);
  console.log(JSON.stringify(summary));
  console.log('Users seeded with hashed PINs: ravi (operator), meena (operator), karthik (operator), anitha (supervisor), suresh (manager).');
} finally {
  db.close();
}
