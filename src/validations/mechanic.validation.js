const { query } = require('express-validator');
const { MECHANIC_CATEGORY_KEYS, MECHANIC_RADIUS_KM } = require('../constants/mechanicCategories');

// GET /api/mechanics/nearby. radius_km outside the allowed range is rejected (422), never
// silently clamped — the caller should know the search they asked for isn't the one that ran.
const nearbyMechanicsValidation = [
  query('latitude')
    .exists({ checkFalsy: true }).withMessage('latitude is required').bail()
    .isFloat({ min: -90, max: 90 }).withMessage('latitude must be a valid latitude between -90 and 90'),
  query('longitude')
    .exists({ checkFalsy: true }).withMessage('longitude is required').bail()
    .isFloat({ min: -180, max: 180 }).withMessage('longitude must be a valid longitude between -180 and 180'),
  query('radius_km').optional()
    .isFloat({ min: MECHANIC_RADIUS_KM.min, max: MECHANIC_RADIUS_KM.max })
    .withMessage(`radius_km must be a number between ${MECHANIC_RADIUS_KM.min} and ${MECHANIC_RADIUS_KM.max}`),
  query('category').optional()
    .isIn(MECHANIC_CATEGORY_KEYS).withMessage(`category must be one of: ${MECHANIC_CATEGORY_KEYS.join(', ')}`),
];

module.exports = { nearbyMechanicsValidation };
