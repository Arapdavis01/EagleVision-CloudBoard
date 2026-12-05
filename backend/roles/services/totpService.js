// ============================================================
// TOTP (authenticator app) + backup codes + secret encryption
// Standard RFC 6238 / RFC 4226 (HMAC-SHA1, 6 digits, 30 s) -
// works with Google Authenticator, Microsoft Authenticator, Authy, 1Password...
// ============================================================
const crypto = require('crypto');
const { jwtSecret } = require('../config/auth');

const STEP_SECONDS = 30;
const DIGITS = 6;
const WINDOW = 1;                       // accept the previous / next 30 s too (clock drift)
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const ISSUER = 'Qoech EagleVision';

// ---------- keys ----------
// TOTP_ENC_KEY (optional env, any long random string) lets you rotate JWT_SECRET
// without locking everyone out of their authenticator.
const keyMaterial = process.env.TOTP_ENC_KEY || jwtSecret;
const encKey = Buffer.from(crypto.hkdfSync('sha256', keyMaterial, 'qoech-eaglevision', 'totp-secret-aes-v1', 32));
const hashKey = Buffer.from(crypto.hkdfSync('sha256', keyMaterial, 'qoech-eaglevision', 'backup-code-hmac-v1', 32));

// ---------- base32 ----------
function base32Encode(buf) {
  let bits = 0, value = 0, out = '';
  for (const byte of buf) {
    value = (value << 8) | byte; bits += 8;
    while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}
function base32Decode(str) {
  const clean = String(str).toUpperCase().replace(/=+$/g, '').replace(/\s+/g, '');
  let bits = 0, value = 0; const out = [];
  for (const ch of clean) {
    const idx = B32.indexOf(ch);
    if (idx === -1) throw new Error('Invalid base32');
    value = (value << 5) | idx; bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Buffer.from(out);
}

// ---------- codes ----------
function hotp(secretBuf, counter, digits = DIGITS) {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const h = crypto.createHmac('sha1', secretBuf).update(msg).digest();
  const off = h[h.length - 1] & 15;
  const bin = ((h[off] & 0x7f) << 24) | (h[off + 1] << 16) | (h[off + 2] << 8) | h[off + 3];
  return String(bin % 10 ** digits).padStart(digits, '0');
}

const generateSecret = () => base32Encode(crypto.randomBytes(20));

/**
 * Returns the matching time-step number (a positive integer) or null.
 * lastStep: the last step already used - anything <= it is refused (no replay).
 */
function verifyTotp(secretBase32, code, { lastStep = null, now = Date.now() } = {}) {
  const clean = String(code || '').replace(/\s+/g, '');
  if (!/^\d{6}$/.test(clean)) return null;
  let secret;
  try { secret = base32Decode(secretBase32); } catch { return null; }
  const current = Math.floor(now / 1000 / STEP_SECONDS);
  let found = null;
  for (let w = -WINDOW; w <= WINDOW; w += 1) {            // check all three; no early exit (constant work)
    const step = current + w;
    const expected = hotp(secret, step);
    if (crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(clean)) && found === null) found = step;
  }
  if (found === null) return null;
  if (lastStep !== null && lastStep !== undefined && found <= Number(lastStep)) return null;
  return found;
}

function otpauthUrl(accountLabel, secretBase32) {
  const label = encodeURIComponent(`${ISSUER}:${accountLabel}`);
  const q = new URLSearchParams({ secret: secretBase32, issuer: ISSUER, algorithm: 'SHA1', digits: String(DIGITS), period: String(STEP_SECONDS) });
  return `otpauth://totp/${label}?${q.toString()}`;
}

// ---------- secret encryption (AES-256-GCM) ----------
function encryptSecret(plain) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', encKey, iv);
  const enc = Buffer.concat([c.update(String(plain), 'utf8'), c.final()]);
  return ['v1', iv.toString('base64'), c.getAuthTag().toString('base64'), enc.toString('base64')].join('.');
}
function decryptSecret(stored) {
  const [v, iv, tag, enc] = String(stored || '').split('.');
  if (v !== 'v1' || !iv || !tag || !enc) throw new Error('Bad secret format');
  const d = crypto.createDecipheriv('aes-256-gcm', encKey, Buffer.from(iv, 'base64'));
  d.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([d.update(Buffer.from(enc, 'base64')), d.final()]).toString('utf8');
}

// ---------- backup codes ----------
const BC_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const normaliseBackup = (c) => String(c || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const hashBackup = (c) => crypto.createHmac('sha256', hashKey).update(normaliseBackup(c)).digest('hex');

function generateBackupCodes(count = 8) {
  const plain = [];
  for (let i = 0; i < count; i += 1) {
    let s = '';
    for (let j = 0; j < 10; j += 1) s += BC_ALPHABET[crypto.randomInt(BC_ALPHABET.length)];
    plain.push(`${s.slice(0, 5)}-${s.slice(5)}`);
  }
  return { plain, hashes: plain.map(hashBackup) };
}
const looksLikeBackupCode = (c) => normaliseBackup(c).length === 10;

/** Returns the remaining hashes if the code matched (and removes it), else null. */
function consumeBackupCode(hashes, code) {
  const h = hashBackup(code);
  const list = Array.isArray(hashes) ? hashes : [];
  let idx = -1;
  list.forEach((x, i) => {
    if (x.length === h.length && crypto.timingSafeEqual(Buffer.from(x), Buffer.from(h)) && idx === -1) idx = i;
  });
  if (idx === -1) return null;
  return list.filter((_, i) => i !== idx);
}

module.exports = {
  generateSecret, verifyTotp, hotp, base32Encode, base32Decode, otpauthUrl,
  encryptSecret, decryptSecret,
  generateBackupCodes, consumeBackupCode, looksLikeBackupCode,
  STEP_SECONDS,
};
