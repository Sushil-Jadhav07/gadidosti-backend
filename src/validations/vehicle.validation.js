const { body, query } = require('express-validator');
const { TRUCK_TYPE_VALUES, LEGACY_TRUCK_CATEGORIES, TRUCK_BODY_TYPE_VALUES } = require('../constants/truckTypes');

// The 8 new specific types, plus the old small/medium/large (existing trucks aren't force-
// migrated — see db/51vehicle_pricing.sql) and 'part' (kept for backward compat, even though no
// frontend truck-creation form actually offers it as a truck size).
const TRUCK_CATEGORIES = [...TRUCK_TYPE_VALUES, ...LEGACY_TRUCK_CATEGORIES, 'part'];
// Loose Indian vehicle-registration format, e.g. "MH12AB1234" or "MH-12-AB-1234".
const REGISTRATION_REGEX = /^[A-Z]{2}[-\s]?\d{1,2}[-\s]?[A-Z]{1,3}[-\s]?\d{1,4}$/i;
const CURRENT_YEAR = new Date().getFullYear();

// Only meaningful when the caller is an admin (a broker's own id is always used regardless of
// what's in the body) — see resolveBrokerId in vehicle.controller.js.
const brokerIdValidation = body('broker_id').optional({ nullable: true, checkFalsy: true }).isUUID().withMessage('broker_id must be a valid UUID');

const createTruckValidation = [
  body('registration').trim().notEmpty().withMessage('Registration number is required')
    .matches(REGISTRATION_REGEX).withMessage('Registration number looks invalid, e.g. MH-12-AB-1234'),
  body('type').trim().notEmpty().withMessage('Truck type is required'),
  body('category').trim().notEmpty().withMessage('Category is required')
    .isIn(TRUCK_CATEGORIES).withMessage(`Category must be one of: ${TRUCK_CATEGORIES.join(', ')}`),
  body('capacity').trim().notEmpty().withMessage('Capacity is required'),
  body('make').optional({ nullable: true, checkFalsy: true }).trim().isLength({ max: 60 }),
  body('year').optional({ nullable: true, checkFalsy: true }).isInt({ min: 1990, max: CURRENT_YEAR + 1 }).withMessage(`Year must be between 1990 and ${CURRENT_YEAR + 1}`),
  body('insurance_expiry').optional({ nullable: true, checkFalsy: true }).isISO8601().withMessage('Insurance expiry must be a valid date'),
  body('body_type').optional({ nullable: true, checkFalsy: true }).trim()
    .isIn(TRUCK_BODY_TYPE_VALUES).withMessage(`body_type must be one of: ${TRUCK_BODY_TYPE_VALUES.join(', ')}`),
  // Machine-usable capacity, in tons — separate from the free-text `capacity` display field
  // (e.g. "18 Ton"). Optional; a truck with none set can still toggle Part Truck mode on, it
  // just never matches a new part-load request while already on_trip (see
  // TruckModel.findPartTruckCandidates), only while idle.
  body('capacity_tons').optional({ nullable: true, checkFalsy: true })
    .isFloat({ min: 0.01, max: 100 }).withMessage('capacity_tons must be a positive number'),
  brokerIdValidation,
];

const updateTruckValidation = [
  body('registration').optional({ nullable: true, checkFalsy: true }).trim()
    .matches(REGISTRATION_REGEX).withMessage('Registration number looks invalid, e.g. MH-12-AB-1234'),
  body('category').optional({ nullable: true, checkFalsy: true }).trim()
    .isIn(TRUCK_CATEGORIES).withMessage(`Category must be one of: ${TRUCK_CATEGORIES.join(', ')}`),
  body('capacity').optional({ nullable: true, checkFalsy: true }).trim().notEmpty().withMessage('Capacity cannot be blank'),
  body('type').optional({ nullable: true, checkFalsy: true }).trim().notEmpty().withMessage('Truck type cannot be blank'),
  body('make').optional({ nullable: true, checkFalsy: true }).trim().isLength({ max: 60 }),
  body('year').optional({ nullable: true, checkFalsy: true }).isInt({ min: 1990, max: CURRENT_YEAR + 1 }).withMessage(`Year must be between 1990 and ${CURRENT_YEAR + 1}`),
  body('insurance_expiry').optional({ nullable: true, checkFalsy: true }).isISO8601().withMessage('Insurance expiry must be a valid date'),
  body('body_type').optional({ nullable: true, checkFalsy: true }).trim()
    .isIn(TRUCK_BODY_TYPE_VALUES).withMessage(`body_type must be one of: ${TRUCK_BODY_TYPE_VALUES.join(', ')}`),
  body('capacity_tons').optional({ nullable: true, checkFalsy: true })
    .isFloat({ min: 0.01, max: 100 }).withMessage('capacity_tons must be a positive number'),
  body('status').optional({ nullable: true, checkFalsy: true }).isIn(['available', 'on_trip', 'maintenance']).withMessage('Invalid status'),
];

const createDriverValidation = [brokerIdValidation];

const updateDriverValidation = [
  body('license_no').optional({ nullable: true, checkFalsy: true }).trim().isLength({ max: 20 }),
  body('license_expiry').optional({ nullable: true, checkFalsy: true }).isISO8601().withMessage('License expiry must be a valid date'),
  body('aadhaar').optional({ nullable: true, checkFalsy: true }).trim().matches(/^\d{12}$/).withMessage('Aadhaar must be 12 digits'),
  body('status').optional({ nullable: true, checkFalsy: true }).isIn(['available', 'on_trip', 'offline']).withMessage('Invalid status'),
];

const registerDriverValidation = [
  body('name').trim().notEmpty().withMessage('Name is required').isLength({ max: 100 }),
  body('phone').trim().notEmpty().withMessage('Phone number is required')
    .matches(/^\d{10}$/).withMessage('Phone number must be 10 digits'),
  body('email').trim().notEmpty().withMessage('Email is required').isEmail().withMessage('Enter a valid email address'),
  body('license_no').optional({ nullable: true, checkFalsy: true }).trim().isLength({ max: 20 }),
  body('license_expiry').optional({ nullable: true, checkFalsy: true }).isISO8601().withMessage('License expiry must be a valid date'),
  body('aadhaar').optional({ nullable: true, checkFalsy: true }).trim().matches(/^\d{12}$/).withMessage('Aadhaar must be 12 digits'),
  brokerIdValidation,
];

const updateDriverLocationValidation = [
  body('lat').isFloat({ min: -90, max: 90 }).withMessage('lat must be a valid latitude'),
  body('lng').isFloat({ min: -180, max: 180 }).withMessage('lng must be a valid longitude'),
];

const assignDriverValidation = [
  body('driver_id').notEmpty().withMessage('driver_id is required').isUUID().withMessage('driver_id must be a valid UUID'),
];

const nearbyTrucksValidation = [
  query('pickup_lat').isFloat({ min: -90, max: 90 }).withMessage('pickup_lat must be a valid latitude'),
  query('pickup_lng').isFloat({ min: -180, max: 180 }).withMessage('pickup_lng must be a valid longitude'),
  query('truck_category').optional({ nullable: true, checkFalsy: true })
    .isIn(TRUCK_CATEGORIES).withMessage(`truck_category must be one of: ${TRUCK_CATEGORIES.join(', ')}`),
  query('capacity').optional({ nullable: true, checkFalsy: true }).trim().isLength({ max: 60 }),
  query('body_type').optional({ nullable: true, checkFalsy: true })
    .isIn(TRUCK_BODY_TYPE_VALUES).withMessage(`body_type must be one of: ${TRUCK_BODY_TYPE_VALUES.join(', ')}`),
  query('radius_km').optional({ nullable: true, checkFalsy: true }).isFloat({ min: 0 }).withMessage('radius_km must be a positive number'),
];

const truckModeValidation = [
  body('part_truck_mode').isBoolean().withMessage('part_truck_mode must be true or false'),
];

const acceptingLoadsValidation = [
  body('accepting_loads').isBoolean().withMessage('accepting_loads must be true or false'),
];

module.exports = {
  createTruckValidation, updateTruckValidation, createDriverValidation, updateDriverValidation,
  registerDriverValidation, updateDriverLocationValidation, assignDriverValidation, nearbyTrucksValidation,
  truckModeValidation, acceptingLoadsValidation,
};
