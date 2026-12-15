/* IndexedDB queue for offline tag payloads. Stores ONLY queued tag payloads (no PIN, no token). */
(function (global) {
  'use strict';

  var DB_NAME = 'cnc-downtime-queue';
  var DB_VERSION = 1;
  var STORE = 'tag_queue';
  var dbPromise = null;

  function openDb() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise(function (resolve, reject) {
      if (!global.indexedDB) {
        reject(new Error('IndexedDB is not available on this browser'));
        return;
      }
      var req = global.indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = function () {
        var db = req.result;
        if (!db.objectStoreNames.contains(STORE)) {
          db.createObjectStore(STORE, { keyPath: 'event_uuid' });
        }
      };
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { reject(req.error || new Error('Could not open the offline queue')); };
    });
    return dbPromise;
  }

  // Adds a tag payload to the queue (keyed by event_uuid, so re-putting is harmless).
  function put(payload) {
    return openDb().then(function (db) {
      return new Promise(function (resolve, reject) {
        var tx = db.transaction(STORE, 'readwrite');
        tx.objectStore(STORE).put(payload);
        tx.oncomplete = function () { resolve(); };
        tx.onerror = function () { reject(tx.error || new Error('Queue write failed')); };
        tx.onabort = function () { reject(tx.error || new Error('Queue write aborted')); };
      });
    });
  }

  function getAll() {
    return openDb().then(function (db) {
      return new Promise(function (resolve, reject) {
        var tx = db.transaction(STORE, 'readonly');
        var req = tx.objectStore(STORE).getAll();
        req.onsuccess = function () { resolve(req.result || []); };
        req.onerror = function () { reject(req.error || new Error('Queue read failed')); };
      });
    });
  }

  function remove(eventUuid) {
    return openDb().then(function (db) {
      return new Promise(function (resolve, reject) {
        var tx = db.transaction(STORE, 'readwrite');
        tx.objectStore(STORE).delete(eventUuid);
        tx.oncomplete = function () { resolve(); };
        tx.onerror = function () { reject(tx.error || new Error('Queue cleanup failed')); };
        tx.onabort = function () { reject(tx.error || new Error('Queue cleanup aborted')); };
      });
    });
  }

  global.CncQueue = { put: put, getAll: getAll, remove: remove };
})(window);
