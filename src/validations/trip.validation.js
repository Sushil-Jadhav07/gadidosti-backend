const { body } = require('express-validator');

const TRIP_STATUS_VALUES = ['confirmed', 'en_route_pickup', 'picked_up', 'in_transit', 'delivered', 'completed', 'cancelled'];

const updateTripStatusValidation = [
  body('status').isIn(TRIP_STATUS_VALUES).withMessage(`status must be one of: ${TRIP_STATUS_VALUES.join(', ')}`),
];
const updateTripLocationValidation = [];

const reportIssueValidation = [
  body('reason').isIn(['accident', 'breakdown', 'traffic_block', 'medical', 'other']).withMessage('Invalid reason'),
  body('notes').optional().isString(),
];

const resolveIncidentValidation = [
  body('resolution').isString().trim().notEmpty().withMessage('resolution is required'),
];

const rejectPodValidation = [
  body('reason').isString().trim().notEmpty().withMessage('reason is required'),
];

const MECHANIC_STATUS_VALUES = ['requested', 'mechanic_assigned', 'in_progress', 'resolved'];

const updateMechanicRequestValidation = [
  body('status').optional({ nullable: true, checkFalsy: true }).isIn(MECHANIC_STATUS_VALUES).withMessage(`status must be one of: ${MECHANIC_STATUS_VALUES.join(', ')}`),
  body('mechanicName').optional({ nullable: true, checkFalsy: true }).isString().isLength({ max: 150 }).withMessage('mechanicName must be 150 characters or fewer'),
  body('mechanicPhone').optional({ nullable: true, checkFalsy: true }).isString().isLength({ max: 20 }).withMessage('mechanicPhone must be 20 characters or fewer'),
  body('notes').optional({ nullable: true, checkFalsy: true }).isString().isLength({ max: 1000 }).withMessage('notes must be 1000 characters or fewer'),
];

const collectPaymentValidation = [
  body('mode').isIn(['upi', 'cash']).withMessage('mode must be either "upi" or "cash"'),
];

const toggleMaintenanceValidation = [
  body('under_maintenance').isBoolean().withMessage('under_maintenance must be true or false'),
];

module.exports = {
  updateTripStatusValidation, updateTripLocationValidation, reportIssueValidation, resolveIncidentValidation,
  updateMechanicRequestValidation, collectPaymentValidation, rejectPodValidation, toggleMaintenanceValidation,
};
