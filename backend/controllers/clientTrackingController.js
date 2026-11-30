// ============================================================
// CLIENT TRACKING — public endpoints (no login)
// ============================================================
// A client proves who they are with TWO things: the reference code
// they were given AND the e-mail address on the request. Both are
// checked on every call, so there is no session or token to steal.
//
//   POST /api/public/track           look up a request + its messages
//   POST /api/public/track/message   send a follow-up message
//
// Rules this file follows:
//   • A wrong code and a wrong e-mail give the SAME answer, so nobody
//     can learn which codes exist.
//   • Only the fields listed below ever leave the server. admin_notes
//     (your private reject reasons), priority, phone, reviewer ids and
//     the client's e-mail are never returned.
//   • Failed lookups are counted per IP and per code (trackingLimiter).
// ============================================================

const pool = require('../config/db');
const { lookupGuard } = require('../middleware/trackingLimiter');

// SYS-2026-0042 (old), SYS-2026-K7M4QH (new), SYS-2026-483921 (old fallback)
const REF_RE = /^SYS-\d{4}-[A-Z0-9]{4,10}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const FOLLOW_UP_KINDS = ['message', 'question', 'change_request', 'issue'];
const MIN_MESSAGE = 5;
const MAX_MESSAGE = 2000;
const MAX_MESSAGES_PER_DAY = 10; // per request, across all IPs

// What the client sees for each internal status
const STATUS_INFO = {
  new:       { label: 'Received',       note: 'We have your request and will review it shortly.' },
  reviewing: { label: 'Under review',   note: 'Our team is reviewing your request.' },
  approved:  { label: 'Approved',       note: 'Your request is approved. We will be in touch about the next steps.' },
  rejected:  { label: 'Not proceeding', note: 'We are not able to take this request forward. Send us a message if you would like to talk about it.' },
  converted: { label: 'In development', note: 'Your system is now a project with our team.' },
};

const NOT_FOUND_MESSAGE =
  "We couldn't find a request that matches those details. Check the reference code and the e-mail address you used.";

// ---------- helpers ----------

// Plain text only: strips HTML tags/comments and control characters, keeps
// line breaks. The website shows it with textContent, but the admin
// dashboard may not, so the database never holds markup.
const cleanText = (value, max) => {
  if (typeof value !== 'string') return '';
  return value
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<\/?[a-zA-Z][^>]*>/g, '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, max);
};

const isMissingTable = (err) => err && err.code === '42P01';

const noStore = (res) => res.set('Cache-Control', 'no-store');

/**
 * Checks code + e-mail. Returns { row } on success, or { status, error }
 * ready to be sent. Failed attempts are counted here.
 */
async function authenticate(req) {
  const body = req.body || {};
  const refRaw = typeof body.reference_code === 'string' ? body.reference_code : '';
  const emailRaw = typeof body.email === 'string' ? body.email : '';

  const ref = refRaw.trim().toUpperCase();
  const email = emailRaw.trim().toLowerCase();

  if (!ref || !email) {
    return { status: 400, error: 'Please enter your reference code and e-mail address.' };
  }

  const wait = lookupGuard.blockedFor(req, REF_RE.test(ref) ? ref : null);
  if (wait > 0) {
    return { status: 429, error: 'Too many attempts. Please try again later.', retryAfter: wait };
  }

  if (!REF_RE.test(ref) || email.length > 254 || !EMAIL_RE.test(email)) {
    lookupGuard.fail(req, null);
    return { status: 404, error: NOT_FOUND_MESSAGE };
  }

  const { rows } = await pool.query(
    `SELECT id, reference_code, title, system_type, status, project_id, created_at, reviewed_at
       FROM system_requests
      WHERE reference_code = $1 AND LOWER(email) = $2
      ORDER BY id DESC
      LIMIT 1`,
    [ref, email]
  );

  if (rows.length === 0) {
    lookupGuard.fail(req, ref);
    return { status: 404, error: NOT_FOUND_MESSAGE };
  }
  return { row: rows[0] };
}

const sendFailure = (res, failure) => {
  if (failure.retryAfter) res.set('Retry-After', String(failure.retryAfter));
  return res.status(failure.status).json({ error: failure.error });
};

const publicMessage = (m) => ({
  id: m.id,
  sender: m.sender,
  kind: m.kind,
  body: m.body,
  created_at: m.created_at,
});

// ============================================================
// POST /api/public/track
// ============================================================
exports.trackRequest = async (req, res) => {
  noStore(res);

  try {
    const auth = await authenticate(req);
    if (!auth.row) return sendFailure(res, auth);
    const r = auth.row;

    const key = STATUS_INFO[r.status] ? r.status : 'new';

    // Linked project (only once the request has been converted)
    let project = null;
    if (key === 'converted' && r.project_id) {
      const { rows } = await pool.query(
        'SELECT status, live_url, last_updated FROM projects WHERE id = $1',
        [r.project_id]
      );
      if (rows[0]) {
        project = {
          status: rows[0].status,
          live_url: rows[0].live_url,
          last_updated: rows[0].last_updated,
        };
      }
    }

    // Message thread. If the migration has not been run yet, show an empty
    // thread and switch messaging off instead of failing the whole page.
    let messages = [];
    let canMessage = true;
    try {
      const { rows } = await pool.query(
        `SELECT id, sender, kind, body, created_at
           FROM system_request_messages
          WHERE request_id = $1
          ORDER BY created_at ASC, id ASC
          LIMIT 200`,
        [r.id]
      );
      messages = rows.map(publicMessage);
    } catch (err) {
      if (!isMissingTable(err)) throw err;
      canMessage = false;
      console.error('system_request_messages table is missing. Run migrations/001_client_followup.sql');
    }

    res.json({
      request: {
        reference_code: r.reference_code,
        title: r.title,
        system_type: r.system_type,
        status: key,
        status_label: STATUS_INFO[key].label,
        status_note: STATUS_INFO[key].note,
        submitted_at: r.created_at,
        updated_at: r.reviewed_at || r.created_at,
      },
      project,
      messages,
      can_message: canMessage,
    });
  } catch (err) {
    console.error('Track request failed:', err);
    res.status(500).json({ error: 'Something went wrong. Please try again.' });
  }
};

// ============================================================
// POST /api/public/track/message
// ============================================================
exports.sendFollowUp = async (req, res) => {
  noStore(res);
  const body = req.body || {};

  // Honeypot: bots fill the hidden "website" field. Pretend it worked.
  if (typeof body.website === 'string' && body.website.trim() !== '') {
    console.warn(`[SPAM] Follow-up honeypot triggered from ${req.ip}`);
    return res.status(201).json({ ok: true });
  }

  const kind = FOLLOW_UP_KINDS.includes(body.kind) ? body.kind : 'message';
  const text = cleanText(body.message, MAX_MESSAGE);
  if (text.length < MIN_MESSAGE) {
    return res.status(400).json({
      error: `Please write at least ${MIN_MESSAGE} characters.`,
    });
  }

  try {
    const auth = await authenticate(req);
    if (!auth.row) return sendFailure(res, auth);
    const r = auth.row;

    // Daily cap for this one request (stops a flood from many IPs)
    const { rows: counts } = await pool.query(
      `SELECT COUNT(*)::int AS n
         FROM system_request_messages
        WHERE request_id = $1 AND sender = 'client'
          AND created_at > NOW() - INTERVAL '24 hours'`,
      [r.id]
    );
    if (counts[0].n >= MAX_MESSAGES_PER_DAY) {
      return res.status(429).json({
        error: 'You have reached the daily message limit. Please contact us directly if it is urgent.',
      });
    }

    // Double-tap protection: same text as the latest client message
    const { rows: last } = await pool.query(
      `SELECT id, sender, kind, body, created_at
         FROM system_request_messages
        WHERE request_id = $1 AND sender = 'client'
        ORDER BY id DESC
        LIMIT 1`,
      [r.id]
    );
    if (last[0] && last[0].body === text &&
        Date.now() - new Date(last[0].created_at).getTime() < 10 * 60 * 1000) {
      return res.status(200).json({ message: publicMessage(last[0]) });
    }

    const { rows } = await pool.query(
      `INSERT INTO system_request_messages (request_id, sender, kind, body)
       VALUES ($1, 'client', $2, $3)
       RETURNING id, sender, kind, body, created_at`,
      [r.id, kind, text]
    );

    res.status(201).json({ message: publicMessage(rows[0]) });
  } catch (err) {
    if (isMissingTable(err)) {
      console.error('system_request_messages table is missing. Run migrations/001_client_followup.sql');
      return res.status(503).json({ error: 'Messaging is not available right now. Please contact us directly.' });
    }
    console.error('Send follow-up failed:', err);
    res.status(500).json({ error: 'Could not send your message. Please try again.' });
  }
};
