const express = require('express');
const router = express.Router();

const {
  listDevices, getDeviceByName, getDeviceByImei, linkDeviceToTruck,
  getTripReportSummary, getTripReportForDevice, getAlerts, getDeviceHistory,
  getTravelSummary, getTravelSummaryDays, getStoppageSummary, getStoppageForDevice, getDistanceReport,
  getPortReport, getPortEventsForDevice, getExpiry, setDeviceExpiry,
  requestImmobilize, getImmobilizeHistory, setDeviceOdometer, setDeviceOverride,
  createDeviceShareLink, getPublicDeviceTracking,
} = require('../controllers/tracking.controller');
const { authenticate, authorize, requireAdminPage } = require('../middleware/auth.middleware');
const { linkDeviceToTruckValidation } = require('../validations/tracking.validation');
const validate = require('../middleware/validate.middleware');

/**
 * @swagger
 * /api/tracking/devices:
 *   get:
 *     tags: [Tracking]
 *     summary: List every GPS tracker device on the account (admin only)
 *     description: Proxies Roadcast's Bolt Pull API "All Devices" endpoint.
 *     security:
 *       - BearerAuth: []
 *     responses:
 *       200:
 *         description: Devices fetched
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/SuccessResponse' }
 *       502:
 *         description: Failed to fetch devices from the tracking provider
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 */
router.get('/tracking/devices', authenticate, authorize('admin', 'staff', 'gps_owner'), requireAdminPage('tracking'), listDevices);

/**
 * @swagger
 * /api/tracking/devices/name/{name}:
 *   get:
 *     tags: [Tracking]
 *     summary: Get a single tracker device by its name (any authenticated role)
 *     description: Proxies Roadcast's Bolt Pull API "Single Device by Name" endpoint.
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: path
 *         name: name
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Device fetched
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/SuccessResponse' }
 *       404:
 *         description: Device not found
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 */
router.get('/tracking/devices/name/:name', authenticate, authorize('admin', 'staff', 'gps_owner'), requireAdminPage('tracking'), getDeviceByName);

/**
 * @swagger
 * /api/tracking/devices/imei/{imei}:
 *   get:
 *     tags: [Tracking]
 *     summary: Get a single tracker device by its vehicle IMEI (any authenticated role)
 *     description: Proxies Roadcast's Bolt Pull API "Single Device By IMEI" endpoint.
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: path
 *         name: imei
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Device fetched
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/SuccessResponse' }
 *       404:
 *         description: Device not found
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 */
router.get('/tracking/devices/imei/:imei', authenticate, authorize('admin', 'staff', 'gps_owner'), requireAdminPage('tracking'), getDeviceByImei);

// ─── Live-location share link — same access as the route above (live+cache fallback, gps_owner
// scoped to their granted set). GET /track/device/:token below is its public, unauthenticated
// counterpart — no authenticate/authorize/requireAdminPage at all, by design. ──────────────────
router.post('/tracking/devices/:imei/share-link', authenticate, authorize('admin', 'staff', 'gps_owner'), requireAdminPage('tracking'), createDeviceShareLink);
router.get('/track/device/:token', getPublicDeviceTracking);

/**
 * @swagger
 * /api/tracking/devices/{imei}/link-truck:
 *   patch:
 *     tags: [Tracking]
 *     summary: Link (or, with registration omitted, unlink) a GPS tracker to one of our trucks (admin/staff only)
 *     description: Looks the truck up by registration number — there's no separate truck picker. gps_owner accounts cannot call this; their own visibility is scoped separately via PATCH /api/admin/users/{id}/gps-devices.
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: path
 *         name: imei
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               registration: { type: string, description: "Omit or send empty to unlink whatever truck currently has this device" }
 *     responses:
 *       200:
 *         description: Device linked/unlinked
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/SuccessResponse' }
 *       404:
 *         description: No truck found with this registration number
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       409:
 *         description: This device is already linked to another truck
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 */
// admin/staff only — gps_owner's own visibility is scoped separately (Users.jsx's Device Access
// editor), and must never be self-expandable by relinking devices onto new trucks.
router.patch('/tracking/devices/:imei/link-truck', authenticate, authorize('admin', 'staff'), requireAdminPage('tracking'), linkDeviceToTruckValidation, validate, linkDeviceToTruck);

/**
 * @swagger
 * /api/tracking/reports/trips:
 *   get:
 *     tags: [Tracking]
 *     summary: Trip Report — one summary row per allowed vehicle for a date range (GPS owner app)
 *     description: |
 *       No vendor trip API exists — derived server-side from gps_position_history (see
 *       src/services/gpsTripDerivation.js), written by the gpsPollSweep.js poller. Defaults to
 *       today 00:00 IST through now; capped at 31 days.
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: query
 *         name: from
 *         schema: { type: string, format: date-time }
 *       - in: query
 *         name: to
 *         schema: { type: string, format: date-time }
 *     responses:
 *       200:
 *         description: Trip report fetched
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/SuccessResponse' }
 */
router.get('/tracking/reports/trips', authenticate, authorize('admin', 'staff', 'gps_owner'), requireAdminPage('tracking'), getTripReportSummary);

/**
 * @swagger
 * /api/tracking/reports/trips/{imei}:
 *   get:
 *     tags: [Tracking]
 *     summary: Trip Report — one entry per derived trip for a single vehicle (GPS owner app)
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: path
 *         name: imei
 *         required: true
 *         schema: { type: string }
 *       - in: query
 *         name: from
 *         schema: { type: string, format: date-time }
 *       - in: query
 *         name: to
 *         schema: { type: string, format: date-time }
 *     responses:
 *       200:
 *         description: Trip list fetched
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/SuccessResponse' }
 *       404:
 *         description: Device not found
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 */
router.get('/tracking/reports/trips/:imei', authenticate, authorize('admin', 'staff', 'gps_owner'), requireAdminPage('tracking'), getTripReportForDevice);

/**
 * @swagger
 * /api/tracking/alerts:
 *   get:
 *     tags: [Tracking]
 *     summary: Every alert on the user's allowed vehicles for one IST calendar day, newest first (GPS owner app)
 *     description: |
 *       Written by gpsPollSweep.js as it diffs each poll against the previous one —
 *       ignition_on/ignition_off/overspeed/power_cut/low_battery/sos. harsh_braking/tamper/
 *       geofence_in/geofence_out are not yet derivable (vendor sends no history for them on
 *       this account) — known gap, deferred.
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: query
 *         name: date
 *         schema: { type: string, example: "2026-12-01" }
 *     responses:
 *       200:
 *         description: Alerts fetched
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/SuccessResponse' }
 */
router.get('/tracking/alerts', authenticate, authorize('admin', 'staff', 'gps_owner'), requireAdminPage('tracking'), getAlerts);

/**
 * @swagger
 * /api/tracking/devices/{imei}/history:
 *   get:
 *     tags: [Tracking]
 *     summary: Playback — raw route points plus stops/trips/km/alerts totals for a range (GPS owner app)
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: path
 *         name: imei
 *         required: true
 *         schema: { type: string }
 *       - in: query
 *         name: from
 *         schema: { type: string, format: date-time }
 *       - in: query
 *         name: to
 *         schema: { type: string, format: date-time }
 *       - in: query
 *         name: interval_sec
 *         schema: { type: integer }
 *     responses:
 *       200:
 *         description: History fetched
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/SuccessResponse' }
 *       404:
 *         description: Device not found
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 */
router.get('/tracking/devices/:imei/history', authenticate, authorize('admin', 'staff', 'gps_owner'), requireAdminPage('tracking'), getDeviceHistory);

// ─── Travel Summary, Stoppage Report, Distance Report (GPS owner app, P2) ─────────────────────
router.get('/tracking/reports/travel', authenticate, authorize('admin', 'staff', 'gps_owner'), requireAdminPage('tracking'), getTravelSummary);
router.get('/tracking/reports/travel/:imei/days', authenticate, authorize('admin', 'staff', 'gps_owner'), requireAdminPage('tracking'), getTravelSummaryDays);
router.get('/tracking/reports/stoppage', authenticate, authorize('admin', 'staff', 'gps_owner'), requireAdminPage('tracking'), getStoppageSummary);
router.get('/tracking/reports/stoppage/:imei', authenticate, authorize('admin', 'staff', 'gps_owner'), requireAdminPage('tracking'), getStoppageForDevice);
router.get('/tracking/reports/distance', authenticate, authorize('admin', 'staff', 'gps_owner'), requireAdminPage('tracking'), getDistanceReport);

// ─── Port Report (P3) — IGN/Power only, see getPortReport's own comment for why ───────────────
router.get('/tracking/reports/ports', authenticate, authorize('admin', 'staff', 'gps_owner'), requireAdminPage('tracking'), getPortReport);
router.get('/tracking/reports/ports/:imei', authenticate, authorize('admin', 'staff', 'gps_owner'), requireAdminPage('tracking'), getPortEventsForDevice);

// ─── Expiry (P3) ────────────────────────────────────────────────────────────────────────────────
router.get('/tracking/expiry', authenticate, authorize('admin', 'staff', 'gps_owner'), requireAdminPage('tracking'), getExpiry);
router.patch('/admin/tracking/devices/:imei/expiry', authenticate, authorize('admin', 'staff'), requireAdminPage('tracking'), setDeviceExpiry);

// ─── Odometer correction — admin/staff only, an offset applied on top of the vendor's own
// reading (see setDeviceOdometer's own comment), for when that reading is wrong ────────────────
// Admin only — staff and gps_owner must get 403, not just have the option hidden client-side.
router.patch('/tracking/devices/:imei/odometer', authenticate, authorize('admin'), requireAdminPage('tracking'), setDeviceOdometer);

// ─── Device name/phone correction — admin/staff only, a plain text replacement for the
// vendor's own name/phone (see setDeviceOverride's own comment). Callable from either the
// Live Tracking page OR the Trucks page's Edit Truck modal (for a truck with a linked GPS
// device) — gated on either page permission, not just 'tracking', so a staff member who only
// has Trucks access isn't blocked from using it there. ──────────────────────────────────────
router.patch('/tracking/devices/:imei/override', authenticate, authorize('admin', 'staff'), requireAdminPage('tracking', 'trucks'), setDeviceOverride);

// ─── Immobilize (P3) — admin/staff only; NOT yet connected to a real vendor command API, see
// requestImmobilize's own comment — every call returns 501, never a false success ──────────────
router.post('/tracking/devices/:imei/immobilize', authenticate, authorize('admin', 'staff'), requireAdminPage('tracking'), requestImmobilize);
router.get('/tracking/devices/:imei/immobilize/history', authenticate, authorize('admin', 'staff', 'gps_owner'), requireAdminPage('tracking'), getImmobilizeHistory);

module.exports = router;
