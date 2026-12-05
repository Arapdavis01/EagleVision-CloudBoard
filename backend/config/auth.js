// ============================================================
// AUTH CONFIG
// ============================================================
// JWT_SECRET must be set on the server (Render -> Environment).
// Anyone who knows the secret can create a valid login, so there is no built-in fallback.
// Make one with:  node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"
const crypto = require('crypto');

const IS_PROD = process.env.NODE_ENV === 'production';
const secret = process.env.JWT_SECRET;

if (!secret || secret === 'fallback_secret') {
  if (IS_PROD) {
    throw new Error('JWT_SECRET is missing. Set it in the Render environment before deploying.');
  }
  console.warn('[auth] JWT_SECRET is not set - using an insecure development secret.');
} else if (secret.length < 32) {
  console.warn('[auth] JWT_SECRET is shorter than 32 characters. Please use a longer random value.');
}

const jwtSecret = secret && secret !== 'fallback_secret' ? secret : 'dev-only-insecure-secret';

// A second, different key for the short "step 2" and "set up two-step" tokens.
// Because the key differs, those tokens can NEVER be accepted as a real login anywhere.
const mfaTokenSecret = Buffer.from(
  crypto.hkdfSync('sha256', jwtSecret, 'qoech-eaglevision', 'mfa-step-token-v1', 32)
).toString('hex');

module.exports = {
  jwtSecret,
  mfaTokenSecret,
  jwtExpiresIn: '2h',
  // When 'true', every account must set up an authenticator app before it can sign in.
  // Leave it unset until the new login screens are deployed.
  requireTwoFactor: String(process.env.REQUIRE_2FA || '').toLowerCase() === 'true',
};
