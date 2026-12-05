// Emergency tool, run from the Render Shell:  node scripts/reset-2fa.js you@example.com
// Removes the authenticator for that account so you can set a new one at next sign-in.
// Optional second argument: a NEW password, e.g.  node scripts/reset-2fa.js you@example.com 'NewPass12345'
const bcrypt = require('bcrypt');
const pool = require('../config/db');

(async () => {
  const [email, newPw] = process.argv.slice(2);
  if (!email) { console.log("Usage: node scripts/reset-2fa.js <email> ['<new password>']"); process.exit(1); }
  try {
    const sets = [`totp_secret = NULL`, `totp_enabled = FALSE`, `totp_last_step = NULL`, `backup_codes = '[]'::jsonb`,
                  `token_version = token_version + 1`, `failed_logins = 0`, `locked_until = NULL`];
    const vals = [email.toLowerCase()];
    if (newPw) { vals.push(await bcrypt.hash(newPw, 10)); sets.push(`password_hash = $2`, `must_change_password = TRUE`); }
    const r = await pool.query(`UPDATE admins SET ${sets.join(', ')} WHERE LOWER(email) = $1 RETURNING id, email, role`, vals);
    if (!r.rowCount) { console.log('No account with that e-mail.'); process.exit(1); }
    console.log(`Done for ${r.rows[0].email} (${r.rows[0].role}). Authenticator removed${newPw ? ' and password replaced' : ''}.`);
    process.exit(0);
  } catch (e) { console.error(e); process.exit(1); }
})();
