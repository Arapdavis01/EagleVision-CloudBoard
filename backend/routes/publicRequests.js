const express = require('express');
const router = express.Router();

const ctrl = require('../controllers/systemRequestController');
const tracking = require('../controllers/clientTrackingController');
const { publicFormProtection } = require('../middleware/spamProtection');
const { trackLimiter, messageLimiter } = require('../middleware/trackingLimiter');

// Mounted at /api/public in server.js

// Request-a-system form (already existed)
router.post('/system-requests', publicFormProtection, ctrl.submitRequest);

// Client follow-up: look up a request, then send messages
router.post('/track', trackLimiter, tracking.trackRequest);
router.post('/track/message', messageLimiter, tracking.sendFollowUp);

module.exports = router;
