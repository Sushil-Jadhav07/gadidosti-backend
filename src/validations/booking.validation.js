const { body } = require('express-validator');
const { TRUCK_TYPE_VALUES, LEGACY_TRUCK_CATEGORIES, TRUCK_BODY_TYPE_VALUES } = require('../constants/truckTypes');
const { GST_REGEX } = require('./kyc.validation');

const TRANSPORT_TYPES = ['intra', 'inter'];
// 'part' (part-load — a booking mode, not a truck size) is still selectable on top of every
// real truck type, plus the legacy small/medium/large a booking may still reference.
const BOOKING_TRUCK_CATEGORIES = [...TRUCK_TYPE_VALUES, ...LEGACY_TRUCK_CATEGORIES, 'part'];

const isWithinCity = (location, city) =>
  String(location || '').toLowerCase().includes(String(city || '').toLowerCase());

// Nothing here is required — every field is optional. Values are still format/enum-checked
// when present (an invalid transport_type is still rejected), but omitting a field is always
// allowed, including pickup_location/drop_location/city.
//
// city is only meaningful for an intra-city booking — the single city both pickup and drop
// are expected to fall within. Inter-city bookings cross city lines by definition, so no city
// field applies there. The within-city check below only runs when transport_type is "intra"
// AND city AND the location being checked are all present — it's a conditional cross-check,
// not a requirement that any of them be given.
// "Within the city" is checked as a plain case-insensitive substring match against the
// address text (e.g. city="Indore" matches "...Indore, Madhya Pradesh 452005") — there's no
// geocoding-based city lookup wired into validation, since the default LOCATION_PROVIDER=fake
// has no real address data to check against.
const createBookingValidation = [
  body('pickup_location').optional({ nullable: true, checkFalsy: true }).trim(),
  body('drop_location').optional({ nullable: true, checkFalsy: true }).trim(),
  // Optional at the validation layer — createBooking itself enforces these once the admin
  // pincode whitelist is populated (see GeofenceModel.isAnyConfigured).
  body('pickup_pincode').optional({ nullable: true, checkFalsy: true }).trim().isLength({ max: 10 }),
  body('drop_pincode').optional({ nullable: true, checkFalsy: true }).trim().isLength({ max: 10 }),
  body('transport_type').optional({ nullable: true, checkFalsy: true })
    .isIn(TRANSPORT_TYPES).withMessage(`transport_type must be one of: ${TRANSPORT_TYPES.join(', ')}`),
  body('city').optional({ nullable: true, checkFalsy: true }).trim(),

  body('pickup_location').custom((value, { req }) => {
    if ((req.body.transport_type || 'intra') !== 'intra' || !req.body.city || !value) return true;
    if (!isWithinCity(value, req.body.city)) {
      throw new Error(`pickup_location must be within ${req.body.city} for an intra-city booking`);
    }
    return true;
  }),
  body('drop_location').custom((value, { req }) => {
    if ((req.body.transport_type || 'intra') !== 'intra' || !req.body.city || !value) return true;
    if (!isWithinCity(value, req.body.city)) {
      throw new Error(`drop_location must be within ${req.body.city} for an intra-city booking`);
    }
    return true;
  }),

  // Extra stops beyond the single pickup/drop pair — e.g. picking up from two warehouses
  // before heading to drop, or unloading part of the load at two different points. Each item
  // is optional and loosely shaped; nothing inside is required either.
  body('add_loading_location').optional({ nullable: true }).isArray().withMessage('add_loading_location must be an array'),
  body('add_loading_location.*.location').optional({ nullable: true, checkFalsy: true }).trim().isString(),
  body('add_loading_location.*.lat').optional({ nullable: true, checkFalsy: true }).isFloat({ min: -90, max: 90 }).withMessage('add_loading_location[].lat must be a valid latitude'),
  body('add_loading_location.*.lng').optional({ nullable: true, checkFalsy: true }).isFloat({ min: -180, max: 180 }).withMessage('add_loading_location[].lng must be a valid longitude'),

  body('add_unloading_location').optional({ nullable: true }).isArray().withMessage('add_unloading_location must be an array'),
  body('add_unloading_location.*.location').optional({ nullable: true, checkFalsy: true }).trim().isString(),
  body('add_unloading_location.*.lat').optional({ nullable: true, checkFalsy: true }).isFloat({ min: -90, max: 90 }).withMessage('add_unloading_location[].lat must be a valid latitude'),
  body('add_unloading_location.*.lng').optional({ nullable: true, checkFalsy: true }).isFloat({ min: -180, max: 180 }).withMessage('add_unloading_location[].lng must be a valid longitude'),

  // Mutually-exclusive "Find Truck" (broadcast to nearby drivers) vs "Search for Broker"
  // (pick one broker) — both optional; omitting search_mode entirely keeps the legacy
  // broadcast-to-all-eligible-brokers behavior (see booking.controller.js's broadcastBooking).
  // 'part_load' — "Part Truck": broadcastBooking() fans this out exactly like 'truck' does, just
  // matched against a narrower pool (drivers who've toggled their own truck into Part Truck
  // mode — see TruckModel.findPartTruckCandidates) instead of every available truck.
  body('search_mode').optional({ nullable: true, checkFalsy: true })
    .isIn(['truck', 'broker', 'part_load']).withMessage('search_mode must be one of: truck, broker, part_load'),
  // A part-load booking is useless without a real weight — broadcastBooking's
  // TruckModel.findPartTruckCandidates needs a real weightTons to run its capacity check at all,
  // so a booking created without one (the weight input left at its default and somehow not
  // carried through, or any other client bug) would otherwise broadcast to nobody with no way to
  // ever find a truck. Caught here instead, with a clear message, rather than failing silently.
  body('weight').if(body('search_mode').equals('part_load'))
    .isFloat({ min: 0.01 }).withMessage('weight is required for a Part Truck booking'),
  // Optional narrowing on top of a Part Truck booking — "only match drivers whose truck is this
  // size" instead of any size. Purely a matching filter (TruckModel.findPartTruckCandidates'
  // category param); it never changes truck_category itself, which stays 'part' regardless.
  body('part_truck_size_category').optional({ nullable: true, checkFalsy: true })
    .isIn([...TRUCK_TYPE_VALUES, ...LEGACY_TRUCK_CATEGORIES]).withMessage(`part_truck_size_category must be one of: ${[...TRUCK_TYPE_VALUES, ...LEGACY_TRUCK_CATEGORIES].join(', ')}`),
  body('search_radius_km').optional({ nullable: true, checkFalsy: true })
    .isFloat({ min: 0.5, max: 200 }).withMessage('search_radius_km must be between 0.5 and 200'),
  body('broker_id').optional({ nullable: true, checkFalsy: true }).isUUID().withMessage('broker_id must be a valid UUID'),

  // Open vs closed truck body — an optional filter on top of truck_category; only meaningful for
  // search_mode "truck" (Find Truck matches against it, see booking.controller.js's
  // broadcastBooking), but accepted regardless of search_mode so the client can set it before
  // search_mode is chosen.
  body('truck_body_type').optional({ nullable: true, checkFalsy: true })
    .isIn(TRUCK_BODY_TYPE_VALUES).withMessage(`truck_body_type must be one of: ${TRUCK_BODY_TYPE_VALUES.join(', ')}`),

  // Book Later — is_scheduled requires scheduled_date to actually mean something (the deferred
  // broadcast time is computed from it).
  body('is_scheduled').optional({ nullable: true }).isBoolean().withMessage('is_scheduled must be a boolean'),
  body('scheduled_date').optional({ nullable: true, checkFalsy: true }).isISO8601().withMessage('scheduled_date must be a valid date-time'),
  body('is_scheduled').custom((value, { req }) => {
    if (!value) return true;
    if (!req.body.scheduled_date) throw new Error('scheduled_date is required when is_scheduled is true');
    if (new Date(req.body.scheduled_date).getTime() <= Date.now()) throw new Error('scheduled_date must be in the future when is_scheduled is true');
    return true;
  }),

  // Express Delivery — intra-city only (confirmed scope); the controller re-checks this too
  // (validation alone can't see is_express against a transport_type that's still defaulting to
  // 'intra' when omitted, so both layers matter here).
  body('is_express').optional({ nullable: true }).isBoolean().withMessage('is_express must be a boolean'),
  body('is_express').custom((value, { req }) => {
    if (!value) return true;
    if ((req.body.transport_type || 'intra') !== 'intra') {
      throw new Error('Express Delivery is only available for intra-city bookings');
    }
    return true;
  }),

  // Who's liable for the freight's RCM GST — format-checked here only; the controller enforces
  // billing_party_name/billing_party_gstin actually being present once billed_to is 'receiver'
  // (same "optional at this layer, required with a clear error code in the controller" pattern
  // as pickup_pincode/drop_pincode above).
  body('billed_to').optional({ nullable: true, checkFalsy: true })
    .isIn(['self', 'receiver']).withMessage('billed_to must be one of: self, receiver'),
  body('billing_party_name').optional({ nullable: true, checkFalsy: true }).trim().isLength({ max: 200 }),
  body('billing_party_gstin').optional({ nullable: true, checkFalsy: true }).trim()
    .matches(GST_REGEX).withMessage('billing_party_gstin must be a valid 15-character GSTIN'),

  // E-Way Bill number — optional at booking creation (the client often doesn't have one yet
  // this far ahead of pickup); becomes mandatory from the driver at pickup instead if still
  // missing by then — see trip.controller.js's updateTripStatus.
  body('eway_bill_number').optional({ nullable: true, checkFalsy: true }).trim().isLength({ max: 30 }),
];

const quoteBookingValidation = [
  body('truck_category').trim().notEmpty().withMessage('truck_category is required')
    .isIn(BOOKING_TRUCK_CATEGORIES).withMessage(`truck_category must be one of: ${BOOKING_TRUCK_CATEGORIES.join(', ')}`),
  body('transport_type').optional({ nullable: true, checkFalsy: true })
    .isIn(TRANSPORT_TYPES).withMessage(`transport_type must be one of: ${TRANSPORT_TYPES.join(', ')}`),
  body('distance').notEmpty().withMessage('distance is required')
    .isFloat({ min: 0 }).withMessage('distance must be a positive number'),
  body('capacity_used_pct').optional({ nullable: true, checkFalsy: true })
    .isFloat({ min: 0, max: 100 }).withMessage('capacity_used_pct must be between 0 and 100'),
  body('duration_min').optional({ nullable: true, checkFalsy: true }).isFloat({ min: 0 }),
  body('duration_in_traffic_min').optional({ nullable: true, checkFalsy: true }).isFloat({ min: 0 }),
  body('is_express').optional({ nullable: true }).isBoolean().withMessage('is_express must be a boolean'),
];

// PATCH /api/bookings/:id (admin price/trip-detail edit) — every field optional, since a caller
// only ever sends the ones it's actually changing (updateBookingDetails itself 422s if none of
// these are present at all).
const updateBookingDetailsValidation = [
  body('pickup').optional({ checkFalsy: true }).isString().trim().notEmpty().withMessage('pickup must not be empty'),
  body('drop').optional({ checkFalsy: true }).isString().trim().notEmpty().withMessage('drop must not be empty'),
  body('truck_category').optional({ checkFalsy: true }).isString(),
  body('material').optional({ checkFalsy: true }).isString().isLength({ max: 255 }),
  body('weight').optional({ nullable: true }).isFloat({ min: 0 }).withMessage('weight must be a non-negative number'),
  body('weight_unit').optional({ checkFalsy: true }).isString(),
  body('quantity').optional({ nullable: true }).isInt({ min: 0 }).withMessage('quantity must be a non-negative integer'),
  body('amount').optional({ nullable: true }).isFloat({ min: 1 }).withMessage('amount must be a positive number'),
];

module.exports = { createBookingValidation, quoteBookingValidation, updateBookingDetailsValidation };
