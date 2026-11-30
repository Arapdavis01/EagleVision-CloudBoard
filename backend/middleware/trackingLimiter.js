// ============================================================
// RATE LIMITS FOR THE CLIENT TRACKING PAGE
// ============================================================
// Separate from spamProtection.js on purpose: a client checking
// their status must not use up the 5-per-hour form-submission budget.
//
// All counters live in memory (same trade-off as spamProtection.js):
// they reset when Render restarts the service. The e-mail check on
// every lookup is the real protection; these limits slow down abuse.
// ============================================================

const MINUTE = 60 * 1000;

const clientIp = (req) => req.ip || (req.socket && req.socket.remoteAddress) || 'unknown';

// Remove expired entries now and then so the Map cannot grow forever
const sweep = (store, windowMs) => {
  const timer = setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of store.entries()) {
      if (now - entry.start > windowMs) store.delete(key);
    }
  }, 10 * MINUTE);
  if (timer.unref) timer.unref(); // never keep the process alive for this
};

// ---------- 1. Plain request limiter (fixed window, per IP) ----------
function createLimiter({ windowMs, max, message }) {
  const store = new Map();
  sweep(store, windowMs);

  return (req, res, next) => {
    const key = clientIp(req);
    const now = Date.now();
    let entry = store.get(key);

    if (!entry || now - entry.start > windowMs) {
      entry = { start: now, count: 0 };
      store.set(key, entry);
    }
    entry.count += 1;

    if (entry.count > max) {
      const retryAfter = Math.max(1, Math.ceil((entry.start + windowMs - now) / 1000));
      res.set('Retry-After', String(retryAfter));
      return res.status(429).json({ error: message, retry_after: retryAfter });
    }
    next();
  };
}

// ---------- 2. Failed-lookup guard ----------
// Counts only FAILED lookups, per IP and per reference code, so that
// nobody can guess e-mail addresses against a reference code.
function createFailureGuard({ ipMax, ipWindowMs, codeMax, codeWindowMs }) {
  const ipStore = new Map();
  const codeStore = new Map();
  sweep(ipStore, ipWindowMs);
  sweep(codeStore, codeWindowMs);

  const over = (store, key, max, windowMs) => {
    const entry = store.get(key);
    if (!entry) return 0;
    const now = Date.now();
    if (now - entry.start > windowMs) {
      store.delete(key);
      return 0;
    }
    return entry.count >= max ? Math.ceil((entry.start + windowMs - now) / 1000) : 0;
  };

  const bump = (store, key, windowMs) => {
    const now = Date.now();
    const entry = store.get(key);
    if (!entry || now - entry.start > windowMs) store.set(key, { start: now, count: 1 });
    else entry.count += 1;
  };

  return {
    /** Seconds the caller must wait, or 0 when allowed. */
    blockedFor(req, code) {
      const a = over(ipStore, clientIp(req), ipMax, ipWindowMs);
      const b = code ? over(codeStore, code, codeMax, codeWindowMs) : 0;
      return Math.max(a, b);
    },
    fail(req, code) {
      bump(ipStore, clientIp(req), ipWindowMs);
      if (code) bump(codeStore, code, codeWindowMs);
    },
  };
}

module.exports = {
  // Looking up a request: 40 per 15 minutes per IP
  trackLimiter: createLimiter({
    windowMs: 15 * MINUTE,
    max: 40,
    message: 'Too many requests. Please try again in a few minutes.',
  }),
  // Sending a follow-up message: 8 per hour per IP
  messageLimiter: createLimiter({
    windowMs: 60 * MINUTE,
    max: 8,
    message: 'Too many messages. Please try again later or contact us directly.',
  }),
  // Wrong reference code / e-mail: 8 per 15 min per IP, 10 per hour per code
  lookupGuard: createFailureGuard({
    ipMax: 8,
    ipWindowMs: 15 * MINUTE,
    codeMax: 10,
    codeWindowMs: 60 * MINUTE,
  }),
};
