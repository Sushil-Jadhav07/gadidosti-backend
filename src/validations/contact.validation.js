const { body } = require('express-validator');

// Mirrors gadidost_landing_page's contactService.js validateContactEnquiry exactly, so a
// submission that passes the form's own client-side check never gets rejected server-side.
const ENQUIRY_TYPES = ['General Enquiry', 'Truck Booking Support', 'Shipment Tracking', 'Business Partnership', 'Technical Support', 'Other'];

const createEnquiryValidation = [
  body('full_name').isString().trim().notEmpty().withMessage('full_name is required').isLength({ max: 100 }).withMessage('full_name must be 100 characters or fewer'),
  body('email').isString().trim().isEmail().withMessage('A valid email is required').isLength({ max: 254 }),
  body('phone').isString().trim().notEmpty().withMessage('phone is required')
    .custom((value) => value.replace(/\D/g, '').length >= 10 && value.replace(/\D/g, '').length <= 15)
    .withMessage('phone must have 10-15 digits'),
  body('company_name').optional({ checkFalsy: true }).isString().trim().isLength({ max: 150 }).withMessage('company_name must be 150 characters or fewer'),
  body('enquiry_type').isIn(ENQUIRY_TYPES).withMessage(`enquiry_type must be one of ${ENQUIRY_TYPES.join(', ')}`),
  body('message').isString().trim().isLength({ min: 20, max: 2000 }).withMessage('message must be between 20 and 2,000 characters'),
];

const adminUpdateEnquiryStatusValidation = [
  body('status').isIn(['open', 'contacted', 'closed']).withMessage("status must be 'open', 'contacted', or 'closed'"),
];

module.exports = { createEnquiryValidation, adminUpdateEnquiryStatusValidation, ENQUIRY_TYPES };
