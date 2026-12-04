const express = require('express');
const { getSummary, getCashClose, saveCashClose, listCashCloses, exportCsv } = require('../controllers/taxController');
const { requireAuth, requireRole } = require('../middleware/auth');

const router = express.Router();

// Tax and cash records show the whole business, so only the administrator may see or change them.
router.use(requireAuth, requireRole('owner'));
router.get('/summary', getSummary);
router.get('/export', exportCsv);
router.get('/cash-close', getCashClose);
router.post('/cash-close', saveCashClose);
router.get('/cash-closes', listCashCloses);

module.exports = router;
