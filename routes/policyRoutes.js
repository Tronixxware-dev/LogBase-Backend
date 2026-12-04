const express = require('express');
const c = require('../controllers/policyController');
const { requireAuth, requirePermission } = require('../middleware/auth');
const { paperUpload } = require('../config/cloudinary');

const router = express.Router();

// Policies and claims belong with the client, so "Manage customers" opens them (the administrator always can).
router.use(requireAuth, requirePermission('manageCustomers'));

router.get('/renewals', c.listRenewals);
router.get('/', c.listPolicies);
router.post('/', paperUpload.array('files', 5), c.createPolicy);
router.get('/:id', c.getPolicy);
router.put('/:id', c.updatePolicy);
router.post('/:id/cancel', c.cancelPolicy);
router.post('/:id/renew', c.renewPolicy);
router.post('/:id/reminded', c.markReminded);
router.post('/:id/documents', paperUpload.array('files', 5), c.addDocuments);
router.delete('/:id/documents/:docId', c.removeDocument);

module.exports = router;
