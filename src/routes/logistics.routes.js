const express = require('express');
const router = express.Router();

const { listNearbyLogistics } = require('../controllers/logistics.controller');
const { authenticate, authorize, requireAdminPage } = require('../middleware/auth.middleware');
const validate = require('../middleware/validate.middleware');
const logisticsSearchRateLimit = require('../middleware/logisticsSearchRateLimit.middleware');
const { nearbyLogisticsValidation } = require('../validations/logistics.validation');

/**
 * @swagger
 * /api/logistics/nearby:
 *   get:
 *     tags: [Logistics]
 *     summary: Find goods transport brokers and logistics companies (driver, admin, staff)
 *     description: >
 *       Live search of Google Maps listings, either by city name (`city`) or around coordinates
 *       (`latitude` + `longitude`, optional `radius_km`). Exactly one mode must be used; mixing
 *       them or supplying neither is a 422. City results keep Google's relevance order and have
 *       no distance; location results are limited to the radius and sorted nearest first.
 *       Without `category` both categories are searched (one Google request each, 20 results
 *       each at most, duplicates removed). Results are suggestions only - they are not verified
 *       by GadiDost (categoryVerified=false), are not GadiDost brokers and say nothing about
 *       available loads. Missing values are null. No trip is required and nothing is stored.
 *       Limited to 10 requests per minute per caller. Show with "Google Maps" attribution.
 *       admin/staff use this from the admin dashboard's Logistics Discovery page (staff needs
 *       the 'logistics_discovery' page permission) — there was a broker-side page too, briefly;
 *       it was removed in favor of this one admin-only page, so broker is no longer allowed here.
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - in: query
 *         name: city
 *         required: false
 *         description: City mode. 2-100 characters; letters, spaces, dots, commas, hyphens, apostrophes.
 *         schema: { type: string, example: Nagpur }
 *       - in: query
 *         name: latitude
 *         required: false
 *         description: Location mode (with longitude).
 *         schema: { type: number, minimum: -90, maximum: 90 }
 *       - in: query
 *         name: longitude
 *         required: false
 *         description: Location mode (with latitude).
 *         schema: { type: number, minimum: -180, maximum: 180 }
 *       - in: query
 *         name: radius_km
 *         required: false
 *         description: Location mode only. Values outside 1-100 are rejected with 422 (not clamped).
 *         schema: { type: number, minimum: 1, maximum: 100, default: 50 }
 *       - in: query
 *         name: category
 *         required: false
 *         description: Omit to search both categories.
 *         schema: { type: string, enum: [goods_transport_broker, logistics_company] }
 *     responses:
 *       200:
 *         description: Search completed - results may be an empty array
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success: { type: boolean, example: true }
 *                 message: { type: string, example: Logistics businesses retrieved successfully }
 *                 data:
 *                   type: object
 *                   properties:
 *                     searchMode: { type: string, enum: [city, location] }
 *                     city:       { type: string, nullable: true }
 *                     center:
 *                       type: object
 *                       nullable: true
 *                       properties:
 *                         latitude:  { type: number }
 *                         longitude: { type: number }
 *                     radiusKm:         { type: number, nullable: true }
 *                     categories:       { type: array, items: { type: string } }
 *                     total:            { type: integer }
 *                     categoryVerified: { type: boolean, example: false }
 *                     disclaimer:       { type: string }
 *                     attribution:
 *                       type: object
 *                       properties:
 *                         provider: { type: string, example: Google Maps }
 *                         required: { type: boolean, example: true }
 *                     results:
 *                       type: array
 *                       items:
 *                         type: object
 *                         properties:
 *                           placeId:            { type: string }
 *                           name:               { type: string }
 *                           category:           { type: string, enum: [goods_transport_broker, logistics_company], description: The search that ranked this place highest - not a verified business type }
 *                           matchedCategories:  { type: array, items: { type: string }, description: Every category search that returned this place }
 *                           categoryVerified:   { type: boolean, example: false }
 *                           phone:              { type: string, nullable: true }
 *                           phoneAvailable:     { type: boolean }
 *                           internationalPhone: { type: string, nullable: true }
 *                           address:            { type: string, nullable: true }
 *                           latitude:           { type: number, nullable: true }
 *                           longitude:          { type: number, nullable: true }
 *                           mapsUrl:            { type: string, nullable: true }
 *                           websiteUrl:         { type: string, nullable: true }
 *                           rating:             { type: number, nullable: true }
 *                           reviewCount:        { type: integer, nullable: true }
 *                           businessStatus:     { type: string, nullable: true }
 *                           openNow:            { type: boolean, nullable: true }
 *                           openingHours:       { type: array, nullable: true, items: { type: string } }
 *                           googlePrimaryType:  { type: string, nullable: true }
 *                           distanceKm:         { type: number, nullable: true, description: Location mode only - straight-line distance }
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
 *         description: Only drivers can search
 *       422:
 *         description: Invalid or conflicting search parameters
 *       429:
 *         description: More than 10 searches in a minute
 *       503:
 *         description: Search is switched off or the search provider is unavailable
 */
router.get(
  '/logistics/nearby',
  authenticate,
  authorize('driver', 'admin', 'staff'),
  requireAdminPage('logistics_discovery'),
  logisticsSearchRateLimit,
  nearbyLogisticsValidation,
  validate,
  listNearbyLogistics
);

module.exports = router;
