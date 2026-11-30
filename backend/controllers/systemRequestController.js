const pool = require('../config/db');
const { generateReferenceCode } = require('../services/referenceCodeService');

// ============================================================
// Shared helpers
// ============================================================

// The only values the dashboard and the public tracking page understand.
const VALID_STATUSES = ['new', 'reviewing', 'approved', 'rejected', 'converted'];
const VALID_PRIORITIES = ['low', 'medium', 'high'];

// Same limits as the website form (js/modules/wizard.js). The browser already
// enforces them, so anything longer comes from a script, not a visitor.
const FIELD_LIMITS = {
  full_name: 100,
  email: 150,
  phone: 20,
  company: 100,
  location: 100,
  system_type: 50,
  title: 150,
  description: 2000,
  features: 2000,
  target_users: 200,
  budget_range: 50,
  timeline: 50,
  reference_urls: 500,
  attachment_url: 500,
  source: 40,
};

// Plain text only: removes HTML tags/comments and control characters.
const cleanText = (value) =>
  String(value)
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<\/?[a-zA-Z][^>]*>/g, '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .trim();

const isId = (value) => /^\d{1,9}$/.test(String(value));
const isMissingTable = (err) => err && err.code === '42P01';

// ============================================================
// PUBLIC — Submit a new system request (no auth)
// ============================================================
exports.submitRequest = async (req, res) => {
  const body = req.body || {};

  // Every field must be text (or empty) and within its limit.
  const clean = {};
  for (const [field, max] of Object.entries(FIELD_LIMITS)) {
    const raw = body[field];
    if (raw === undefined || raw === null || raw === '') {
      clean[field] = '';
      continue;
    }
    if (typeof raw !== 'string') {
      return res.status(400).json({ error: 'Invalid submission.' });
    }
    const value = cleanText(raw);
    if (value.length > max) {
      return res.status(400).json({ error: 'One of the fields is too long. Please shorten it and try again.' });
    }
    clean[field] = value;
  }

  const { full_name, email, system_type, title, description } = clean;

  // Validate required fields
  if (!full_name || !email || !system_type || !title || !description) {
    return res.status(400).json({
      error: 'Please fill in all required fields.',
    });
  }

  // Basic email validation
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return res.status(400).json({ error: 'Invalid email address.' });
  }

  // Stored in lower case so the tracking page can match it reliably
  const emailLower = email.toLowerCase();

  try {
    // Generate a unique reference code. If two people ever get the same one
    // (the UNIQUE index rejects the second), try again with a fresh code.
    let rows;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const referenceCode = await generateReferenceCode();
      try {
        ({ rows } = await pool.query(
          `INSERT INTO system_requests
            (reference_code, full_name, email, phone, company, location,
             system_type, title, description, features, target_users,
             budget_range, timeline, reference_urls, attachment_url, source)
           VALUES
            ($1, $2, $3, $4, $5, $6,
             $7, $8, $9, $10, $11,
             $12, $13, $14, $15, $16)
           RETURNING id, reference_code, created_at`,
          [
            referenceCode,
            full_name,
            emailLower,
            clean.phone || null,
            clean.company || null,
            clean.location || null,
            system_type,
            title,
            description,
            clean.features || null,
            clean.target_users || null,
            clean.budget_range || null,
            clean.timeline || null,
            clean.reference_urls || null,
            clean.attachment_url || null,
            clean.source || 'website',
          ]
        ));
        break;
      } catch (err) {
        const clash = err && err.code === '23505' && attempt < 3;
        if (!clash) throw err;
      }
    }

    res.status(201).json({
      reference_code: rows[0].reference_code,
      message: 'Request received. We will be in touch shortly.',
    });
  } catch (err) {
    console.error('Failed to submit system request:', err);
    res.status(500).json({ error: 'Failed to submit request. Please try again.' });
  }
};

// ============================================================
// ADMIN — Get all requests (with filters)
// ============================================================
exports.getAllRequests = async (req, res) => {
  const { status, priority, search, project_id, sort } = req.query;

  // Number of client messages the team has not opened yet
  const UNREAD_SQL = `,
           (SELECT COUNT(*)::int FROM system_request_messages m
             WHERE m.request_id = sr.id AND m.sender = 'client' AND m.read_at IS NULL
           ) AS unread_messages`;

  const build = (withUnread) => {
    let query = `
    SELECT sr.*,
           p.name AS project_name${withUnread ? UNREAD_SQL : ''}
    FROM system_requests sr
    LEFT JOIN projects p ON sr.project_id = p.id
    WHERE 1=1
  `;
    const params = [];

    if (status && status !== 'all') {
      params.push(status);
      query += ` AND sr.status = $${params.length}`;
    }

    if (priority && priority !== 'all') {
      params.push(priority);
      query += ` AND sr.priority = $${params.length}`;
    }

    if (project_id) {
      params.push(project_id);
      query += ` AND sr.project_id = $${params.length}`;
    }

    if (search) {
      params.push(`%${search}%`);
      query += ` AND (
      sr.reference_code ILIKE $${params.length}
      OR sr.full_name ILIKE $${params.length}
      OR sr.email ILIKE $${params.length}
      OR sr.company ILIKE $${params.length}
      OR sr.title ILIKE $${params.length}
    )`;
    }

    // Sorting
    switch (sort) {
      case 'oldest':
        query += ` ORDER BY sr.created_at ASC`;
        break;
      case 'priority':
        query += ` ORDER BY
        CASE sr.priority WHEN 'high' THEN 1 WHEN 'medium' THEN 2 WHEN 'low' THEN 3 END,
        sr.created_at DESC`;
        break;
      default:
        query += ` ORDER BY sr.created_at DESC`;
    }
    return { query, params };
  };

  try {
    let result;
    try {
      const q = build(true);
      result = await pool.query(q.query, q.params);
    } catch (err) {
      // Messages table not created yet: keep the dashboard working without counts
      if (!isMissingTable(err)) throw err;
      const q = build(false);
      result = await pool.query(q.query, q.params);
    }
    res.json(result.rows);
  } catch (err) {
    console.error('Failed to fetch system requests:', err);
    res.status(500).json({ error: 'Failed to fetch requests.' });
  }
};

// ============================================================
// ADMIN — Get a single request
// ============================================================
exports.getRequest = async (req, res) => {
  const { id } = req.params;

  if (!isId(id)) return res.status(404).json({ error: 'Request not found.' });

  try {
    const { rows } = await pool.query(
      `SELECT sr.*, p.name AS project_name
       FROM system_requests sr
       LEFT JOIN projects p ON sr.project_id = p.id
       WHERE sr.id = $1`,
      [id]
    );

    if (rows.length === 0) {
      return res.status(404).json({ error: 'Request not found.' });
    }

    res.json(rows[0]);
  } catch (err) {
    console.error('Failed to fetch request:', err);
    res.status(500).json({ error: 'Failed to fetch request.' });
  }
};

// ============================================================
// ADMIN — Update a request (status, priority, admin_notes)
// ============================================================
exports.updateRequest = async (req, res) => {
  const { id } = req.params;
  const { status, priority, admin_notes } = req.body || {};

  if (!isId(id)) return res.status(404).json({ error: 'Request not found.' });

  // Only the known values are accepted, so a typo can never hide a request
  // from the dashboard or from the client's tracking page.
  if (status !== undefined && !VALID_STATUSES.includes(status)) {
    return res.status(400).json({ error: `Status must be one of: ${VALID_STATUSES.join(', ')}.` });
  }
  if (priority !== undefined && priority !== null && !VALID_PRIORITIES.includes(priority)) {
    return res.status(400).json({ error: `Priority must be one of: ${VALID_PRIORITIES.join(', ')}.` });
  }

  try {
    const updates = [];
    const params = [];

    if (status !== undefined) {
      params.push(status);
      updates.push(`status = $${params.length}`);
    }
    if (priority !== undefined) {
      params.push(priority);
      updates.push(`priority = $${params.length}`);
    }
    if (admin_notes !== undefined) {
      params.push(admin_notes);
      updates.push(`admin_notes = $${params.length}`);
    }

    if (updates.length === 0) {
      return res.status(400).json({ error: 'No fields to update.' });
    }

    params.push(id);
    const { rows } = await pool.query(
      `UPDATE system_requests
       SET ${updates.join(', ')},
           reviewed_at = NOW()
       WHERE id = $${params.length}
       RETURNING *`,
      params
    );

    if (rows.length === 0) {
      return res.status(404).json({ error: 'Request not found.' });
    }

    res.json(rows[0]);
  } catch (err) {
    console.error('Failed to update request:', err);
    res.status(500).json({ error: 'Failed to update request.' });
  }
};

// ============================================================
// ADMIN — Approve a request (quick action)
// ============================================================
exports.approveRequest = async (req, res) => {
  const { id } = req.params;

  if (!isId(id)) return res.status(404).json({ error: 'Request not found.' });

  try {
    const { rows } = await pool.query(
      `UPDATE system_requests
       SET status = 'approved',
           reviewed_at = NOW(),
           reviewed_by = $1
       WHERE id = $2
       RETURNING *`,
      [req.adminId, id]
    );

    if (rows.length === 0) {
      return res.status(404).json({ error: 'Request not found.' });
    }

    res.json(rows[0]);
  } catch (err) {
    console.error('Failed to approve request:', err);
    res.status(500).json({ error: 'Failed to approve request.' });
  }
};

// ============================================================
// ADMIN — Reject a request
// ============================================================
// `reason` is saved in admin_notes, which is PRIVATE: the client never sees it.
// To tell the client why, post a message (POST /:id/messages).
exports.rejectRequest = async (req, res) => {
  const { id } = req.params;
  const { reason } = req.body || {};

  if (!isId(id)) return res.status(404).json({ error: 'Request not found.' });

  try {
    const { rows } = await pool.query(
      `UPDATE system_requests
       SET status = 'rejected',
           admin_notes = COALESCE($1, admin_notes),
           reviewed_at = NOW(),
           reviewed_by = $2
       WHERE id = $3
       RETURNING *`,
      [reason || null, req.adminId, id]
    );

    if (rows.length === 0) {
      return res.status(404).json({ error: 'Request not found.' });
    }

    res.json(rows[0]);
  } catch (err) {
    console.error('Failed to reject request:', err);
    res.status(500).json({ error: 'Failed to reject request.' });
  }
};

// ============================================================
// ADMIN — Mark request as converted to a project
// ============================================================
exports.markAsConverted = async (req, res) => {
  const { id } = req.params;
  const { project_id } = req.body || {};

  if (!isId(id)) return res.status(404).json({ error: 'Request not found.' });

  if (!project_id) {
    return res.status(400).json({ error: 'Project ID is required.' });
  }
  if (!isId(project_id)) {
    return res.status(400).json({ error: 'Project ID is not valid.' });
  }

  try {
    const { rows } = await pool.query(
      `UPDATE system_requests
       SET status = 'converted',
           project_id = $1,
           reviewed_at = NOW(),
           reviewed_by = $2
       WHERE id = $3
       RETURNING *`,
      [project_id, req.adminId, id]
    );

    if (rows.length === 0) {
      return res.status(404).json({ error: 'Request not found.' });
    }

    res.json(rows[0]);
  } catch (err) {
    console.error('Failed to mark request as converted:', err);
    res.status(500).json({ error: 'Failed to update request.' });
  }
};

// ============================================================
// ADMIN — Delete a request
// ============================================================
exports.deleteRequest = async (req, res) => {
  const { id } = req.params;

  if (!isId(id)) return res.status(404).json({ error: 'Request not found.' });

  try {
    const { rowCount } = await pool.query(
      'DELETE FROM system_requests WHERE id = $1',
      [id]
    );

    if (rowCount === 0) {
      return res.status(404).json({ error: 'Request not found.' });
    }

    res.json({ message: 'Request deleted.' });
  } catch (err) {
    console.error('Failed to delete request:', err);
    res.status(500).json({ error: 'Failed to delete request.' });
  }
};

// ============================================================
// ADMIN — Stats for dashboard
// ============================================================
exports.getStats = async (req, res) => {
  try {
    const { rows } = await pool.query(`
      SELECT
        COUNT(*) AS total,
        COUNT(*) FILTER (WHERE status = 'new') AS new_count,
        COUNT(*) FILTER (WHERE status = 'reviewing') AS reviewing,
        COUNT(*) FILTER (WHERE status = 'approved') AS approved,
        COUNT(*) FILTER (WHERE status = 'rejected') AS rejected,
        COUNT(*) FILTER (WHERE status = 'converted') AS converted,
        COUNT(*) FILTER (WHERE priority = 'high' AND status != 'converted') AS high_priority,
        COUNT(*) FILTER (WHERE created_at >= NOW() - INTERVAL '7 days') AS new_this_week
      FROM system_requests
    `);

    const stats = rows[0];

    // Unread client messages (0 until the messages table exists)
    stats.unread_messages = 0;
    try {
      const unread = await pool.query(
        `SELECT COUNT(*)::int AS n
           FROM system_request_messages
          WHERE sender = 'client' AND read_at IS NULL`
      );
      stats.unread_messages = unread.rows[0].n;
    } catch (err) {
      if (!isMissingTable(err)) throw err;
    }

    res.json(stats);
  } catch (err) {
    console.error('Failed to fetch request stats:', err);
    res.status(500).json({ error: 'Failed to fetch stats.' });
  }
};

// ============================================================
// ADMIN — Read the conversation for one request
// ============================================================
// Opening the thread marks the client's messages as read.
exports.getMessages = async (req, res) => {
  const { id } = req.params;

  if (!isId(id)) return res.status(404).json({ error: 'Request not found.' });

  try {
    const { rows } = await pool.query(
      `SELECT id, request_id, sender, kind, body, created_at, read_at
         FROM system_request_messages
        WHERE request_id = $1
        ORDER BY created_at ASC, id ASC`,
      [id]
    );

    await pool.query(
      `UPDATE system_request_messages
          SET read_at = NOW()
        WHERE request_id = $1 AND sender = 'client' AND read_at IS NULL`,
      [id]
    );

    res.json(rows);
  } catch (err) {
    if (isMissingTable(err)) {
      return res.status(503).json({ error: 'Messages are not set up yet. Run migrations/001_client_followup.sql.' });
    }
    console.error('Failed to fetch messages:', err);
    res.status(500).json({ error: 'Failed to fetch messages.' });
  }
};

// ============================================================
// ADMIN — Reply to the client (shown on their tracking page)
// ============================================================
// Body: { "body": "text", "kind": "reply" | "update" }
// Everything posted here is visible to the client. Use admin_notes for
// anything private.
exports.postMessage = async (req, res) => {
  const { id } = req.params;
  const { body, kind } = req.body || {};

  if (!isId(id)) return res.status(404).json({ error: 'Request not found.' });

  const text = typeof body === 'string' ? cleanText(body) : '';
  if (text.length < 1 || text.length > 4000) {
    return res.status(400).json({ error: 'Message must be between 1 and 4000 characters.' });
  }
  const messageKind = kind === 'update' ? 'update' : 'reply';

  try {
    const { rows: exists } = await pool.query(
      'SELECT id FROM system_requests WHERE id = $1',
      [id]
    );
    if (exists.length === 0) {
      return res.status(404).json({ error: 'Request not found.' });
    }

    const { rows } = await pool.query(
      `INSERT INTO system_request_messages (request_id, sender, kind, body)
       VALUES ($1, 'team', $2, $3)
       RETURNING id, request_id, sender, kind, body, created_at, read_at`,
      [id, messageKind, text]
    );

    res.status(201).json(rows[0]);
  } catch (err) {
    if (isMissingTable(err)) {
      return res.status(503).json({ error: 'Messages are not set up yet. Run migrations/001_client_followup.sql.' });
    }
    console.error('Failed to post message:', err);
    res.status(500).json({ error: 'Failed to send message.' });
  }
};
