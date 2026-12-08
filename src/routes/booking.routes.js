const express = require('express');
const router = express.Router();

const { createBooking, validateLocation, quoteBooking, listBookings, getBooking, trackBooking, requestTruckForBooking, updateBookingDetails, adminAssignDriver, cancelBooking, payBooking, payFromWallet, createPaymentOrder, verifyBookingPayment, rateBooking, deleteBooking, getClientAnalytics, listEligibleBrokers, listBookingDriverRequests, rebroadcastBooking, getAdvanceAmount, markToBeBilled, createTrackingShareLink, getPublicTracking, getReassignmentHistory } = require('../controllers/booking.controller');
const { getBookingOffers } = require('../controllers/job.controller');
const { authenticate, authorize, requireAdminPage } = require('../middleware/auth.middleware');
const validate = require('../middleware/validate.middleware');
const idempotent = require('../middleware/idempotency.middleware');
const { createBookingValidation, quoteBookingValidation, updateBookingDetailsValidation } = require('../validations/booking.validation');
const { requestTruckValidation, adminAssignDriverValidation } = require('../validations/driverRequest.validation');

/**
 * @swagger
 * /api/bookings/validate-location:
 *   post:
 *     tags: [Bookings]
 *     summary: Check the Locations step before letting the user continue (client)
 *     description: |
 *       Stateless — creates nothing. Runs the exact same pickup_location/drop_location/transport_type/city rule as POST /api/bookings (see that endpoint's description), so a 200 here guarantees these same location fields will pass validation on the real POST /api/bookings call later. Call this right after the user fills in the Locations step. Nothing here is required — an empty body is valid too; this only rejects when city is given with transport_type=intra and pickup_location/drop_location don't fall within it.
 *     security:
 *       - BearerAuth: []
 *     requestBody:
 *       required: false
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               pickup_location: { type: string }
 *               drop_location: { type: string }
 *               transport_type: { type: string, enum: [intra, inter], default: intra }
 *               city: { type: string, description: "Not required. When given together with transport_type=intra (or omitted) and pickup_location/drop_location, both must fall within it." }
 *     responses:
 *       200:
 *         description: Location is valid
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/SuccessResponse' }
 *       422:
 *         description: city missing for an intra-city booking, or pickup_location/drop_location not within the given city
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 */
router.post('/bookings/validate-location', authenticate, authorize('client'), createBookingValidation, validate, validateLocation);

/**
 * @swagger
 * /api/bookings/quote:
 *   post:
 *     tags: [Bookings]
 *     summary: Preview a price estimate before creating a booking (any authenticated role)
 *     description: Runs the same PricingModel.estimate() calculation POST /api/bookings uses internally when distance is given — call this on the Truck-selection step to show a live price per truck category without creating anything. Reads live from GET /api/admin/pricing's config, so results always match the current admin-configured rates.
 *     security:
 *       - BearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [truck_category, distance]
 *             properties:
 *               truck_category: { type: string, enum: [small, medium, large, part] }
 *               transport_type: { type: string, enum: [intra, inter], default: intra }
 *               distance: { type: number, description: "In km" }
 *               capacity_used_pct: { type: number, description: "Only used when truck_category=part" }
 *               duration_min: { type: number, nullable: true, description: "Traffic-free ETA in minutes, from GET /api/config/distance — enables the traffic surge multiplier when given together with duration_in_traffic_min" }
 *               duration_in_traffic_min: { type: number, nullable: true, description: "Live-traffic ETA in minutes, from GET /api/config/distance" }
 *     responses:
 *       200:
 *         description: Pricing estimate calculated — shape depends on truck_category/transport_type (see PricingModel.estimate)
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/SuccessResponse' }
 *       404:
 *         description: Pricing configuration not found
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       422:
 *         description: Validation errors
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 */
router.post('/bookings/quote', authenticate, quoteBookingValidation, validate, quoteBooking);

/**
 * @swagger
 * /api/bookings:
 *   post:
 *     tags: [Bookings]
 *     summary: Create a booking (client)
 *     description: |
 *       No broker or truck is assigned at creation — the booking is broadcast as a job_request to every KYC-verified, active broker. Brokers may counter or decline; the client picks one via PATCH /api/jobs/requests/{id}/client-accept, which confirms the booking and auto-declines every other offer. The winning broker then assigns a driver + truck via POST /api/jobs/{id}/assign-driver.
 *
 *       **Nothing in this request body is required** — an empty body creates a booking with every field null/default. This is intentional: the frontend wizard collects fields across several steps, and the client may submit before every step is filled in.
 *
 *       **transport_type / city rule (only checked when the relevant fields are present):** for an **intra-city** booking (transport_type omitted or "intra"), if both `city` and `pickup_location`/`drop_location` are given, the locations must fall within that city (checked as a case-insensitive substring match, e.g. city="Indore" matches an address containing "...Indore, Madhya Pradesh..."). For an **inter-city** booking (transport_type "inter"), `city` does not apply.
 *     security:
 *       - BearerAuth: []
 *     requestBody:
 *       required: false
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               pickup_location: { type: string }
 *               pickup_lat: { type: number }
 *               pickup_lng: { type: number }
 *               drop_location: { type: string }
 *               drop_lat: { type: number }
 *               drop_lng: { type: number }
 *               transport_type: { type: string, enum: [intra, inter], default: intra }
 *               city: { type: string, description: "Not required. When given together with transport_type=intra (or omitted) and pickup_location/drop_location, both must fall within it." }
 *               add_loading_location:
 *                 type: array
 *                 description: Extra pickup stops beyond pickup_location, e.g. collecting from more than one warehouse before heading to drop.
 *                 items:
 *                   type: object
 *                   properties:
 *                     location: { type: string }
 *                     lat: { type: number }
 *                     lng: { type: number }
 *               add_unloading_location:
 *                 type: array
 *                 description: Extra drop stops beyond drop_location, e.g. unloading part of the load at more than one point.
 *                 items:
 *                   type: object
 *                   properties:
 *                     location: { type: string }
 *                     lat: { type: number }
 *                     lng: { type: number }
 *               truck_type: { type: string }
 *               truck_category: { type: string, enum: [small, medium, large, part] }
 *               weight: { type: number }
 *               weight_unit: { type: string, default: tons }
 *               quantity: { type: integer }
 *               material: { type: string }
 *               notes: { type: string }
 *               scheduled_date: { type: string, format: date-time }
 *               distance: { type: number, description: "If provided, pricing is auto-computed" }
 *               duration_min: { type: number, nullable: true }
 *               duration_in_traffic_min: { type: number, nullable: true }
 *               amount: { type: number, description: "Overrides the auto-computed total when provided" }
 *               payment_status: { type: string, enum: [paid, pending], default: pending, description: "'paid' for Pay Now, 'pending' for Pay Later — no real payment gateway is wired up, this just records the client's choice" }
 *               search_mode: { type: string, enum: [truck, broker], description: "Mutually exclusive. 'truck' = broadcast to every available driver within search_radius_km (first to accept wins). 'broker' = send the request to exactly one broker (broker_id, required in this mode) instead of every eligible broker. Omit entirely to keep the legacy behavior (broadcast to every eligible broker)." }
 *               search_radius_km: { type: number, description: "Only used when search_mode='truck'. Defaults to 15km if omitted." }
 *               broker_id: { type: string, format: uuid, description: "Required when search_mode='broker' — pick one from GET /api/bookings/eligible-brokers." }
 *               is_scheduled: { type: boolean, default: false, description: "Book Later — when true, scheduled_date is required and in the future; the broker/driver broadcast is deferred until shortly before that time instead of firing immediately." }
 *     parameters:
 *       - in: header
 *         name: Idempotency-Key
 *         required: false
 *         description: Optional. A duplicate key + same user replays the original booking response instead of creating a new one.
 *         schema: { type: string }
 *     responses:
 *       201:
 *         description: Booking created
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/SuccessResponse' }
 *       422:
 *         description: Validation errors — an invalid (not missing) transport_type/lat/lng/array shape, or pickup_location/drop_location not within the given city when city is present
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 */
router.post('/bookings', authenticate, authorize('client'), idempotent('POST /bookings'), createBookingValidation, validate, createBooking);

/**
 * @swagger
 * /api/bookings/eligible-brokers:
 *   get:
 *     tags: [Bookings]
 *     summary: List brokers eligible for a "Search for Broker" pick (client)
 *     description: |
 *       Not booking-scoped — call this before POST /api/bookings so the client can browse and
 *       pick exactly one broker (search_mode='broker', broker_id in the create-booking request)
 *       instead of broadcasting to every eligible broker. Same eligibility rule as the legacy
 *       broadcast (KYC-verified, active, online, service_city match when city is given), plus
 *       display fields (name, phone, fleet size) for the picker UI.
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: query
 *         name: city
 *         schema: { type: string }
 *         description: Optional. Matches broker_profiles.service_city; omit to list every eligible broker regardless of zone.
 *     responses:
 *       200:
 *         description: Eligible brokers fetched
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/SuccessResponse' }
 */
router.get('/bookings/eligible-brokers', authenticate, authorize('client'), listEligibleBrokers);

/**
 * @swagger
 * /api/bookings:
 *   get:
 *     tags: [Bookings]
 *     summary: List bookings (role-scoped — one endpoint covers client/broker/driver/admin)
 *     description: client -> own bookings, broker -> bookings assigned to them, driver -> bookings assigned to them, admin -> every booking. No separate per-role endpoint exists — the scoping is automatic based on the caller's role.
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: query
 *         name: status
 *         description: Comma-separated to match multiple statuses, e.g. "pending,confirmed"
 *         schema: { type: string }
 *       - in: query
 *         name: sort
 *         schema: { type: string, enum: [asc, desc], default: desc }
 *       - in: query
 *         name: page
 *         schema: { type: integer, default: 1 }
 *       - in: query
 *         name: limit
 *         schema: { type: integer, default: 10, maximum: 100 }
 *     responses:
 *       200:
 *         description: Bookings fetched
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/SuccessResponse' }
 */
// requireAdminPage no-ops for anyone except 'staff' (see auth.middleware.js) — client/broker/
// driver/admin are completely unaffected; a staff account needs 'bookings' or 'invoices' (the
// Invoices admin page reuses this exact endpoint) to see anything here at all.
router.get('/bookings', authenticate, requireAdminPage('bookings', 'invoices'), listBookings);

/**
 * @swagger
 * /api/bookings/{id}:
 *   get:
 *     tags: [Bookings]
 *     summary: Get a single booking (role-scoped — client/broker/driver see only their own, admin sees any)
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string, format: uuid }
 *     responses:
 *       200:
 *         description: Booking fetched
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/SuccessResponse' }
 *       403:
 *         description: You do not have access to this booking
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       404:
 *         description: Booking not found
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 */
router.get('/bookings/:id', authenticate, requireAdminPage('bookings', 'invoices'), getBooking);

/**
 * @swagger
 * /api/bookings/{id}:
 *   patch:
 *     tags: [Bookings]
 *     summary: Edit a booking's price/trip details (admin) — the only way to set `amount` on a
 *       booking that was created with none (e.g. a WhatsApp-sourced lead), which must happen
 *       before POST /api/admin/bookings/{id}/assign-driver can meaningfully price a driver request.
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string, format: uuid }
 *     responses:
 *       200:
 *         description: Booking updated
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/SuccessResponse' }
 *       404:
 *         description: Booking not found
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 */
router.patch('/bookings/:id', authenticate, authorize('admin', 'staff'), requireAdminPage('bookings'), updateBookingDetailsValidation, validate, updateBookingDetails);

/**
 * @swagger
 * /api/bookings/{id}/track:
 *   get:
 *     tags: [Bookings]
 *     summary: Live driver location + ETA for the tracking screen (role-scoped — same access rule as GET /api/bookings/{id})
 *     description: Polled by the frontend every 5-10s — plain lat/lng snapshot, no WebSocket infra. Returns null driverLat/driverLng/lastLocationAt/distanceRemainingKm/etaMinutes until a driver is assigned and has reported a location. Also surfaces the latest unresolved trip incident (if any) so the tracking screen can show a banner without a separate call.
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string, format: uuid }
 *     responses:
 *       200:
 *         description: Booking location fetched
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/SuccessResponse' }
 *       403:
 *         description: You do not have access to this booking
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       404:
 *         description: Booking not found
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 */
router.get('/bookings/:id/track', authenticate, trackBooking);

/**
 * @swagger
 * /api/bookings/{id}/track/share-link:
 *   post:
 *     tags: [Bookings]
 *     summary: Generate (or re-fetch) a public tracking share link
 *     description: Idempotent — a booking has exactly one share token for its whole lifetime, minted the first time this is called and reused after. Anyone who can already view the booking (client/broker/driver/admin) may create/re-fetch its link. The returned shareUrl points at a public, unauthenticated page — see GET /api/track/{token}.
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string, format: uuid }
 *     responses:
 *       200:
 *         description: Tracking link created
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/SuccessResponse' }
 *       403:
 *         description: You do not have access to this booking
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       404:
 *         description: Booking not found
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 */
router.post('/bookings/:id/track/share-link', authenticate, createTrackingShareLink);

/**
 * @swagger
 * /api/bookings/{id}/offers:
 *   get:
 *     tags: [Bookings]
 *     summary: List every broker offer (job_requests row) for one of the client's own bookings
 *     description: |
 *       Client-only. The counterpart to GET /api/jobs/requests (a broker's view of offers they've
 *       sent) — this is the client's view of every broker who's responded to a broadcast booking.
 *       Includes declined offers (not just still-open ones) so the client's UI can show the full
 *       picture, e.g. greyed out rather than removed. Polled by the client app's broker-broadcast
 *       negotiation screen (ChooseBroker.jsx) every few seconds while offers are still open.
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string, format: uuid }
 *     responses:
 *       200:
 *         description: Offers fetched
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/SuccessResponse' }
 *       403:
 *         description: Not your booking
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       404:
 *         description: Booking not found
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 */
router.get('/bookings/:id/offers', authenticate, authorize('client'), getBookingOffers);

/**
 * @swagger
 * /api/bookings/{id}/driver-requests:
 *   get:
 *     tags: [Bookings]
 *     summary: List every driver_requests sibling for one of the client's own bookings
 *     description: |
 *       The driver_requests counterpart to GET /api/bookings/{id}/offers. Needed for
 *       search_mode='truck' ("Find Truck") bookings, which fan out to one driver_requests row
 *       per available driver within radius — GET /api/driver-requests/booking/{bookingId} predates
 *       this fan-out and only ever returns the single most-recently-created row, which isn't
 *       necessarily the one that ends up accepted. Poll this instead while waiting for any driver
 *       in the broadcast to respond.
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string, format: uuid }
 *     responses:
 *       200:
 *         description: Driver requests fetched
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/SuccessResponse' }
 *       403:
 *         description: Not your booking
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       404:
 *         description: Booking not found
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 */
router.get('/bookings/:id/driver-requests', authenticate, authorize('client'), listBookingDriverRequests);

/**
 * @swagger
 * /api/bookings/{id}/rebroadcast:
 *   patch:
 *     tags: [Bookings]
 *     summary: Re-notify nearby drivers for a "Find Truck" booking (client only)
 *     description: |
 *       "Search Again" on the Find Truck waiting screen — re-runs the nearby-driver fan-out.
 *       A driver who declined the first round is a legitimate candidate again (eligibility is
 *       their current status/location, not driver_requests history) — this is deliberately how
 *       a declined driver gets another chance. Only a driver still mid-negotiation on an earlier
 *       round (any non-'declined' row) is skipped, to avoid a redundant second live request.
 *       Only valid while `search_mode` is `'truck'` and the booking is still `'pending'`.
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string, format: uuid }
 *     responses:
 *       200:
 *         description: Nearby drivers notified again
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/SuccessResponse' }
 *       403:
 *         description: Not your booking
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       404:
 *         description: Booking not found
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       409:
 *         description: Not a Find Truck booking, or no longer pending
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 */
router.patch('/bookings/:id/rebroadcast', authenticate, authorize('client'), rebroadcastBooking);

/**
 * @swagger
 * /api/bookings/{id}/reassignment-history:
 *   get:
 *     tags: [Bookings]
 *     summary: Driver reassignment history for a booking (who, when, why)
 *     description: Every time a broker has swapped this booking's driver mid-trip (see POST /api/jobs/{id}/assign-driver's reassignment branch). Same view-access rule as GET /api/bookings/{id}/track — client/broker/driver/admin who can already view this booking.
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string, format: uuid }
 *     responses:
 *       200:
 *         description: Reassignment history fetched
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/SuccessResponse' }
 *       403:
 *         description: You do not have access to this booking
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       404:
 *         description: Booking not found
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 */
router.get('/bookings/:id/reassignment-history', authenticate, getReassignmentHistory);

/**
 * @swagger
 * /api/bookings/{id}/request-truck:
 *   post:
 *     tags: [Bookings]
 *     summary: Request a specific truck's driver directly (client)
 *     description: |
 *       Direct-negotiation entry point — parallel to the broker-broadcast flow (POST /api/bookings already does that broadcast automatically), not a replacement. Pick a truck_id from GET /api/vehicles/trucks/nearby and this sends that truck's driver a request at the booking's current amount.
 *
 *       What happens next: the driver can accept/decline/counter via PATCH /api/driver-requests/{id}/accept|decline|counter. If the driver doesn't respond within a few minutes, their broker is notified and can respond in their place (driver locked out from then on). Once someone accepts or counters, the client responds via PATCH /api/driver-requests/{id}/client-accept|client-reject|client-counter — client-accept is the final confirmation: it assigns the driver+truck to the booking and creates the trip immediately (no separate assign-driver step needed, since the truck was already picked).
 *
 *       If the client rejects, the booking stays 'pending' — pick a different truck and call this again.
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
 *             required: [truck_id]
 *             properties:
 *               truck_id: { type: string, format: uuid }
 *     responses:
 *       201:
 *         description: Request sent to driver
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/SuccessResponse' }
 *       403:
 *         description: Not your booking
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       404:
 *         description: Booking or truck not found
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       409:
 *         description: Booking is no longer pending, or truck is not available / has no driver
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 */
router.post('/bookings/:id/request-truck', authenticate, authorize('client'), requestTruckValidation, validate, requestTruckForBooking);

/**
 * @swagger
 * /api/admin/bookings/{id}/assign-driver:
 *   post:
 *     tags: [Bookings]
 *     summary: Assign any driver in the system to a booking (admin)
 *     description: |
 *       Admin's own driver-assignment path — unlike the broker's (POST /api/jobs/{id}/assign-driver, scoped to that broker's own fleet) and the client's (POST /api/bookings/{id}/request-truck, scoped to one specific truck the client picked from a nearby-only list), admin can pick ANY driver anywhere in the system — no fleet-ownership check, no distance restriction. Resolves that driver's current truck automatically (driver_profiles.truck_id); the driver must already have one assigned and it must be available.
 *
 *       No negotiation — same as the broker-assign origin, the price is fixed at the booking's current amount. The driver can only accept (PATCH /api/driver-requests/{id}/accept, finalizes the trip immediately) or decline (PATCH /api/driver-requests/{id}/decline) — no counter-offers.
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
 *             required: [driver_id]
 *             properties:
 *               driver_id: { type: string, format: uuid }
 *     responses:
 *       201:
 *         description: Request sent to driver
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/SuccessResponse' }
 *       404:
 *         description: Booking or driver not found
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       409:
 *         description: Booking is no longer pending, driver has no truck assigned, or truck is not available
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 */
router.post('/admin/bookings/:id/assign-driver', authenticate, authorize('admin', 'staff'), requireAdminPage('bookings'), adminAssignDriverValidation, validate, adminAssignDriver);

/**
 * @swagger
 * /api/bookings/{id}/cancel:
 *   patch:
 *     tags: [Bookings]
 *     summary: Cancel a booking (client, with a required reason)
 *     description: |
 *       Allowed any time before cargo is picked up — status pending, confirmed, assigned, or
 *       en_route_pickup. Once picked_up or later, use the dispute flow instead (report-a-problem).
 *
 *       On success: booking -> cancelled (payment_status -> refunded if it was paid), every
 *       still-open job_requests/driver_requests offer for it is declined, and if a driver/truck
 *       was already assigned they're freed back to available and the linked trip (if any) is
 *       cancelled too. The driver and broker (whoever is assigned at the time) are notified,
 *       including the reason.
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
 *               reason: { type: string, description: "Why the client is cancelling — shown to the driver/broker in their notification" }
 *     responses:
 *       200:
 *         description: Booking cancelled
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/SuccessResponse' }
 *       403:
 *         description: Not your booking
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       404:
 *         description: Booking not found
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       409:
 *         description: Booking can no longer be cancelled (already picked up, delivered, completed, or already cancelled)
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       422:
 *         description: A cancellation reason is required
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 */
router.patch('/bookings/:id/cancel', authenticate, authorize('client'), cancelBooking);

/**
 * @swagger
 * /api/bookings/{id}/pay:
 *   patch:
 *     tags: [Bookings]
 *     summary: Mark a booking as paid (client)
 *     description: |
 *       No real payment gateway is wired up yet — the client app's PaymentSheet is a simulated
 *       checkout. This just records that payment completed and how, once a driver/broker has
 *       confirmed the booking (or any time after, as a standalone "Pay Now" fallback).
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               payment_mode: { type: string, description: "How the client paid — upi/cards/netbanking/wallet, matches the PaymentSheet tab used" }
 *     responses:
 *       200:
 *         description: Payment recorded
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/SuccessResponse' }
 *       403:
 *         description: Not your booking
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       404:
 *         description: Booking not found
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       409:
 *         description: Already paid, or booking is cancelled
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 */
router.patch('/bookings/:id/pay', authenticate, authorize('client'), payBooking);

/**
 * @swagger
 * /api/bookings/{id}/pay/wallet:
 *   post:
 *     tags: [Bookings]
 *     summary: Pay a booking from the client's wallet balance (client only)
 *     description: Internal debit, no gateway round-trip — same eligibility rule as PATCH .../pay.
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               pay_type: { type: string, enum: [full, advance], default: full }
 *     responses:
 *       200:
 *         description: Paid from wallet
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/SuccessResponse' }
 *       402:
 *         description: Insufficient wallet balance
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       409:
 *         description: Already paid, or booking is cancelled
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 */
router.post('/bookings/:id/pay/wallet', authenticate, authorize('client'), payFromWallet);

/**
 * @swagger
 * /api/bookings/{id}/payment/order:
 *   post:
 *     tags: [Bookings]
 *     summary: Create a gateway payment order (client) — the real-money counterpart to PATCH .../pay
 *     description: |
 *       Opens an order with the active PaymentProvider (a real Razorpay order when
 *       PAYMENT_PROVIDER=razorpay, a mock one in fake/demo mode) for the client's checkout
 *       widget to run against. Doesn't touch payment_status — only .../payment/verify does that,
 *       after the signature checks out.
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               pay_type: { type: string, enum: [full, advance], default: full }
 *     responses:
 *       200:
 *         description: Order created
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/SuccessResponse' }
 *       403:
 *         description: Not your booking
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       404:
 *         description: Booking not found
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       409:
 *         description: Already paid, or booking is cancelled
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 */
router.post('/bookings/:id/payment/order', authenticate, authorize('client'), createPaymentOrder);

/**
 * @swagger
 * /api/bookings/{id}/payment/verify:
 *   post:
 *     tags: [Bookings]
 *     summary: Verify a completed gateway payment and record it (client)
 *     description: |
 *       Called once the checkout widget (e.g. Razorpay Checkout) reports success — verifies the
 *       gateway's signature server-side before recording anything as paid, then behaves exactly
 *       like PATCH .../pay from that point on (notifies driver/broker, logs the audit event).
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [order_id]
 *             properties:
 *               order_id: { type: string, description: "The orderId returned by .../payment/order" }
 *               pay_type: { type: string, enum: [full, advance], default: full }
 *               payment_mode: { type: string, default: razorpay }
 *               razorpay_payment_id: { type: string }
 *               razorpay_signature: { type: string }
 *     responses:
 *       200:
 *         description: Payment verified and recorded
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/SuccessResponse' }
 *       402:
 *         description: Signature verification failed
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       409:
 *         description: Already paid, or booking is cancelled
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 */
router.post('/bookings/:id/payment/verify', authenticate, authorize('client'), verifyBookingPayment);

/**
 * @swagger
 * /api/bookings/{id}/advance-amount:
 *   get:
 *     tags: [Bookings]
 *     summary: Preview the "Advance" stage's amount before opening a real payment order (client)
 *     description: The advance-payment tiers are admin-configurable (pricing_config.advanceRule) — this lets the client see the number before committing to it.
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Advance amount calculated
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/SuccessResponse' }
 *       403:
 *         description: Not your booking
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       404:
 *         description: Booking not found
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 */
router.get('/bookings/:id/advance-amount', authenticate, authorize('client'), getAdvanceAmount);

/**
 * @swagger
 * /api/bookings/{id}/mark-to-be-billed:
 *   patch:
 *     tags: [Bookings]
 *     summary: Choose the "To Be Billed" payment stage (client) — nothing collected now or on delivery
 *     description: |
 *       The third freight payment stage, alongside "Advance" and "To Pay" (the existing Pay
 *       Later/COD path). No gateway involved — this only records the client's choice; the
 *       booking is settled out of band later. Once set, the driver's delivery-completion
 *       Payments step won't ask for any collection on this booking.
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Booking marked to be billed
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/SuccessResponse' }
 *       403:
 *         description: Not your booking
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       404:
 *         description: Booking not found
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       409:
 *         description: A payment choice was already recorded, or the booking is cancelled
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 */
router.patch('/bookings/:id/mark-to-be-billed', authenticate, authorize('client'), markToBeBilled);

/**
 * @swagger
 * /api/bookings/{id}/rate:
 *   post:
 *     tags: [Bookings]
 *     summary: Rate a delivered booking (client)
 *     description: Only once, and only once the booking is Delivered/Completed — mirrors the client app's own isRatable gate, enforced here too.
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [stars]
 *             properties:
 *               stars: { type: integer, minimum: 1, maximum: 5 }
 *               review: { type: string }
 *     responses:
 *       200:
 *         description: Rating submitted
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/SuccessResponse' }
 *       403:
 *         description: Not your booking
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       409:
 *         description: Not yet delivered, or already rated
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       422:
 *         description: Invalid stars value
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 */
router.post('/bookings/:id/rate', authenticate, authorize('client'), rateBooking);

/**
 * @swagger
 * /api/bookings/{id}:
 *   delete:
 *     tags: [Bookings]
 *     summary: Delete a booking (admin — permanent; broker, or a broker-less driver — hides it from their own list only)
 *     description: |
 *       Two different operations behind one endpoint, split by role:
 *       - **admin**: a real, irreversible delete. Cascades to booking_timeline, job_requests, driver_requests, trips, chat threads, and payment/dispute/settlement rows referencing this booking. No status restriction.
 *       - **broker** (or a **self-registered driver**, who is their own broker_id — a regular driver working under a real broker never matches and gets 403): a soft hide only — the row is untouched, just marked deleted_at, and stays fully visible to admin the whole time. Only allowed while status is `pending`, `cancelled`, or `completed` — an active or just-finished-but-unsettled shipment can't be hidden this way.
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string, format: uuid }
 *     responses:
 *       200:
 *         description: Deleted (permanently for admin, hidden-from-own-list for broker/driver)
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/SuccessResponse' }
 *       403:
 *         description: Not your booking
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       404:
 *         description: Booking not found
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       409:
 *         description: Already deleted, or status doesn't allow deletion (broker/driver only)
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 */
router.delete('/bookings/:id', authenticate, authorize('admin', 'broker', 'driver', 'staff'), requireAdminPage('bookings'), deleteBooking);

/**
 * @swagger
 * /api/analytics/client:
 *   get:
 *     tags: [Bookings]
 *     summary: Client dashboard analytics (own bookings only)
 *     description: Client-scoped mirror of GET /api/analytics/admin — activeBookings, delayedBookings, paidInvoices, newBookingsLast7Days, plus a 14-day spendSparkline and a 7-day weeklyBookings series, all filtered to the caller's own bookings.
 *     security:
 *       - BearerAuth: []
 *     responses:
 *       200:
 *         description: Client analytics fetched
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/SuccessResponse' }
 */
router.get('/analytics/client', authenticate, authorize('client'), getClientAnalytics);

/**
 * @swagger
 * /api/track/{token}:
 *   get:
 *     tags: [Bookings]
 *     summary: Public, unauthenticated tracking view (no login required)
 *     description: |
 *       The public counterpart to GET /api/bookings/{id}/track — reachable via a share link
 *       generated by POST /api/bookings/{id}/track/share-link. No login, no ownership check;
 *       anyone holding the link can view it, same as a delivery-tracking SMS link. A narrower
 *       payload than the authenticated version — no contact info, no pickup OTP, no incident
 *       free-text notes.
 *     parameters:
 *       - in: path
 *         name: token
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Booking location fetched
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/SuccessResponse' }
 *       404:
 *         description: Tracking link not found or expired
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 */
router.get('/track/:token', getPublicTracking);

module.exports = router;
