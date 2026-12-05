const rateLimit = require('express-rate-limit');

const make = (windowMs, max, error) =>
  rateLimit({
    windowMs,
    max,
    message: { error },
    standardHeaders: true,
    legacyHeaders: false,
  });

// Strict rate limit for login attempts
exports.loginLimiter = make(15 * 60 * 1000, 10, 'Too many login attempts. Please try again in 15 minutes.');

// General rate limit for other routes
exports.generalLimiter = make(60 * 1000, 300, 'Too many requests. Please slow down.');

// ---------- QR login ----------
// Starting a QR login (one per time the QR button is pressed)
exports.qrSessionLimiter = make(15 * 60 * 1000, 20, 'Too many QR login requests. Please try again later.');

// The laptop checks every 2 seconds for up to 2 minutes (about 60 calls per login)
exports.qrStatusLimiter = make(15 * 60 * 1000, 300, 'Too many requests. Please slow down.');

// PIN guesses on the phone. The 6-digit PIN has only 1,000,000 possibilities,
// so this must stay tight (the controller adds its own lock on top).
exports.qrApproveLimiter = make(15 * 60 * 1000, 20, 'Too many attempts. Please try again in 15 minutes.');
// ---------- two-step verification ----------
// 6-digit codes: tight limit, plus a per-account lock in the controller.
exports.mfaLimiter = make(15 * 60 * 1000, 15, 'Too many verification attempts. Please try again in 15 minutes.');

// QR approval from a signed-in phone (the 4-digit match code)
exports.qrInfoLimiter = make(15 * 60 * 1000, 60, 'Too many requests. Please slow down.');

// Password changes
exports.passwordLimiter = make(15 * 60 * 1000, 10, 'Too many attempts. Please try again later.');
