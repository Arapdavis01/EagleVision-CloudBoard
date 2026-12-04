const router = require('express').Router();
const ctrl = require('../controllers/authController');
const authMiddleware = require('../middleware/authMiddleware');
const {
  loginLimiter,
  qrSessionLimiter,
  qrStatusLimiter,
  qrApproveLimiter,
} = require('../middleware/rateLimiter');

// ==================== EMAIL / PASSWORD LOGIN ====================
// Rate-limited to prevent brute-force attacks (10 attempts per 15 min)
router.post('/login', loginLimiter, ctrl.login);

// ==================== QR CODE LOGIN ====================
// Every one of these is public, so every one is rate-limited.
router.post('/qr/session', qrSessionLimiter, ctrl.generateLoginSession);                 // start QR session
router.get('/qr/session/:token/status', qrStatusLimiter, ctrl.checkLoginSessionStatus); // laptop polls this
router.post('/qr/session/:token/approve', qrApproveLimiter, ctrl.approveLoginSession);   // phone approves with PIN

// ==================== LOGOUT & SESSION ====================
router.post('/logout', authMiddleware, ctrl.logout);
router.get('/session', authMiddleware, ctrl.checkSession);

module.exports = router;
