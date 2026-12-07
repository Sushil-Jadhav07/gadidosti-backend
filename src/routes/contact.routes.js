const express = require('express');
const router = express.Router();

const { createEnquiry, adminListEnquiries, adminUpdateEnquiryStatus } = require('../controllers/contact.controller');
const { authenticate, authorize, requireAdminPage } = require('../middleware/auth.middleware');
const validate = require('../middleware/validate.middleware');
const { createEnquiryValidation, adminUpdateEnquiryStatusValidation } = require('../validations/contact.validation');

// ─── Public: landing page contact form ──────────────────────────────────────────
router.post('/contact', createEnquiryValidation, validate, createEnquiry);

// ─── Admin ───────────────────────────────────────────────────────────────────────
router.get('/admin/contact', authenticate, authorize('admin', 'staff'), requireAdminPage('enquiries'), adminListEnquiries);
router.patch('/admin/contact/:id/status', authenticate, authorize('admin', 'staff'), requireAdminPage('enquiries'), adminUpdateEnquiryStatusValidation, validate, adminUpdateEnquiryStatus);

module.exports = router;
