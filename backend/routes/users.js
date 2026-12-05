const router = require('express').Router();
const ctrl = require('../controllers/userController');
const auth = require('../middleware/authMiddleware');
const { authorize } = auth;

// Owner only
router.use(auth, authorize('users'));
router.get('/', ctrl.list);
router.post('/', ctrl.create);
router.put('/:id', ctrl.update);
router.post('/:id/reset-password', ctrl.resetPassword);
router.post('/:id/reset-2fa', ctrl.resetTwoFactor);
router.post('/:id/sign-out', ctrl.signOutEverywhere);
router.delete('/:id', ctrl.remove);

module.exports = router;
