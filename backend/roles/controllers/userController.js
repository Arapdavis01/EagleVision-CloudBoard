// ============================================================
// PEOPLE MANAGEMENT  (owner only - enforced in server.js with authorize('users'))
// ============================================================
const bcrypt = require('bcrypt');
const crypto = require('crypto');
const pool = require('../config/db');
const { ROLES } = require('../config/roles');
const { _internals } = require('./authController');
const { normalisePhone, passwordProblem } = _internals;

const COLS = `id, email, full_name, phone, staff_id, role, is_active, must_change_password,
              totp_enabled, last_login_at, created_at`;
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/;
const STAFF_RE = /^[A-Za-z0-9-]{2,20}$/;
const ALPHA = 'ABCDEFGHJKMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';

const tempPassword = () => {
  let s = '';
  for (let i = 0; i < 12; i += 1) s += ALPHA[crypto.randomInt(ALPHA.length)];
  return `${s}7`;                                   // guarantees a digit
};
const audit = (adminId, action, details) =>
  pool.query('INSERT INTO admin_audit_logs (admin_id, action, details) VALUES ($1, $2, $3)', [adminId, action, details])
    .catch((e) => console.error('Audit log insert failed:', e));
const isId = (v) => /^\d{1,10}$/.test(String(v));
const clean = (v, max) => String(v == null ? '' : v).trim().slice(0, max);

async function activeOwnerCount(excludeId) {
  const { rows } = await pool.query(`SELECT COUNT(*)::int AS n FROM admins WHERE role = 'owner' AND is_active AND id <> $1`, [excludeId || 0]);
  return rows[0].n;
}

function validatePerson(body, { partial = false } = {}) {
  const out = {};
  if (!partial || body.email !== undefined) {
    const e = clean(body.email, 254).toLowerCase();
    if (!EMAIL_RE.test(e)) return { error: 'Enter a valid e-mail address.' };
    out.email = e;
  }
  if (!partial || body.full_name !== undefined) {
    const n = clean(body.full_name, 100);
    if (!n) return { error: 'Enter the full name.' };
    out.full_name = n;
  }
  if (body.phone !== undefined) {
    if (body.phone === '' || body.phone === null) out.phone = null;
    else { const p = normalisePhone(body.phone); if (!p) return { error: 'Enter a Kenyan number like 0712 345 678.' }; out.phone = p; }
  }
  if (body.staff_id !== undefined) {
    if (body.staff_id === '' || body.staff_id === null) out.staff_id = null;
    else { const s = clean(body.staff_id, 20).toUpperCase(); if (!STAFF_RE.test(s)) return { error: 'Staff ID may contain letters, numbers and dashes only.' }; out.staff_id = s; }
  }
  if (!partial || body.role !== undefined) {
    if (!ROLES.includes(body.role)) return { error: 'Choose a role: owner, admin, staff or viewer.' };
    out.role = body.role;
  }
  return { value: out };
}

const dupMessage = (err) => {
  if (err.code !== '23505') return null;
  if (/phone/.test(err.constraint || err.detail || '')) return 'That phone number is already used.';
  if (/staff/.test(err.constraint || err.detail || '')) return 'That staff ID is already used.';
  return 'That e-mail is already used.';
};

exports.list = async (req, res) => {
  try {
    const { rows } = await pool.query(`SELECT ${COLS} FROM admins ORDER BY is_active DESC, role, full_name NULLS LAST, id`);
    res.json({ users: rows });
  } catch (err) { console.error(err); res.status(500).json({ error: 'Server error' }); }
};

exports.create = async (req, res) => {
  const v = validatePerson(req.body);
  if (v.error) return res.status(400).json({ error: v.error });
  const d = v.value;
  const temp = tempPassword();
  try {
    const hash = await bcrypt.hash(temp, 10);
    const { rows } = await pool.query(
      `INSERT INTO admins (email, password_hash, full_name, phone, staff_id, role, must_change_password)
       VALUES ($1, $2, $3, $4, $5, $6, TRUE) RETURNING ${COLS}`,
      [d.email, hash, d.full_name, d.phone || null, d.staff_id || null, d.role]);
    audit(req.adminId, 'USER_CREATED', `Added ${d.email} as ${d.role}`);
    // The temporary password is shown ONCE. They must change it at first sign-in.
    res.status(201).json({ user: rows[0], temporary_password: temp });
  } catch (err) {
    const m = dupMessage(err);
    if (m) return res.status(409).json({ error: m });
    console.error(err); res.status(500).json({ error: 'Server error' });
  }
};

exports.update = async (req, res) => {
  if (!isId(req.params.id)) return res.status(400).json({ error: 'Invalid id.' });
  const id = Number(req.params.id);
  const v = validatePerson(req.body, { partial: true });
  if (v.error) return res.status(400).json({ error: v.error });
  const d = v.value;
  const active = req.body.is_active;
  try {
    const { rows: cur } = await pool.query('SELECT id, role, is_active FROM admins WHERE id = $1', [id]);
    if (!cur[0]) return res.status(404).json({ error: 'Person not found.' });
    const becomesNonOwner = (d.role && d.role !== 'owner') || active === false;
    if (cur[0].role === 'owner' && cur[0].is_active && becomesNonOwner) {
      if (id === req.adminId) return res.status(400).json({ error: 'You cannot lower or switch off your own owner access.' });
      if ((await activeOwnerCount(id)) < 1) return res.status(400).json({ error: 'There must always be at least one active owner.' });
    }
    if (id === req.adminId && active === false) return res.status(400).json({ error: 'You cannot switch yourself off.' });

    const sets = []; const vals = [id];
    const add = (col, val) => { vals.push(val); sets.push(`${col} = $${vals.length}`); };
    for (const k of ['email', 'full_name', 'phone', 'staff_id', 'role']) if (d[k] !== undefined) add(k, d[k]);
    if (typeof active === 'boolean') add('is_active', active);
    if (!sets.length) return res.status(400).json({ error: 'Nothing to change.' });
    // A role change or switching someone off takes effect straight away
    if (d.role !== undefined || active === false || d.email !== undefined) sets.push('token_version = token_version + 1');
    const { rows } = await pool.query(`UPDATE admins SET ${sets.join(', ')} WHERE id = $1 RETURNING ${COLS}`, vals);
    audit(req.adminId, 'USER_UPDATED', `Changed #${id}: ${Object.keys(d).concat(typeof active === 'boolean' ? ['is_active'] : []).join(', ')}`);
    res.json({ user: rows[0] });
  } catch (err) {
    const m = dupMessage(err);
    if (m) return res.status(409).json({ error: m });
    console.error(err); res.status(500).json({ error: 'Server error' });
  }
};

exports.resetPassword = async (req, res) => {
  if (!isId(req.params.id)) return res.status(400).json({ error: 'Invalid id.' });
  const temp = tempPassword();
  try {
    const hash = await bcrypt.hash(temp, 10);
    const { rowCount } = await pool.query(
      `UPDATE admins SET password_hash = $2, must_change_password = TRUE, token_version = token_version + 1,
              failed_logins = 0, locked_until = NULL WHERE id = $1`, [Number(req.params.id), hash]);
    if (!rowCount) return res.status(404).json({ error: 'Person not found.' });
    audit(req.adminId, 'PASSWORD_RESET', `Reset password for #${req.params.id}`);
    res.json({ temporary_password: temp });
  } catch (err) { console.error(err); res.status(500).json({ error: 'Server error' }); }
};

// Lost phone: remove the authenticator so they set a new one at next sign-in
exports.resetTwoFactor = async (req, res) => {
  if (!isId(req.params.id)) return res.status(400).json({ error: 'Invalid id.' });
  try {
    const { rowCount } = await pool.query(
      `UPDATE admins SET totp_secret = NULL, totp_enabled = FALSE, totp_last_step = NULL, backup_codes = '[]'::jsonb,
              token_version = token_version + 1, failed_logins = 0, locked_until = NULL WHERE id = $1`, [Number(req.params.id)]);
    if (!rowCount) return res.status(404).json({ error: 'Person not found.' });
    audit(req.adminId, 'TWO_FACTOR_RESET', `Removed authenticator for #${req.params.id}`);
    res.json({ message: 'Authenticator removed. They will set up a new one at next sign-in.' });
  } catch (err) { console.error(err); res.status(500).json({ error: 'Server error' }); }
};

exports.signOutEverywhere = async (req, res) => {
  if (!isId(req.params.id)) return res.status(400).json({ error: 'Invalid id.' });
  try {
    const { rowCount } = await pool.query('UPDATE admins SET token_version = token_version + 1 WHERE id = $1', [Number(req.params.id)]);
    if (!rowCount) return res.status(404).json({ error: 'Person not found.' });
    audit(req.adminId, 'SIGNED_OUT', `Signed #${req.params.id} out everywhere`);
    res.json({ message: 'Signed out everywhere.' });
  } catch (err) { console.error(err); res.status(500).json({ error: 'Server error' }); }
};

exports.remove = async (req, res) => {
  if (!isId(req.params.id)) return res.status(400).json({ error: 'Invalid id.' });
  const id = Number(req.params.id);
  if (id === req.adminId) return res.status(400).json({ error: 'You cannot remove yourself.' });
  try {
    const { rows } = await pool.query('SELECT role, is_active, email FROM admins WHERE id = $1', [id]);
    if (!rows[0]) return res.status(404).json({ error: 'Person not found.' });
    if (rows[0].role === 'owner' && rows[0].is_active && (await activeOwnerCount(id)) < 1) {
      return res.status(400).json({ error: 'There must always be at least one active owner.' });
    }
    await pool.query('DELETE FROM admins WHERE id = $1', [id]);
    audit(req.adminId, 'USER_REMOVED', `Removed ${rows[0].email}`);
    res.json({ message: 'Removed.' });
  } catch (err) {
    if (err.code === '23503') return res.status(409).json({ error: 'This person has history in the system. Switch them off instead of removing.' });
    console.error(err); res.status(500).json({ error: 'Server error' });
  }
};
