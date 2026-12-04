const express = require('express');
const c = require('../controllers/reportController');
const { requireAuth, requireRole } = require('../middleware/auth');

const router = express.Router();

// Sharing how the business trades is the owner's decision alone.
router.use(requireAuth, requireRole('owner'));
router.get('/preview', c.preview);
router.get('/shares', c.listShares);
router.post('/shares', c.createShare);
router.get('/shares/:id', c.getShare);
router.post('/shares/:id/revoke', c.revokeShare);

module.exports = router;
