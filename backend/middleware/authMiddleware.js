// ============================================================
// authMiddleware  -> "you must be signed in"
// authorize(area) -> "your role must be allowed to do this"
// ============================================================
const jwt = require('jsonwebtoken');
const pool = require('../config/db');
const { jwtSecret } = require('../config/auth');
const { can } = require('../config/roles');

function readToken(req) {
  let token = req.cookies && req.cookies.token;
  if (!token) {
    const h = req.headers.authorization;
    if (h && h.startsWith('Bearer ')) token = h.split(' ')[1];
  }
  return token;
}

async function authMiddleware(req, res, next) {
  if (req.adminId) return next();            // already checked higher up (mount-level), do not repeat
  const token = readToken(req);
  if (!token) return res.status(401).json({ error: 'Authentication required' });

  let decoded;
  try {
    decoded = jwt.verify(token, jwtSecret, { algorithms: ['HS256'] });
  } catch {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }

  try {
    // Checked on every request so a removed person, a changed role or a
    // "sign out everywhere" takes effect immediately, not after 2 hours.
    const { rows } = await pool.query(
      'SELECT id, email, role, is_active, token_version, must_change_password FROM admins WHERE id = $1',
      [decoded.adminId]
    );
    const admin = rows[0];
    if (!admin || !admin.is_active || decoded.tv !== admin.token_version || decoded.purpose) {
      return res.status(401).json({ error: 'Invalid or expired token' });
    }
    req.adminId = admin.id;
    req.adminEmail = admin.email;
    req.adminRole = admin.role;
    req.mustChangePassword = admin.must_change_password;
    return next();
  } catch (err) {
    console.error('Auth check failed:', err);
    return res.status(500).json({ error: 'Server error' });
  }
}

// Usage in server.js:  app.use('/api/finance', authMiddleware, authorize('finance'), financeRoutes)
const authorize = (area) => (req, res, next) => {
  if (can(req.adminRole, area, req.method)) return next();
  return res.status(403).json({ error: 'Your role does not allow this action.' });
};

module.exports = authMiddleware;
module.exports.authorize = authorize;
