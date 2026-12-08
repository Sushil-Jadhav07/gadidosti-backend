const { body } = require('express-validator');
const { TRUCK_TYPE_VALUES, LEGACY_TRUCK_CATEGORIES } = require('../constants/truckTypes');
const { ADMIN_PAGE_KEYS } = require('../constants/adminPages');

const registerValidation = [];
const loginValidation = [];

// Loose Indian vehicle-registration format, e.g. "MH12AB1234" or "MH-12-AB-1234" — mirrors
// vehicle.validation.js's REGISTRATION_REGEX (duplicated rather than cross-imported, since
// the two validation files don't otherwise depend on each other).
const REGISTRATION_REGEX = /^[A-Z]{2}[-\s]?\d{1,2}[-\s]?[A-Z]{1,3}[-\s]?\d{1,4}$/i;
// Mirrors vehicle.validation.js's TRUCK_CATEGORIES/CURRENT_YEAR — the "Truck Type" dropdown on
// this form is the same category enum used everywhere else trucks are created, not a separate
// freeform "type" field.
const TRUCK_CATEGORIES = [...TRUCK_TYPE_VALUES, ...LEGACY_TRUCK_CATEGORIES];
const CURRENT_YEAR = new Date().getFullYear();

// Self-service signup for an independent owner-operator driver — creates the account and
// their own truck in one request, so this form needs both account fields and full truck
// details up front. Same required/optional split as vehicle.validation.js's
// createTruckValidation (registration/category/capacity required, make/year/insurance_expiry
// optional), for consistency with the broker-driven "Add Truck" flow.
const registerDriverWithTruckValidation = [
  body('name').trim().notEmpty().withMessage('Name is required').isLength({ max: 100 }),
  body('phone').trim().notEmpty().withMessage('Phone number is required')
    .matches(/^\d{10}$/).withMessage('Phone number must be 10 digits'),
  body('email').trim().notEmpty().withMessage('Email is required').isEmail().withMessage('Enter a valid email address'),
  body('registration').trim().notEmpty().withMessage('Vehicle registration number is required')
    .matches(REGISTRATION_REGEX).withMessage('Registration number looks invalid, e.g. MH-12-AB-1234'),
  body('category').trim().notEmpty().withMessage('Truck type is required')
    .isIn(TRUCK_CATEGORIES).withMessage(`Truck type must be one of: ${TRUCK_CATEGORIES.join(', ')}`),
  body('capacity').trim().notEmpty().withMessage('Capacity is required'),
  body('make').optional({ nullable: true, checkFalsy: true }).trim().isLength({ max: 60 }),
  body('year').optional({ nullable: true, checkFalsy: true }).isInt({ min: 1990, max: CURRENT_YEAR + 1 }).withMessage(`Year must be between 1990 and ${CURRENT_YEAR + 1}`),
  body('insurance_expiry').optional({ nullable: true, checkFalsy: true }).isISO8601().withMessage('Insurance expiry must be a valid date'),
  body('password').notEmpty().withMessage('Password is required')
    .isLength({ min: 6 }).withMessage('Password must be at least 6 characters'),
  body('confirm_password').notEmpty().withMessage('Please confirm your password')
    .custom((value, { req }) => {
      if (value !== req.body.password) throw new Error('Passwords do not match');
      return true;
    }),
];

// Matches the contract already documented in auth.routes.js's swagger block for
// POST /api/auth/admin/register ("Email is required for admin accounts").
const registerAdminValidation = [
  body('name').trim().notEmpty().withMessage('Name is required').isLength({ max: 100 }),
  body('phone').trim().notEmpty().withMessage('Phone number is required')
    .matches(/^\d{10}$/).withMessage('Phone number must be 10 digits'),
  body('email').trim().notEmpty().withMessage('Email is required').isEmail().withMessage('Enter a valid email address'),
  body('password').notEmpty().withMessage('Password is required')
    .isLength({ min: 8 }).withMessage('Password must be at least 8 characters'),
  body('role').optional().isIn(['admin', 'staff', 'gps_owner']).withMessage("Role must be 'admin', 'staff', or 'gps_owner'"),
];
const sendOtpValidation = [];
const verifyOtpValidation = [];
const forgotPasswordValidation = [];
const resetPasswordValidation = [];
const refreshTokenValidation = [];
const updateProfileValidation = [];
const changePasswordValidation = [];

// POST /api/auth/change-password — the GPS owner app's own contract (old_password/new_password,
// distinct from user.routes.js's PATCH /api/users/change-password, which other apps already use
// with current_password and no token refresh — left untouched, this is a separate endpoint).
const authChangePasswordValidation = [
  body('old_password').notEmpty().withMessage('old_password is required'),
  body('new_password').isLength({ min: 6 }).withMessage('new_password must be at least 6 characters'),
];
const googleSignInValidation = [];
const updateUserStatusValidation = [];

// ─── PATCH /api/admin/users/:id/permissions ────────────────────────────────────
const updateUserPagePermissionsValidation = [
  body('pages').isArray().withMessage('pages must be an array'),
  body('pages.*').isIn(ADMIN_PAGE_KEYS).withMessage(`Each page must be one of: ${ADMIN_PAGE_KEYS.join(', ')}`),
];

// ─── PATCH /api/admin/users/:id/gps-devices ────────────────────────────────────
const updateUserGpsDevicesValidation = [
  body('device_imeis').isArray().withMessage('device_imeis must be an array'),
  body('device_imeis.*').isString().trim().notEmpty().withMessage('Each device_imei must be a non-empty string'),
];

module.exports = {
  registerValidation,
  registerAdminValidation,
  registerDriverWithTruckValidation,
  loginValidation,
  sendOtpValidation,
  verifyOtpValidation,
  forgotPasswordValidation,
  resetPasswordValidation,
  refreshTokenValidation,
  updateProfileValidation,
  changePasswordValidation,
  authChangePasswordValidation,
  googleSignInValidation,
  updateUserStatusValidation,
  updateUserPagePermissionsValidation,
  updateUserGpsDevicesValidation,
};
