const express = require('express');
const router = express.Router();

const { listNearbyMechanics } = require('../controllers/mechanic.controller');
const { authenticate, authorize, requireAdminPage } = require('../middleware/auth.middleware');
const validate = require('../middleware/validate.middleware');
const mechanicSearchRateLimit = require('../middleware/mechanicSearchRateLimit.middleware');
const { nearbyMechanicsValidation } = require('../validations/mechanic.validation');

/**
 * @swagger
 * /api/mechanics/nearby:
 *   get:
 *     tags: [Mechanics]
 *     summary: Find repair workshops near a location (driver, admin, staff)
 *     description: >
 *       Live search of Google Maps for vehicle repair businesses around the supplied coordinates,
 *       nearest first. Does not require an active trip, creates no record and is unrelated to the
 *       breakdown incident / mechanic dispatch flow under /api/trips. Results are not verified by
 *       GadiDost (every item has specializationVerified=false) and many have no phone number
 *       (phoneAvailable=false) — missing values are returned as null, never filled in. At most 20
 *       results, no pagination. Limited to 10 requests per minute per caller. Results must be
 *       shown with "Google Maps" attribution. admin/staff use this from the admin dashboard's
 *       Mechanics page (staff needs the 'mechanics' page permission); the rate limit and every
 *       other behaviour is identical to the driver app's use of this same endpoint.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: query
 *         name: latitude
 *         required: true
 *         schema: { type: number, minimum: -90, maximum: 90 }
 *       - in: query
 *         name: longitude
 *         required: true
 *         schema: { type: number, minimum: -180, maximum: 180 }
 *       - in: query
 *         name: radius_km
 *         required: false
 *         description: Search radius in km. Values outside 1-100 are rejected with 422 (not clamped).
 *         schema: { type: number, minimum: 1, maximum: 100, default: 50 }
 *       - in: query
 *         name: category
 *         required: false
 *         schema:
 *           type: string
 *           default: truck_repair
 *           enum: [truck_repair, heavy_vehicle_repair, diesel_engine_repair, truck_tyre_repair, roadside_assistance]
 *     responses:
 *       200:
 *         description: Search completed — mechanics may be an empty array
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success: { type: boolean, example: true }
 *                 message: { type: string, example: Nearby mechanics fetched }
 *                 data:
 *                   type: object
 *                   properties:
 *                     center:
 *                       type: object
 *                       properties:
 *                         latitude:  { type: number }
 *                         longitude: { type: number }
 *                     radiusKm:               { type: number, example: 50 }
 *                     category:               { type: string, example: truck_repair }
 *                     count:                  { type: integer }
 *                     specializationVerified: { type: boolean, example: false }
 *                     disclaimer:             { type: string }
 *                     attribution:
 *                       type: object
 *                       properties:
 *                         provider: { type: string, example: Google Maps }
 *                         required: { type: boolean, example: true }
 *                     mechanics:
 *                       type: array
 *                       items:
 *                         type: object
 *                         properties:
 *                           placeId:                { type: string }
 *                           name:                   { type: string }
 *                           address:                { type: string, nullable: true }
 *                           latitude:               { type: number }
 *                           longitude:              { type: number }
 *                           distanceKm:             { type: number, description: Straight-line distance from the supplied coordinates }
 *                           phone:                  { type: string, nullable: true }
 *                           internationalPhone:     { type: string, nullable: true }
 *                           phoneAvailable:         { type: boolean }
 *                           rating:                 { type: number, nullable: true }
 *                           reviewCount:            { type: integer, nullable: true }
 *                           businessStatus:         { type: string, nullable: true }
 *                           openNow:                { type: boolean, nullable: true }
 *                           openingHours:           { type: array, nullable: true, items: { type: string } }
 *                           googlePrimaryType:      { type: string, nullable: true }
 *                           specializationVerified: { type: boolean, example: false }
 *                           mapsUrl:                { type: string, nullable: true }
 *                           directionsUrl:          { type: string, nullable: true }
 *                           thirdPartyAttributions:
 *                             type: array
 *                             items:
 *                               type: object
 *                               properties:
 *                                 provider:    { type: string }
 *                                 providerUri: { type: string, nullable: true }
 *       401:
 *         description: Not authenticated
 *       403:
 *         description: Only drivers can search for mechanics
 *       422:
 *         description: Invalid latitude, longitude, radius_km or category
 *       429:
 *         description: More than 10 searches in a minute
 *       503:
 *         description: Mechanic search is switched off or the search provider is unavailable
 */
router.get(
  '/mechanics/nearby',
  authenticate,
  authorize('driver', 'admin', 'staff'),
  requireAdminPage('mechanics'),
  mechanicSearchRateLimit,
  nearbyMechanicsValidation,
  validate,
  listNearbyMechanics
);

module.exports = router;
