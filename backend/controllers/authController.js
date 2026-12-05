const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const pool = require('../config/db');
const { jwtSecret, mfaTokenSecret, jwtExpiresIn, requireTwoFactor } = require('../config/auth');
const { permissionsFor } = require('../config/roles');
const totp = require('../services/totpService');
const loginSessionService = require('../services/loginSessionService');

const BCRYPT_COST = 10;
const MAX_FAILS = 5;                       // wrong passwords/codes before the account pauses
const LOCK_MS = 15 * 60 * 1000;
const DUMMY_HASH = bcrypt.hashSync(crypto.randomBytes(16).toString('hex'), BCRYPT_COST);

const ADMIN_COLS = `id, email, full_name, phone, staff_id, role, is_active, password_hash, must_change_password,
  token_version, failed_logins, locked_until, totp_secret, totp_enabled, totp_last_step, backup_codes`;

// ---------- helpers ----------
const audit = (adminId, action, details) =>
  pool.query('INSERT INTO admin_audit_logs (admin_id, action, details) VALUES ($1, $2, $3)', [adminId, action, details])
    .catch((e) => console.error('Audit log insert failed:', e));

const safeEqual = (a, b) => {
  const x = Buffer.from(String(a)); const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

// "0712 345 678", "+254712345678", "254712345678" -> "+254712345678"
const normalisePhone = (v) => {
  const s = String(v || '').replace(/[\s\-()]/g, '');
  const m = s.match(/^(?:\+?254|0)([17]\d{8})$/);
  return m ? `+254${m[1]}` : null;
};

// Decide whether "who" is an e-mail, a phone number or a staff ID
function parseIdentifier(raw) {
  const v = String(raw || '').trim();
  if (v.includes('@')) return { col: 'LOWER(email)', val: v.toLowerCase() };
  const phone = normalisePhone(v);
  if (phone) return { col: 'phone', val: phone };
  return { col: 'UPPER(staff_id)', val: v.toUpperCase() };
}

function passwordProblem(pw) {
  if (typeof pw !== 'string') return 'Password is required.';
  if (pw.length < 10) return 'Use at least 10 characters.';
  if (pw.length > 200) return 'That password is too long.';
  if (!/[A-Za-z]/.test(pw) || !/\d/.test(pw)) return 'Use both letters and numbers.';
  return null;
}

const publicUser = (a) => ({
  id: a.id, email: a.email, full_name: a.full_name, phone: a.phone, staff_id: a.staff_id,
  role: a.role, totp_enabled: !!a.totp_enabled, must_change_password: !!a.must_change_password,
  permissions: permissionsFor(a.role),
});

function signSession(a) {
  return jwt.sign({ adminId: a.id, email: a.email, role: a.role, tv: a.token_version }, jwtSecret, { expiresIn: jwtExpiresIn, algorithm: 'HS256' });
}
const signStep = (a, purpose, ttl) =>
  jwt.sign({ adminId: a.id, tv: a.token_version, purpose }, mfaTokenSecret, { expiresIn: ttl, algorithm: 'HS256' });

function readStep(token, purpose) {
  try {
    const d = jwt.verify(String(token || ''), mfaTokenSecret, { algorithms: ['HS256'] });
    return d.purpose === purpose ? d : null;
  } catch { return null; }
}

function sendSession(res, admin, extra = {}) {
  const token = signSession(admin);
  res.cookie('token', token, {
    httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'lax', maxAge: 2 * 60 * 60 * 1000,
  });
  pool.query('UPDATE admins SET failed_logins = 0, locked_until = NULL, last_login_at = NOW() WHERE id = $1', [admin.id]).catch(() => {});
  return res.json({ step: 'done', message: 'Login successful', token, email: admin.email, user: publicUser(admin), ...extra });
}

const isLocked = (a) => a.locked_until && new Date(a.locked_until) > new Date();

async function recordFailure(a) {
  const { rows } = await pool.query(
    `UPDATE admins SET failed_logins = failed_logins + 1,
            locked_until = CASE WHEN failed_logins + 1 >= $2 THEN NOW() + ($3 * INTERVAL '1 millisecond') ELSE locked_until END
      WHERE id = $1 RETURNING failed_logins`, [a.id, MAX_FAILS, LOCK_MS]);
  if (rows[0] && rows[0].failed_logins >= MAX_FAILS) audit(a.id, 'ACCOUNT_LOCKED', 'Too many wrong attempts');
}

async function getAdmin(id) {
  const { rows } = await pool.query(`SELECT ${ADMIN_COLS} FROM admins WHERE id = $1`, [id]);
  return rows[0] || null;
}

// ==================== STEP 1: IDENTIFIER + PASSWORD ====================
exports.login = async (req, res) => {
  const identifier = req.body.identifier || req.body.email;       // "email" kept for the old screen
  const { password } = req.body;
  if (!identifier || !password) return res.status(400).json({ error: 'Enter who you are and your password.' });
  if (typeof identifier !== 'string' || typeof password !== 'string' || identifier.length > 254 || password.length > 200) {
    return res.status(400).json({ error: 'Invalid credentials' });
  }
  try {
    const who = parseIdentifier(identifier);
    const { rows } = await pool.query(`SELECT ${ADMIN_COLS} FROM admins WHERE ${who.col} = $1 LIMIT 1`, [who.val]);
    const admin = rows[0];

    if (!admin) { await bcrypt.compare(password, DUMMY_HASH); return res.status(401).json({ error: 'Invalid credentials' }); }
    if (isLocked(admin)) {
      await bcrypt.compare(password, DUMMY_HASH);
      return res.status(429).json({ error: 'This account is paused for 15 minutes after too many wrong attempts.' });
    }
    const ok = await bcrypt.compare(password, admin.password_hash);
    if (!ok || !admin.is_active) {
      if (!ok) await recordFailure(admin);
      return res.status(401).json({ error: 'Invalid credentials' });
    }

    if (admin.totp_enabled) {
      return res.json({ step: 'totp', mfa_token: signStep(admin, 'verify', '5m') });
    }
    if (requireTwoFactor) {
      return res.json({ step: 'setup', setup_token: signStep(admin, 'setup', '15m'), must_change_password: !!admin.must_change_password });
    }
    audit(admin.id, 'LOGIN', 'Password login');
    return sendSession(res, admin);
  } catch (err) {
    console.error('Login error:', err);
    return res.status(500).json({ error: 'Server error' });
  }
};

// ==================== STEP 2: AUTHENTICATOR OR BACKUP CODE ====================
exports.verifyTwoFactor = async (req, res) => {
  const { mfa_token, code } = req.body;
  const t = readStep(mfa_token, 'verify');
  if (!t) return res.status(401).json({ error: 'This step has expired. Please sign in again.' });
  if (typeof code !== 'string' || code.length > 20) return res.status(400).json({ error: 'Enter the 6-digit code.' });
  try {
    const admin = await getAdmin(t.adminId);
    if (!admin || !admin.is_active || admin.token_version !== t.tv || !admin.totp_enabled) {
      return res.status(401).json({ error: 'This step has expired. Please sign in again.' });
    }
    if (isLocked(admin)) return res.status(429).json({ error: 'This account is paused for 15 minutes after too many wrong attempts.' });

    if (totp.looksLikeBackupCode(code) && !/^\d{6}$/.test(code.replace(/\s/g, ''))) {
      const left = totp.consumeBackupCode(admin.backup_codes, code);
      if (!left) { await recordFailure(admin); return res.status(401).json({ error: 'That code is not right.' }); }
      await pool.query('UPDATE admins SET backup_codes = $2::jsonb WHERE id = $1', [admin.id, JSON.stringify(left)]);
      audit(admin.id, 'LOGIN', `Login with a backup code (${left.length} left)`);
      return sendSession(res, admin, { backup_codes_left: left.length });
    }

    const step = totp.verifyTotp(totp.decryptSecret(admin.totp_secret), code, { lastStep: admin.totp_last_step });
    if (step === null) { await recordFailure(admin); return res.status(401).json({ error: 'That code is not right.' }); }
    // Atomic: only one request can claim a given time-step
    const claim = await pool.query(
      'UPDATE admins SET totp_last_step = $2 WHERE id = $1 AND (totp_last_step IS NULL OR totp_last_step < $2) RETURNING id', [admin.id, step]);
    if (!claim.rowCount) return res.status(401).json({ error: 'That code was already used. Wait for the next one.' });
    audit(admin.id, 'LOGIN', 'Login with authenticator');
    return sendSession(res, admin);
  } catch (err) {
    console.error('2FA verify error:', err);
    return res.status(500).json({ error: 'Server error' });
  }
};

// NOTE: 'wrong code / wrong current password' replies are 400, never 401. The dashboard treats 401 as
// "your login expired" and signs the person out, which must not happen when they only mistype.
// ==================== SET UP THE AUTHENTICATOR ====================
// Allowed with either a normal login or a "setup_token" (first sign-in when 2-step is required).
async function whoIsSettingUp(req) {
  const t = readStep(req.body && req.body.setup_token, 'setup');
  if (t) { const a = await getAdmin(t.adminId); return a && a.is_active && a.token_version === t.tv ? { admin: a, viaToken: true } : null; }
  if (req.adminId) { const a = await getAdmin(req.adminId); return a ? { admin: a, viaToken: false } : null; }
  return null;
}
exports.whoIsSettingUp = whoIsSettingUp;

exports.startTwoFactorSetup = async (req, res) => {
  try {
    const w = await whoIsSettingUp(req);
    if (!w) return res.status(401).json({ error: 'Please sign in again.' });
    if (w.admin.totp_enabled) return res.status(400).json({ error: 'Two-step verification is already on.' });
    const secret = totp.generateSecret();
    await pool.query('UPDATE admins SET totp_secret = $2, totp_enabled = FALSE, totp_last_step = NULL WHERE id = $1', [w.admin.id, totp.encryptSecret(secret)]);
    return res.json({ secret, otpauth_url: totp.otpauthUrl(w.admin.email, secret) });
  } catch (err) { console.error(err); return res.status(500).json({ error: 'Server error' }); }
};

exports.confirmTwoFactorSetup = async (req, res) => {
  try {
    const w = await whoIsSettingUp(req);
    if (!w) return res.status(401).json({ error: 'Please sign in again.' });
    const a = w.admin;
    if (a.totp_enabled) return res.status(400).json({ error: 'Two-step verification is already on.' });
    if (!a.totp_secret) return res.status(400).json({ error: 'Start the set-up first.' });
    if (isLocked(a)) return res.status(429).json({ error: 'Paused for 15 minutes after too many wrong attempts.' });
    const step = totp.verifyTotp(totp.decryptSecret(a.totp_secret), req.body.code);
    if (step === null) { await recordFailure(a); return res.status(400).json({ error: 'That code is not right. Check the time on your phone and try the newest code.' }); }
    const codes = totp.generateBackupCodes(8);
    await pool.query('UPDATE admins SET totp_enabled = TRUE, totp_last_step = $2, backup_codes = $3::jsonb WHERE id = $1', [a.id, step, JSON.stringify(codes.hashes)]);
    audit(a.id, 'TWO_FACTOR_ON', 'Authenticator app enabled');
    const fresh = await getAdmin(a.id);
    // Backup codes are shown ONCE here and never again.
    if (w.viaToken) return sendSession(res, fresh, { backup_codes: codes.plain });
    return res.json({ message: 'Two-step verification is on.', backup_codes: codes.plain });
  } catch (err) { console.error(err); return res.status(500).json({ error: 'Server error' }); }
};

// New set of backup codes (needs password + a current code)
exports.regenerateBackupCodes = async (req, res) => {
  try {
    const a = await getAdmin(req.adminId);
    if (!a || !a.totp_enabled) return res.status(400).json({ error: 'Turn on two-step verification first.' });
    const okPw = typeof req.body.password === 'string' && await bcrypt.compare(req.body.password, a.password_hash);
    const step = totp.verifyTotp(totp.decryptSecret(a.totp_secret), req.body.code, { lastStep: a.totp_last_step });
    if (!okPw || step === null) { await recordFailure(a); return res.status(400).json({ error: 'Password or code is not right.' }); }
    const codes = totp.generateBackupCodes(8);
    await pool.query('UPDATE admins SET backup_codes = $2::jsonb, totp_last_step = $3 WHERE id = $1', [a.id, JSON.stringify(codes.hashes), step]);
    audit(a.id, 'BACKUP_CODES_RENEWED', 'New backup codes made');
    return res.json({ backup_codes: codes.plain });
  } catch (err) { console.error(err); return res.status(500).json({ error: 'Server error' }); }
};

// ==================== ME / PASSWORD / LOGOUT ====================
exports.logout = async (req, res) => { res.clearCookie('token'); res.json({ message: 'Logged out' }); };

exports.checkSession = async (req, res) => {
  try {
    const a = await getAdmin(req.adminId);
    if (!a) return res.status(401).json({ error: 'Invalid or expired token' });
    return res.json({ authenticated: true, email: a.email, ...publicUser(a), backup_codes_left: (a.backup_codes || []).length });
  } catch (err) { console.error(err); return res.status(500).json({ error: 'Server error' }); }
};

exports.updateProfile = async (req, res) => {
  const name = req.body.full_name === undefined ? undefined : String(req.body.full_name).trim().slice(0, 100);
  let phone;
  if (req.body.phone !== undefined) {
    phone = req.body.phone === '' || req.body.phone === null ? null : normalisePhone(req.body.phone);
    if (req.body.phone && !phone) return res.status(400).json({ error: 'Enter a Kenyan number like 0712 345 678.' });
  }
  try {
    await pool.query('UPDATE admins SET full_name = COALESCE($2, full_name), phone = CASE WHEN $4 THEN $3 ELSE phone END WHERE id = $1',
      [req.adminId, name === undefined ? null : name, phone === undefined ? null : phone, phone !== undefined]);
    return exports.checkSession(req, res);
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: 'That phone number belongs to someone else.' });
    console.error(err); return res.status(500).json({ error: 'Server error' });
  }
};

exports.changePassword = async (req, res) => {
  const { current_password: cur, new_password: next } = req.body;
  const problem = passwordProblem(next);
  if (problem) return res.status(400).json({ error: problem });
  try {
    const a = await getAdmin(req.adminId);
    if (typeof cur !== 'string' || !(await bcrypt.compare(cur, a.password_hash))) return res.status(400).json({ error: 'Your current password is not right.' });
    if (cur === next) return res.status(400).json({ error: 'Choose a different password.' });
    const hash = await bcrypt.hash(next, BCRYPT_COST);
    // token_version + 1 signs every other device out
    const { rows } = await pool.query(
      'UPDATE admins SET password_hash = $2, must_change_password = FALSE, token_version = token_version + 1 WHERE id = $1 RETURNING ' + ADMIN_COLS, [a.id, hash]);
    audit(a.id, 'PASSWORD_CHANGED', 'Password changed');
    return sendSession(res, rows[0]);
  } catch (err) { console.error(err); return res.status(500).json({ error: 'Server error' }); }
};

// ==================== QR LOGIN (approved from a phone that is already signed in) ====================
const fourDigits = () => String(crypto.randomInt(0, 10000)).padStart(4, '0');
const QR_MAX_WRONG = 3;
const wrongCodes = new Map();       // session token -> wrong match codes so far

exports.generateLoginSession = async (req, res) => {
  const sessionToken = crypto.randomUUID();
  const matchCode = fourDigits();
  try {
    await pool.query(
      `INSERT INTO login_sessions (session_token, status, expires_at, match_code, requester_ua, requester_ip)
       VALUES ($1, 'pending', $2, $3, $4, $5)`,
      [sessionToken, new Date(Date.now() + 2 * 60 * 1000), matchCode, String(req.headers['user-agent'] || '').slice(0, 300), String(req.ip || '').slice(0, 64)]);
    // The laptop shows match_code; the phone must type it. It is NOT inside the QR image.
    return res.status(201).json({ session_token: sessionToken, match_code: matchCode, expires_at: new Date(Date.now() + 120000) });
  } catch (err) { console.error(err); return res.status(500).json({ error: 'Failed to create login session' }); }
};

// Laptop polls this. On approval the token is handed over exactly once.
exports.checkLoginSessionStatus = async (req, res) => {
  const { token } = req.params;
  try {
    const session = await loginSessionService.getSessionByToken(token);
    if (!session) return res.status(404).json({ error: 'Session not found' });
    if (new Date(session.expires_at) < new Date() && session.status !== 'used') {
      await loginSessionService.markSessionExpired(token);
      return res.json({ status: 'expired' });
    }
    if (session.status !== 'approved' || !session.admin_id) return res.json({ status: session.status });

    const claim = await pool.query(`UPDATE login_sessions SET status = 'used' WHERE session_token = $1 AND status = 'approved' RETURNING admin_id`, [token]);
    if (!claim.rowCount) return res.json({ status: 'used' });
    const admin = await getAdmin(claim.rows[0].admin_id);
    if (!admin || !admin.is_active) return res.json({ status: 'expired' });
    // The phone approving is "something you have"; the authenticator code is still required on the computer,
    // exactly like a password login. The laptop receives a short step token, never a session, at this point.
    if (admin.totp_enabled) {
      audit(admin.id, 'QR_APPROVED_LOGIN', 'QR approved - waiting for authenticator code');
      return res.json({ status: 'approved', step: 'totp', mfa_token: signStep(admin, 'verify', '5m'), email: admin.email });
    }
    if (requireTwoFactor) {
      return res.json({ status: 'approved', step: 'setup', setup_token: signStep(admin, 'setup', '15m'), email: admin.email });
    }
    audit(admin.id, 'LOGIN', 'QR login approved from a signed-in device');
    const jwtToken = signSession(admin);
    res.cookie('token', jwtToken, { httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'lax', maxAge: 2 * 60 * 60 * 1000 });
    return res.json({ status: 'approved', step: 'done', token: jwtToken, email: admin.email, user: publicUser(admin) });
  } catch (err) { console.error(err); return res.status(500).json({ error: 'Server error' }); }
};

// Phone: "who is asking?" (signed-in only)
exports.getLoginSessionInfo = async (req, res) => {
  if (!req.adminId) return res.status(401).json({ error: 'Authentication required' });
  try {
    const s = await loginSessionService.getSessionByToken(req.params.token);
    if (!s || s.status !== 'pending' || new Date(s.expires_at) < new Date()) return res.status(404).json({ error: 'This QR code has expired.' });
    return res.json({ requester_ua: s.requester_ua, requester_ip: s.requester_ip, expires_at: s.expires_at });
  } catch (err) { console.error(err); return res.status(500).json({ error: 'Server error' }); }
};

// NOTE: wrong-number replies are 400 (not 401) so the dashboard does not mistake them for an expired login.
// Phone: approve by typing the 4-digit number that the laptop shows (signed-in only)
exports.approveLoginSession = async (req, res) => {
  if (!req.adminId) return res.status(401).json({ error: 'Authentication required' });   // belt and braces: the route also requires login
  const { token } = req.params;
  const code = String(req.body.match_code || '').trim();
  if (!/^\d{4}$/.test(code)) return res.status(400).json({ error: 'Enter the 4-digit number shown on the computer.' });
  try {
    const s = await loginSessionService.getSessionByToken(token);
    if (!s) return res.status(404).json({ error: 'Session not found' });
    if (new Date(s.expires_at) < new Date()) { wrongCodes.delete(token); await loginSessionService.markSessionExpired(token); return res.status(400).json({ error: 'This QR code has expired.' }); }
    if (s.status !== 'pending') return res.status(400).json({ error: `Session already ${s.status}` });

    if (!safeEqual(code, s.match_code || '')) {
      const n = (wrongCodes.get(token) || 0) + 1;
      if (n >= QR_MAX_WRONG) {
        wrongCodes.delete(token); await loginSessionService.markSessionExpired(token);
        audit(req.adminId, 'QR_REFUSED', 'Wrong match code - QR cancelled');
        return res.status(400).json({ error: 'Wrong number. This QR code was cancelled, so start again on the computer.' });
      }
      wrongCodes.set(token, n);
      return res.status(400).json({ error: 'That number does not match the one on the computer.' });
    }
    wrongCodes.delete(token);
    const upd = await pool.query(`UPDATE login_sessions SET status = 'approved', admin_id = $2 WHERE session_token = $1 AND status = 'pending'`, [token, req.adminId]);
    if (!upd.rowCount) return res.status(400).json({ error: 'Session already used' });
    audit(req.adminId, 'QR_APPROVED', 'Approved a computer sign-in');
    return res.json({ message: 'Login approved' });
  } catch (err) { console.error(err); return res.status(500).json({ error: 'Server error' }); }
};

exports._internals = { normalisePhone, passwordProblem, parseIdentifier };
