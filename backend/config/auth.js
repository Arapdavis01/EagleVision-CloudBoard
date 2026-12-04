// ============================================================
// AUTH CONFIG
// ============================================================
// JWT_SECRET must be set on the server (Render -> Environment).
// Anyone who knows the secret can create a valid admin login, so the
// old built-in fallback ('fallback_secret') has been removed.
// Make one with:  node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"
const IS_PROD = process.env.NODE_ENV === 'production';
const secret = process.env.JWT_SECRET;

if (!secret || secret === 'fallback_secret') {
  if (IS_PROD) {
    // Refuse to start rather than run with a guessable secret.
    throw new Error('JWT_SECRET is missing. Set it in the Render environment before deploying.');
  }
  console.warn('[auth] JWT_SECRET is not set - using an insecure development secret.');
} else if (secret.length < 32) {
  console.warn('[auth] JWT_SECRET is shorter than 32 characters. Please use a longer random value.');
}

module.exports = {
  jwtSecret: secret && secret !== 'fallback_secret' ? secret : 'dev-only-insecure-secret',
  jwtExpiresIn: '2h',
};
