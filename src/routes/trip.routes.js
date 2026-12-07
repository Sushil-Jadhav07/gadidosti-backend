const express = require('express');
const router = express.Router();

const {
  listTrips, getActiveTrip, getUpcomingTrip, getDriverDashboardSummary, getTrip, getTripByBooking, updateTripStatus, completeTripStop, declineTrip, updateTripLocation,
  toggleMaintenance,
  reportIssue, listIncidents, resolveIncident, updateMechanicRequest, uploadPod, verifyPod, rejectPod, collectPayment, getPodFile,
  createPaymentQrCode, getPaymentQrStatus, getPaymentQrImage,
} = require('../controllers/trip.controller');
const { authenticate, authorize } = require('../middleware/auth.middleware');
const validate = require('../middleware/validate.middleware');
const idempotent = require('../middleware/idempotency.middleware');
const upload = require('../middleware/upload.middleware');
const { podUpload } = require('../middleware/upload.middleware');
const {
  updateTripStatusValidation, updateTripLocationValidation, reportIssueValidation, resolveIncidentValidation,
  updateMechanicRequestValidation, collectPaymentValidation, rejectPodValidation, toggleMaintenanceValidation,
} = require('../validations/trip.validation');
const TripPodPhotoModel = require('../models/tripPodPhoto.model');

/**
 * @swagger
 * /api/trips:
 *   get:
 *     tags: [Trips]
 *     summary: List trips (role-scoped)
 *     description: broker/driver -> own trips only, admin -> all trips. Each item uses the same rich projection as GET /api/trips/{id}. truckId/driverId (broker/admin only, ignored for a driver's own list) narrow further, e.g. for the Trucks/Drivers fleet detail views' trip history.
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: query
 *         name: status
 *         schema: { type: string, enum: [confirmed, en_route_pickup, picked_up, in_transit, delivered, completed, cancelled] }
 *       - in: query
 *         name: truckId
 *         schema: { type: string, format: uuid }
 *       - in: query
 *         name: driverId
 *         schema: { type: string, format: uuid }
 *       - in: query
 *         name: page
 *         schema: { type: integer, default: 1 }
 *       - in: query
 *         name: limit
 *         schema: { type: integer, default: 10, maximum: 100 }
 *     responses:
 *       200:
 *         description: Trips fetched
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/SuccessResponse' }
 */
router.get('/trips', authenticate, authorize('broker', 'driver', 'admin'), listTrips);

/**
 * @swagger
 * /api/trips/active:
 *   get:
 *     tags: [Trips]
 *     summary: Get the driver's current in-progress trip
 *     description: Returns the richest shape in the API — nested pickup/drop/cargo objects, earnings, currentLocation. Returns { trip null } if there is none.
 *     security:
 *       - BearerAuth: []
 *     responses:
 *       200:
 *         description: Active trip fetched
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/SuccessResponse' }
 */
router.get('/trips/active', authenticate, authorize('driver'), getActiveTrip);

/**
 * @swagger
 * /api/trips/upcoming:
 *   get:
 *     tags: [Trips]
 *     summary: Get the driver's next assigned trip that hasn't started yet
 *     description: Status still 'confirmed' — distinct from /trips/active, which only returns a trip once it's in progress. Never returns the same trip as /trips/active. Returns { trip null } if there is none.
 *     security:
 *       - BearerAuth: []
 *     responses:
 *       200:
 *         description: Upcoming trip fetched
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/SuccessResponse' }
 */
router.get('/trips/upcoming', authenticate, authorize('driver'), getUpcomingTrip);

/**
 * @swagger
 * /api/trips/dashboard-summary:
 *   get:
 *     tags: [Trips]
 *     summary: Driver dashboard totals (Total Trips / Total Distance / Total Earnings)
 *     description: Aggregates the driver's own delivered/completed trips server-side, plus a current-vs-previous-month trend % per stat. Replaces the old client-side sum over GET /api/analytics/broker's settlement rows, which had no distance field and a payout amount rather than trip earnings.
 *     security:
 *       - BearerAuth: []
 *     responses:
 *       200:
 *         description: Dashboard summary fetched
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/SuccessResponse' }
 */
router.get('/trips/dashboard-summary', authenticate, authorize('driver'), getDriverDashboardSummary);

/**
 * @swagger
 * /api/trips/{id}:
 *   get:
 *     tags: [Trips]
 *     summary: Get a trip by ID
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string, format: uuid }
 *     responses:
 *       200:
 *         description: Trip fetched
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/SuccessResponse' }
 *       403:
 *         description: No access to this trip
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       404:
 *         description: Trip not found
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 */
router.get('/trips/:id', authenticate, authorize('broker', 'driver', 'admin'), getTrip);

/**
 * @swagger
 * /api/trips/booking/{bookingId}:
 *   get:
 *     tags: [Trips]
 *     summary: Find the trip linked to a booking (broker/driver/admin)
 *     description: Lets a booking-detail page that only knows the booking id discover its trip — e.g. a broker's JobDetail.jsx wiring up the delivery-completion flow. 404 if no trip exists yet (booking still mid-negotiation).
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: path
 *         name: bookingId
 *         required: true
 *         schema: { type: string, format: uuid }
 *     responses:
 *       200:
 *         description: Trip fetched
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/SuccessResponse' }
 *       403:
 *         description: You do not have access to this trip
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       404:
 *         description: No trip exists yet for this booking
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 */
router.get('/trips/booking/:bookingId', authenticate, authorize('broker', 'driver', 'admin'), getTripByBooking);

/**
 * @swagger
 * /api/trips/{id}/status:
 *   patch:
 *     tags: [Trips]
 *     summary: Advance a trip's status
 *     description: Appends a trip_timeline entry and mirrors the status onto the parent booking. Marking delivered/completed creates a pending settlement and increments the driver's total_trips.
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string, format: uuid }
 *       - in: header
 *         name: Idempotency-Key
 *         required: false
 *         description: Optional. A duplicate key + same user replays the original response instead of re-applying the status change.
 *         schema: { type: string }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [status]
 *             properties:
 *               status: { type: string, enum: [confirmed, en_route_pickup, picked_up, in_transit, delivered, completed, cancelled] }
 *     responses:
 *       200:
 *         description: Trip status updated
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/SuccessResponse' }
 */
router.patch('/trips/:id/status', authenticate, authorize('broker', 'driver', 'admin'), idempotent('PATCH /trips/:id/status'), updateTripStatusValidation, validate, updateTripStatus);

/**
 * @swagger
 * /api/trips/{id}/stops/{index}/complete:
 *   patch:
 *     tags: [Trips]
 *     summary: Mark one extra loading/unloading stop complete (proximity-gated, driver only)
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string, format: uuid }
 *       - in: path
 *         name: index
 *         required: true
 *         schema: { type: integer }
 *     responses:
 *       200:
 *         description: Stop completed
 *       409:
 *         description: Too far from the stop, an earlier stop of the same type is still pending, or it's already done
 */
router.patch('/trips/:id/stops/:index/complete', authenticate, authorize('driver', 'broker', 'admin'), completeTripStop);

/**
 * @swagger
 * /api/trips/{id}/decline:
 *   post:
 *     tags: [Trips]
 *     summary: Driver declines a trip before starting it
 *     description: Only allowed while the trip is still 'confirmed' (not yet started). Frees the driver/truck, clears the assignment on the booking so the broker can assign someone else, and deletes the trip row. Once en route to pickup or beyond, use report-issue instead.
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string, format: uuid }
 *     responses:
 *       200:
 *         description: Trip declined
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/SuccessResponse' }
 *       409:
 *         description: Trip already started
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 */
router.post('/trips/:id/decline', authenticate, authorize('driver'), declineTrip);

/**
 * @swagger
 * /api/trips/{id}/location:
 *   patch:
 *     tags: [Trips]
 *     summary: Update the driver's live location for a trip
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string, format: uuid }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [lat, lng]
 *             properties:
 *               lat: { type: number }
 *               lng: { type: number }
 *     responses:
 *       200:
 *         description: Location updated
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/SuccessResponse' }
 */
router.patch('/trips/:id/location', authenticate, authorize('driver'), updateTripLocationValidation, validate, updateTripLocation);

/**
 * @swagger
 * /api/trips/{id}/maintenance:
 *   patch:
 *     tags: [Trips]
 *     summary: Toggle a trip's "under maintenance" overlay flag (driver only)
 *     description: >
 *       Separate from the trip's real status — never advances or changes it. Turning it on
 *       notifies the client and every admin; turning it off just clears the flag (no "previous
 *       status" to restore, since the real status was never touched).
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [under_maintenance]
 *             properties:
 *               under_maintenance: { type: boolean }
 *     responses:
 *       200: { description: Flag updated }
 *       403: { description: Not this trip's driver }
 *       404: { description: Trip not found }
 *       409: { description: Trip is not in an active state }
 */
router.patch('/trips/:id/maintenance', authenticate, authorize('driver'), toggleMaintenanceValidation, validate, toggleMaintenance);

/**
 * @swagger
 * /api/trips/{id}/report-issue:
 *   post:
 *     tags: [Trips]
 *     summary: Report a mid-trip incident (driver only)
 *     description: Only allowed while the trip is active (confirmed/en_route_pickup/picked_up/in_transit). Creates a trip_incidents row and immediately notifies the trip's broker and the booking's client.
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string, format: uuid }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [reason]
 *             properties:
 *               reason: { type: string, enum: [accident, breakdown, traffic_block, medical, other] }
 *               notes: { type: string, nullable: true }
 *     responses:
 *       201:
 *         description: Incident reported
 *         content:
 *           application/json:
 *             schema:
 *               allOf:
 *                 - $ref: '#/components/schemas/SuccessResponse'
 *                 - type: object
 *                   properties:
 *                     data:
 *                       type: object
 *                       properties:
 *                         incident: { $ref: '#/components/schemas/TripIncident' }
 *       403:
 *         description: Not your trip
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       409:
 *         description: Trip is not in an active state
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 */
router.post('/trips/:id/report-issue', authenticate, authorize('driver'), reportIssueValidation, validate, reportIssue);

/**
 * @swagger
 * /api/trips/{id}/incidents:
 *   get:
 *     tags: [Trips]
 *     summary: List incidents reported on a trip
 *     description: Accessible by the trip's broker, driver, client (via the owning booking), or admin.
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string, format: uuid }
 *     responses:
 *       200:
 *         description: Incidents fetched
 *         content:
 *           application/json:
 *             schema:
 *               allOf:
 *                 - $ref: '#/components/schemas/SuccessResponse'
 *                 - type: object
 *                   properties:
 *                     data:
 *                       type: object
 *                       properties:
 *                         incidents: { type: array, items: { $ref: '#/components/schemas/TripIncident' } }
 *       403:
 *         description: No access to this trip
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 */
router.get('/trips/:id/incidents', authenticate, listIncidents);

/**
 * @swagger
 * /api/trips/{id}/incidents/{incidentId}/resolve:
 *   patch:
 *     tags: [Trips]
 *     summary: Mark a trip incident resolved (broker or admin only)
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string, format: uuid }
 *       - in: path
 *         name: incidentId
 *         required: true
 *         schema: { type: string, format: uuid }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [resolution]
 *             properties:
 *               resolution: { type: string, example: 'Backup truck dispatched, driver swapped.' }
 *     responses:
 *       200:
 *         description: Incident resolved
 *         content:
 *           application/json:
 *             schema:
 *               allOf:
 *                 - $ref: '#/components/schemas/SuccessResponse'
 *                 - type: object
 *                   properties:
 *                     data:
 *                       type: object
 *                       properties:
 *                         incident: { $ref: '#/components/schemas/TripIncident' }
 *       404:
 *         description: Incident not found
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       409:
 *         description: Incident already resolved
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 */
router.patch('/trips/:id/incidents/:incidentId/resolve', authenticate, authorize('broker', 'admin'), resolveIncidentValidation, validate, resolveIncident);

/**
 * @swagger
 * /api/trips/{id}/incidents/{incidentId}/mechanic:
 *   patch:
 *     tags: [Trips]
 *     summary: Update the mechanic dispatch status for a breakdown incident (broker or admin only)
 *     description: |
 *       Only valid for incidents reported with reason='breakdown' — every such incident gets a linked
 *       mechanic_requests row automatically when the driver reports it. Lets the broker track "mechanic
 *       arranged" / "in progress" before fully closing the incident. Setting status to 'resolved' here
 *       also resolves the underlying trip_incidents row, same as the generic resolve endpoint above.
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string, format: uuid }
 *       - in: path
 *         name: incidentId
 *         required: true
 *         schema: { type: string, format: uuid }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               status:         { type: string, enum: [requested, mechanic_assigned, in_progress, resolved] }
 *               mechanicName:   { type: string, nullable: true }
 *               mechanicPhone:  { type: string, nullable: true }
 *               notes:          { type: string, nullable: true, description: "Broker's dispatch notes — separate from the driver's original report notes" }
 *     responses:
 *       200:
 *         description: Mechanic request updated — returns the full incident (with the updated mechanicRequest nested inside)
 *         content:
 *           application/json:
 *             schema:
 *               allOf:
 *                 - $ref: '#/components/schemas/SuccessResponse'
 *                 - type: object
 *                   properties:
 *                     data:
 *                       type: object
 *                       properties:
 *                         incident: { $ref: '#/components/schemas/TripIncident' }
 *       400:
 *         description: This incident has no linked mechanic request (not a breakdown)
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       404:
 *         description: Incident not found
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 */
router.patch('/trips/:id/incidents/:incidentId/mechanic', authenticate, authorize('broker', 'admin'), updateMechanicRequestValidation, validate, updateMechanicRequest);

/**
 * @swagger
 * /api/trips/{id}/pod:
 *   post:
 *     tags: [Trips]
 *     summary: Upload proof-of-delivery photos (driver only)
 *     description: Multipart upload, up to 6 photos per trip (across all calls combined) — same pattern as POST /api/kyc/documents/upload. Only the assigned driver may upload, and only while the trip is in_transit or delivered. Each file becomes its own trip_pod_photos row; trips.pod_url is set once, from the first photo ever uploaded.
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string, format: uuid }
 *     requestBody:
 *       required: true
 *       content:
 *         multipart/form-data:
 *           schema:
 *             type: object
 *             properties:
 *               files: { type: array, items: { type: string, format: binary } }
 *     responses:
 *       200:
 *         description: Proof of delivery uploaded
 *         content:
 *           application/json:
 *             schema:
 *               allOf:
 *                 - $ref: '#/components/schemas/SuccessResponse'
 *                 - type: object
 *                   properties:
 *                     data:
 *                       type: object
 *                       properties:
 *                         podPhotos:
 *                           type: array
 *                           items: { type: string }
 *                           description: Every photo URL uploaded for this trip so far (including ones from earlier calls), not just this call's.
 *       403:
 *         description: Not your trip
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       409:
 *         description: Trip is not in_transit or delivered
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       422:
 *         description: No files uploaded, or the trip already has (or this call would exceed) 6 photos
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 */
router.post('/trips/:id/pod', authenticate, authorize('driver', 'broker', 'admin'), podUpload.array('files', TripPodPhotoModel.MAX_PHOTOS_PER_TRIP), uploadPod);

/**
 * @swagger
 * /api/trips/{id}/pod/verify:
 *   patch:
 *     tags: [Trips]
 *     summary: Client approves the driver's uploaded proof of delivery
 *     description: Only the booking's own client. Only valid while pod_status is pending_verification. Doesn't complete the trip itself — the driver's app calls PATCH /trips/{id}/status {completed} next, which is now gated on pod_status being verified.
 *     security:
 *       - BearerAuth: []
 *     responses:
 *       200:
 *         description: Approved
 *       403:
 *         description: Not your booking
 *       409:
 *         description: Nothing waiting for review
 */
router.patch('/trips/:id/pod/verify', authenticate, authorize('client'), verifyPod);

/**
 * @swagger
 * /api/trips/{id}/pod/reject:
 *   patch:
 *     tags: [Trips]
 *     summary: Client rejects the driver's uploaded proof of delivery
 *     description: Only the booking's own client. Sends the driver back to re-upload — the next upload that meets the minimum photo count re-submits for review automatically.
 *     security:
 *       - BearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [reason]
 *             properties:
 *               reason: { type: string }
 *     responses:
 *       200:
 *         description: Rejected
 *       403:
 *         description: Not your booking
 *       409:
 *         description: Nothing waiting for review
 */
router.patch('/trips/:id/pod/reject', authenticate, authorize('client'), rejectPodValidation, validate, rejectPod);

/**
 * @swagger
 * /api/trips/{id}/collect-payment:
 *   patch:
 *     tags: [Trips]
 *     summary: Record how COD payment was collected (driver only)
 *     description: Only valid while the linked booking's payment_status is still 'pending' — flips it to 'paid', records payment_mode and paid_at, and notifies the client and broker.
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string, format: uuid }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [mode]
 *             properties:
 *               mode: { type: string, enum: [upi, cash] }
 *     responses:
 *       200:
 *         description: Payment recorded
 *         content:
 *           application/json:
 *             schema:
 *               allOf:
 *                 - $ref: '#/components/schemas/SuccessResponse'
 *                 - type: object
 *                   properties:
 *                     data:
 *                       type: object
 *                       properties:
 *                         paymentStatus: { type: string, enum: [paid] }
 *                         paymentMode: { type: string, enum: [upi, cash] }
 *       403:
 *         description: Not your trip
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       409:
 *         description: Payment already recorded for this booking
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 */
router.patch('/trips/:id/collect-payment', authenticate, authorize('driver', 'broker'), collectPaymentValidation, validate, collectPayment);

/**
 * @swagger
 * /api/trips/{id}/collect-payment/qr:
 *   post:
 *     tags: [Trips]
 *     summary: Generate (or reuse) a Razorpay-verified payment QR for this trip (driver/broker)
 *     description: |
 *       Only meaningful with PAYMENT_PROVIDER=razorpay. Unlike the raw UPI-intent QR
 *       (Personal/Company, entirely client-side), this QR is created via Razorpay's own QR
 *       Code API and independently confirmed by Razorpay — poll GET .../qr/status, or wait for
 *       the qr_code.credited webhook, instead of the driver self-reporting "payment received".
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string, format: uuid }
 *     responses:
 *       200:
 *         description: QR code ready
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/SuccessResponse' }
 *       403:
 *         description: Not your trip
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       409:
 *         description: Already paid, or Razorpay isn't the active payment provider
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 */
router.post('/trips/:id/collect-payment/qr', authenticate, authorize('driver', 'broker'), createPaymentQrCode);

/**
 * @swagger
 * /api/trips/{id}/collect-payment/qr/status:
 *   get:
 *     tags: [Trips]
 *     summary: Poll whether this trip's Razorpay QR has been paid yet (driver/broker)
 *     description: |
 *       Immediate-feedback complement to the qr_code.credited webhook — if paid, this finalizes
 *       the payment the same way PATCH .../collect-payment does (idempotent either way, in case
 *       the webhook already beat this poll to it).
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string, format: uuid }
 *     responses:
 *       200:
 *         description: "{ paid: boolean }"
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/SuccessResponse' }
 *       404:
 *         description: No QR code has been generated for this trip yet
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 */
router.get('/trips/:id/collect-payment/qr/status', authenticate, authorize('driver', 'broker'), getPaymentQrStatus);

/**
 * @swagger
 * /api/trips/{id}/collect-payment/qr/image:
 *   get:
 *     tags: [Trips]
 *     summary: Same-origin proxy for this trip's Razorpay QR poster image (driver/broker)
 *     description: Streams Razorpay's own CDN-hosted QR image through our server so the frontend can read its pixel data via <canvas> (auto-cropping the QR out of the branded poster) without hitting a cross-origin canvas-taint error.
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string, format: uuid }
 *     responses:
 *       200:
 *         description: The QR image bytes
 *       404:
 *         description: No QR image available for this trip
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 */
router.get('/trips/:id/collect-payment/qr/image', authenticate, authorize('driver', 'broker'), getPaymentQrImage);

/**
 * @swagger
 * /api/trips/pod/file/{id}:
 *   get:
 *     tags: [Trips]
 *     summary: Serve a proof-of-delivery file (STORAGE_PROVIDER=postgres only)
 *     description: Mirrors GET /api/kyc/documents/file/{id}. Visible to anyone who can view the trip (client/broker/driver/admin).
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string, format: uuid }
 *     responses:
 *       200:
 *         description: File bytes
 *       403:
 *         description: No access to this file
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       404:
 *         description: File not found
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 */
router.get('/trips/pod/file/:id', authenticate, getPodFile);

module.exports = router;
