const ContactEnquiryModel = require('../models/contactEnquiry.model');
const { notifyAdminOfNewEnquiry, sendEnquiryConfirmationEmail } = require('../utils/contactEmails');
const { successResponse, errorResponse } = require('../utils/response');
const logger = require('../utils/logger');

const projectEnquiry = (row) => ({
  id: row.id,
  fullName: row.full_name,
  email: row.email,
  phone: row.phone,
  companyName: row.company_name,
  enquiryType: row.enquiry_type,
  message: row.message,
  status: row.status,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

// ─── POST /api/contact ──────────────────────────────────────────────────────────
// Public, unauthenticated — the landing page's contact form. Used to only save to the visitor's
// own browser localStorage (see gadidost_landing_page's contactService.js); this is the real
// backend for it.
const createEnquiry = async (req, res, next) => {
  try {
    const { full_name, email, phone, company_name, enquiry_type, message } = req.body;

    const enquiry = await ContactEnquiryModel.create({
      fullName: full_name,
      email,
      phone,
      companyName: company_name,
      enquiryType: enquiry_type,
      message,
    });

    logger.info(`Contact enquiry ${enquiry.id} submitted by ${enquiry.email}`);
    notifyAdminOfNewEnquiry(enquiry);
    sendEnquiryConfirmationEmail(enquiry);

    return successResponse(res, 201, 'Enquiry submitted — our team will get in touch soon', { enquiry: projectEnquiry(enquiry) });
  } catch (err) {
    next(err);
  }
};

// ─── GET /api/admin/contact ─────────────────────────────────────────────────────
const adminListEnquiries = async (req, res, next) => {
  try {
    const { status, page = 1, limit = 20 } = req.query;
    const { items, total } = await ContactEnquiryModel.findAll({ status, page: parseInt(page), limit: parseInt(limit) });
    return successResponse(res, 200, 'Enquiries fetched', {
      enquiries: items.map(projectEnquiry),
      total,
      total_pages: Math.max(1, Math.ceil(total / limit)),
    });
  } catch (err) {
    next(err);
  }
};

// ─── PATCH /api/admin/contact/:id/status ───────────────────────────────────────
// Same open/contacted/closed bookkeeping as monthlyHiring.controller.js's enquiry status — purely
// for admin's own tracking, doesn't notify the visitor or do anything else.
const adminUpdateEnquiryStatus = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { status } = req.body;
    const updated = await ContactEnquiryModel.updateStatus(id, status);
    if (!updated) return errorResponse(res, 404, 'Enquiry not found');
    return successResponse(res, 200, 'Enquiry updated', { enquiry: projectEnquiry(updated) });
  } catch (err) {
    next(err);
  }
};

module.exports = { createEnquiry, adminListEnquiries, adminUpdateEnquiryStatus };
