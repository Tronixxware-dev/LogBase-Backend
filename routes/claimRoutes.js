const express = require('express');
const c = require('../controllers/policyController');
const { requireAuth, requirePermission } = require('../middleware/auth');
const { paperUpload } = require('../config/cloudinary');

const router = express.Router();

router.use(requireAuth, requirePermission('manageCustomers'));

router.get('/', c.listClaims);
router.post('/', paperUpload.array('files', 5), c.createClaim);
router.put('/:id', c.updateClaim);
router.post('/:id/documents', paperUpload.array('files', 5), c.addClaimDocuments);
router.delete('/:id/documents/:docId', c.removeClaimDocument);

module.exports = router;
