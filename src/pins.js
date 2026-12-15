'use strict';

// PIN hashing helpers (scrypt + per-user random salt). PINs are never stored in plaintext.
const crypto = require('crypto');

const KEY_LENGTH = 32;

function newSalt() {
  return crypto.randomBytes(16).toString('hex');
}

function hashPin(pin, saltHex) {
  return crypto.scryptSync(String(pin), Buffer.from(saltHex, 'hex'), KEY_LENGTH).toString('hex');
}

function verifyPin(pin, saltHex, expectedHashHex) {
  if (typeof pin !== 'string' || typeof saltHex !== 'string' || typeof expectedHashHex !== 'string') return false;
  const actual = Buffer.from(hashPin(pin, saltHex), 'hex');
  const expected = Buffer.from(expectedHashHex, 'hex');
  if (actual.length !== expected.length || expected.length === 0) return false;
  return crypto.timingSafeEqual(actual, expected);
}

module.exports = { newSalt, hashPin, verifyPin };
