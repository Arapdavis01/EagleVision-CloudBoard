const crypto = require('crypto');
const pool = require('../config/db');

/**
 * Generate a unique, hard-to-guess reference code in the format:
 *   SYS-YYYY-XXXXXX
 * Example: SYS-2026-K7M4QH
 *
 * XXXXXX is random (no 0/O/1/I/L so it is easy to read out over the phone).
 * Older sequential codes such as SYS-2026-0042 keep working everywhere,
 * because nothing here changes existing rows.
 */
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // 31 characters
const SUFFIX_LENGTH = 6;

function randomSuffix() {
  let out = '';
  for (let i = 0; i < SUFFIX_LENGTH; i += 1) {
    out += ALPHABET[crypto.randomInt(ALPHABET.length)];
  }
  return out;
}

async function generateReferenceCode() {
  const prefix = `SYS-${new Date().getFullYear()}-`;

  // A clash is astronomically unlikely (31^6 ≈ 887 million), but check anyway.
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const code = `${prefix}${randomSuffix()}`;
    try {
      const { rowCount } = await pool.query(
        'SELECT 1 FROM system_requests WHERE reference_code = $1',
        [code]
      );
      if (rowCount === 0) return code;
    } catch (err) {
      // Database hiccup: return the random code anyway rather than failing the form.
      // If it does clash, the UNIQUE constraint will reject the insert.
      console.error('Reference code check failed:', err);
      return code;
    }
  }

  // Practically unreachable; keeps the form working.
  return `${prefix}${randomSuffix()}`;
}

module.exports = { generateReferenceCode };
