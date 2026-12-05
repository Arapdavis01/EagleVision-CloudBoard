const router = require('express').Router();
const ctrl = require('../controllers/authController');
const authMiddleware = require('../middleware/authMiddleware');
const {
  loginLimiter, mfaLimiter, passwordLimiter,
  qrSessionLimiter, qrStatusLimiter, qrApproveLimiter, qrInfoLimiter,
} = require('../middleware/rateLimiter');

// ---------- sign in ----------
router.post('/login', loginLimiter, ctrl.login);                       // step 1: who + password
router.post('/2fa/verify', mfaLimiter, ctrl.verifyTwoFactor);          // step 2: authenticator / backup code

// ---------- authenticator set-up (normal login OR the setup_token from step 1) ----------
const optionalAuth = (req, res, next) => (req.body && req.body.setup_token ? next() : authMiddleware(req, res, next));
router.post('/2fa/setup', mfaLimiter, optionalAuth, ctrl.startTwoFactorSetup);
router.post('/2fa/enable', mfaLimiter, optionalAuth, ctrl.confirmTwoFactorSetup);
router.post('/2fa/backup-codes', mfaLimiter, authMiddleware, ctrl.regenerateBackupCodes);

// ---------- QR sign-in ----------
router.post('/qr/session', qrSessionLimiter, ctrl.generateLoginSession);                          // laptop starts
router.get('/qr/session/:token/status', qrStatusLimiter, ctrl.checkLoginSessionStatus);           // laptop polls
router.get('/qr/session/:token/info', qrInfoLimiter, authMiddleware, ctrl.getLoginSessionInfo);   // phone (signed in)
router.post('/qr/session/:token/approve', qrApproveLimiter, authMiddleware, ctrl.approveLoginSession); // phone (signed in)

// ---------- me ----------
router.post('/logout', authMiddleware, ctrl.logout);
router.get('/session', authMiddleware, ctrl.checkSession);
router.put('/profile', authMiddleware, ctrl.updateProfile);
router.post('/password', passwordLimiter, authMiddleware, ctrl.changePassword);

module.exports = router;
