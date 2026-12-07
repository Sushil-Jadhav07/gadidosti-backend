const { query } = require('express-validator');
const {
  LOGISTICS_CATEGORY_KEYS, LOGISTICS_RADIUS_KM, CITY_MAX_LENGTH, CITY_MIN_LENGTH, isValidCity,
} = require('../constants/logisticsCategories');

const given = (req, name) => req.query[name] !== undefined;

// GET /api/logistics/nearby — exactly one search mode per request:
//   city mode:     ?city=Nagpur
//   location mode: ?latitude=..&longitude=..[&radius_km=..]
// The mode is never guessed: a request that mixes the two, or supplies neither, is rejected
// with 422, and radius_km outside 1-100 is rejected rather than clamped.
//
// The "which mode" rules are separate chains from the value checks on purpose: .optional()
// switches off every validator in its chain when the parameter is absent, and these rules
// are exactly about parameters being absent.
const nearbyLogisticsValidation = [
  query('city').custom((value, { req }) => {
    if (!given(req, 'city') && !given(req, 'latitude') && !given(req, 'longitude')) {
      throw new Error('Provide either city, or latitude and longitude');
    }
    if (given(req, 'city') && (given(req, 'latitude') || given(req, 'longitude'))) {
      throw new Error('city cannot be combined with latitude/longitude — use one search mode');
    }
    return true;
  }),
  query('latitude').custom((value, { req }) => {
    if (!given(req, 'latitude') && given(req, 'longitude')) throw new Error('latitude is required when longitude is provided');
    return true;
  }),
  query('longitude').custom((value, { req }) => {
    if (!given(req, 'longitude') && given(req, 'latitude')) throw new Error('longitude is required when latitude is provided');
    return true;
  }),

  query('city').optional()
    .custom((value) => typeof value === 'string' && value.trim().length > 0).withMessage('city must not be empty').bail()
    .custom((value) => isValidCity(value))
    .withMessage(`city must be ${CITY_MIN_LENGTH}-${CITY_MAX_LENGTH} characters and contain only letters, spaces, dots, commas, hyphens or apostrophes`),
  query('latitude').optional()
    .custom((value) => typeof value === 'string').withMessage('latitude must be a single value').bail()
    .isFloat({ min: -90, max: 90 }).withMessage('latitude must be a valid latitude between -90 and 90'),
  query('longitude').optional()
    .custom((value) => typeof value === 'string').withMessage('longitude must be a single value').bail()
    .isFloat({ min: -180, max: 180 }).withMessage('longitude must be a valid longitude between -180 and 180'),
  query('radius_km').optional()
    .custom((value, { req }) => !given(req, 'city')).withMessage('radius_km applies only to latitude/longitude searches').bail()
    .custom((value) => typeof value === 'string').withMessage('radius_km must be a single value').bail()
    .isFloat({ min: LOGISTICS_RADIUS_KM.min, max: LOGISTICS_RADIUS_KM.max })
    .withMessage(`radius_km must be a number between ${LOGISTICS_RADIUS_KM.min} and ${LOGISTICS_RADIUS_KM.max}`),
  query('category').optional()
    .isIn(LOGISTICS_CATEGORY_KEYS).withMessage(`category must be one of: ${LOGISTICS_CATEGORY_KEYS.join(', ')}`),
];

module.exports = { nearbyLogisticsValidation };
