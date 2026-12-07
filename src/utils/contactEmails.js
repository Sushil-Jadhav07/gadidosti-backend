const { getEmailProvider } = require('../providers/email');
const logger = require('./logger');

// Same default as accountEmails.js's ADMIN_NOTIFICATION_EMAIL — not a secret, just where contact
// form leads land. Override via ADMIN_NOTIFICATION_EMAIL in .env.
const ADMIN_NOTIFICATION_EMAIL = process.env.ADMIN_NOTIFICATION_EMAIL || 'admin@gadidost.com';

const emailProvider = getEmailProvider();

// This form is public and unauthenticated — unlike accountEmails.js's user.name (typed by an
// already-registering user), full_name/company_name/message here come straight from an anonymous
// visitor, so they're escaped before going into an HTML email rather than interpolated raw.
const escapeHtml = (value) => String(value ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

// Fire-and-forget — the same convention as accountEmails.js's safeSend: a visitor's enquiry must
// never fail, or even slow down, just because an email didn't go out.
const safeSend = async (payload, context) => {
  try {
    const result = await emailProvider.send(payload);
    if (!result?.success) logger.error(`Email send failed (${context})`);
  } catch (err) {
    logger.error(`Email send threw (${context}): ${err.message}`);
  }
};

// Called right after a contact_enquiries row is created (contact.controller.js's createEnquiry).
const notifyAdminOfNewEnquiry = (enquiry) => {
  safeSend({
    to: ADMIN_NOTIFICATION_EMAIL,
    subject: `New enquiry (${enquiry.enquiry_type}): ${enquiry.full_name}`,
    html: `
      <p>A new enquiry was just submitted on the GadiDost website's contact form.</p>
      <ul>
        <li><strong>Name:</strong> ${escapeHtml(enquiry.full_name)}</li>
        <li><strong>Email:</strong> ${escapeHtml(enquiry.email)}</li>
        <li><strong>Phone:</strong> ${escapeHtml(enquiry.phone)}</li>
        <li><strong>Company:</strong> ${escapeHtml(enquiry.company_name) || '—'}</li>
        <li><strong>Type:</strong> ${escapeHtml(enquiry.enquiry_type)}</li>
      </ul>
      <p><strong>Message:</strong></p>
      <p>${escapeHtml(enquiry.message)}</p>
    `,
  }, `contact-enquiry-admin-alert for ${enquiry.id}`);
};

// Confirmation to the person who submitted the form, so they know it was actually received —
// the landing page used to only save this to their own browser, with no email at all.
const sendEnquiryConfirmationEmail = (enquiry) => {
  safeSend({
    to: enquiry.email,
    subject: 'We received your enquiry — GadiDost',
    html: `
      <p>Hi ${escapeHtml(enquiry.full_name)},</p>
      <p>Thanks for reaching out to GadiDost. We've received your enquiry and our team will get back to you shortly.</p>
      <p><strong>Your message:</strong></p>
      <p>${escapeHtml(enquiry.message)}</p>
      <p>— Team GadiDost</p>
    `,
  }, `contact-enquiry-confirmation for ${enquiry.id}`);
};

module.exports = { notifyAdminOfNewEnquiry, sendEnquiryConfirmationEmail };
