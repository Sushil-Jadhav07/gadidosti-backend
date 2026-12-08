const BookingModel = require('../models/booking.model');
const GeofenceModel = require('../models/geofence.model');
const ClientBillingPartyModel = require('../models/clientBillingParty.model');
const PostpaidBillModel = require('../models/postpaidBill.model');
const WalletModel = require('../models/wallet.model');
const AnalyticsModel = require('../models/analytics.model');
const PricingModel = require('../models/pricing.model');
const JobRequestModel = require('../models/jobRequest.model');
const DriverRequestModel = require('../models/driverRequest.model');
const DriverReassignmentModel = require('../models/driverReassignment.model');
const TruckModel = require('../models/truck.model');
const TripModel = require('../models/trip.model');
const DriverProfileModel = require('../models/driverProfile.model');
const TripIncidentModel = require('../models/tripIncident.model');
const BrokerProfileModel = require('../models/brokerProfile.model');
const UserModel = require('../models/user.model');
const AuditLogModel = require('../models/auditLog.model');
const NotificationModel = require('../models/notification.model');
const { successResponse, errorResponse } = require('../utils/response');
const logger = require('../utils/logger');
const { haversineKm, AVERAGE_SPEED_KMPH, NEARBY_DRIVER_RADIUS_KM } = require('../utils/geo');
const { projectDriverRequest, emitDriverRequestUpdate, emitDriverRequestCreated } = require('./driverRequest.controller');
const { emitJobRequestUpdate, emitJobRequestCreated } = require('./job.controller');
const { getIO } = require('../realtime/socket');
const { getPaymentProvider } = require('../providers/payment');

// Freight-industry payment stages, alongside "Pay Now" (full, immediate, unchanged):
//   'full'          — Pay Now, full amount, immediately (existing, unchanged mechanism).
//   'advance'       — pay a partial amount now (tiered by booking amount — see
//                     PricingModel.computeAdvanceAmount/DEFAULT_ADVANCE_TIERS, admin-configurable
//                     via pricing_config.advanceRule), rest collected on delivery. Every tier
//                     now defines *some* advance value, so this is always offered — there is no
//                     amount below which it's unavailable (unlike the old flat 20%-above-₹5000
//                     rule this replaces).
//   'to_pay'        — nothing now, full amount collected on delivery. Same mechanism the old
//                     "Pay Later" already used (payment_status stays 'pending' until the
//                     driver's COD collection) — this is a rename for the new terminology, not a
//                     new code path. See markToBeBilled below for the payment_status this maps
//                     to (still just 'pending', unchanged).
//   'to_be_billed'  — nothing now, nothing collected on delivery either. Booking is
//                     billed/settled out of band later — see markToBeBilled.

// "Find Truck" mode default radius when the client doesn't send search_radius_km — same shared
// constant job.controller.js's assignDriver restricts broker driver-picks to (utils/geo.js's
// NEARBY_DRIVER_RADIUS_KM), so both stay in sync if this ever changes again.
const DEFAULT_BROADCAST_RADIUS_KM = NEARBY_DRIVER_RADIUS_KM;

// Book Later: how far ahead of the client's requested scheduled_date the deferred broadcast
// actually fires (see scheduledBookingBroadcastSweep.js). Not specified by the feature request —
// a judgment call to give drivers/brokers a reasonable window to respond before the requested
// time arrives, flagged here rather than silently assumed.
const SCHEDULED_BROADCAST_LEAD_HOURS = 2;

const projectBooking = (row, timeline, role) => {
  const base = {
    id: row.id,
    bookingNumber: row.booking_number,
    clientId: row.client_id,
    brokerId: row.broker_id,
    driverId: row.driver_id,
    truckId: row.truck_id,
    status: row.status,
    pickup: row.pickup_location,
    pickupLat: row.pickup_lat,
    pickupLng: row.pickup_lng,
    drop: row.drop_location,
    dropLat: row.drop_lat,
    dropLng: row.drop_lng,
    city: row.city,
    loadingLocations: row.loading_locations || [],
    unloadingLocations: row.unloading_locations || [],
    truckType: row.truck_type,
    truckCategory: row.truck_category,
    truckBodyType: row.truck_body_type,
    weight: row.weight,
    weightUnit: row.weight_unit,
    quantity: row.quantity,
    material: row.material,
    notes: row.notes || null,
    transportType: row.transport_type,
    date: row.scheduled_date,
    amount: row.amount,
    paymentStatus: row.payment_status,
    paymentMode: row.payment_mode || null,
    amountPaid: row.amount_paid != null ? Number(row.amount_paid) : 0,
    paidAt: row.paid_at || null,
    driver: { name: row.driver_name || null, phone: row.driver_phone || null },
    truckReg: row.truck_reg || null,
    broker: row.broker_name || null,
    timeline: timeline.map((t) => t.step),
    currentStep: row.current_step,
    pricing: row.pricing_breakdown,
    distance: row.distance,
    platformFee: row.platform_fee,
    podUrl: row.pod_url || null,
    podMedia: row.pod_media || [],
    tripId: row.trip_id || null,
    podStatus: row.trip_pod_status || 'not_submitted',
    podRejectionReason: row.trip_pod_rejection_reason || null,
    rating: row.rating || null,
    // Live truck position + the full pickup/loading/unloading/drop sequence, sourced from the
    // linked trip — lets the broker's Job Detail map show the truck moving during the trip and
    // the complete stop checklist (with done/pending status) once it's over. Null/empty until
    // a trip actually exists for this booking.
    currentLat: row.trip_current_lat != null ? Number(row.trip_current_lat) : null,
    currentLng: row.trip_current_lng != null ? Number(row.trip_current_lng) : null,
    stops: row.trip_stops || [],
    // Total delivery duration, same computation as trip.controller.js's projectTrip — null
    // until the linked trip has both a started_at and a delivered_at.
    timeTakenMinutes: row.trip_started_at && row.trip_delivered_at
      ? Math.round((new Date(row.trip_delivered_at) - new Date(row.trip_started_at)) / 60000)
      : null,
    // Wasn't exposed on its own before — only ever used internally for timeTakenMinutes above,
    // which stays null until delivery. A live halting/SLA timer needs the raw start time itself
    // (to count up/down from) well before delivery, not just the eventual duration.
    tripStartedAt: row.trip_started_at || null,
    haltingHours: row.trip_halting_hours != null ? Number(row.trip_halting_hours) : 0,
    haltingCharge: row.trip_halting_charge != null ? Number(row.trip_halting_charge) : 0,
    // The free-halting-window a live timer needs, BEFORE delivery (pair with
    // trip_started_at/timeTakenMinutes above: deadline = trip_started_at + haltingGraceHours) —
    // null when this booking was never halting-eligible (intra-city, or inter-city at/under the
    // 200km base threshold). Sync/cheap (pure function of distance) unlike trip.controller.js's
    // own haltingRatePerHour, which needs an async pricing_config read this function can't do
    // (projectBooking is deliberately synchronous) — the live ₹/hr rate is only available via
    // the trip endpoint, which only broker/driver/admin can call directly.
    haltingGraceHours: row.transport_type === 'inter' ? PricingModel.getHaltingTier(row.distance)?.graceHours ?? null : null,
    // Distinct from halting above — this is the whole door-to-door SLA (see
    // PricingModel.getExpectedDeliveryHours), not time spent stopped mid-trip.
    expectedDeliveryHours: row.trip_expected_delivery_hours != null ? Number(row.trip_expected_delivery_hours) : null,
    slaOverageHours: row.trip_sla_overage_hours != null ? Number(row.trip_sla_overage_hours) : 0,
    slaOverageCharge: row.trip_sla_overage_charge != null ? Number(row.trip_sla_overage_charge) : 0,
    isExpress: row.is_express || false,
    // Driver-toggled overlay, independent of `status` above — see trip.controller.js's
    // toggleMaintenance. Shown as an additional banner/badge, never in place of the real status.
    underMaintenance: row.trip_under_maintenance || false,
    maintenanceSince: row.trip_maintenance_since || null,
    // 'app' (every normal booking) or 'whatsapp' (the geofence-unserviceable fallback bot) — lets
    // admin UI flag that this one skipped KYC/auto-matching on purpose and needs a phone call.
    source: row.source || 'app',
    // Estimated delivery DATE — purely informational, distinct from expectedDeliveryHours/
    // slaOverage* above (the hour-precision SLA used for delay-charge billing). Sourced from
    // the pricing_breakdown JSONB snapshot taken at booking creation (see createBooking), so it
    // stays fixed even if the admin later retunes the tiers — same reasoning as
    // expectedDeliveryHours being frozen on the trip row, just without needing a dedicated
    // column here since the breakdown snapshot already exists. Counted from the scheduled
    // pickup date for a Book Later booking, otherwise from whenever it was created.
    estimatedDeliveryDays: row.pricing_breakdown?.estimatedDeliveryDays ?? null,
    estimatedDeliveryDate: row.pricing_breakdown?.estimatedDeliveryDays != null
      ? new Date(
          new Date(row.is_scheduled && row.scheduled_date ? row.scheduled_date : row.created_at).getTime()
          + row.pricing_breakdown.estimatedDeliveryDays * 24 * 3600 * 1000
        ).toISOString()
      : null,
    isScheduled: row.is_scheduled || false,
    broadcastAt: row.broadcast_at || null,
    broadcastTriggeredAt: row.broadcast_triggered_at || null,
    searchMode: row.search_mode || null,
    searchRadiusKm: row.search_radius_km != null ? Number(row.search_radius_km) : null,
    selectedBrokerId: row.selected_broker_id || null,
    // Part Truck only — the optional "only match this size" filter (TruckModel.
    // findPartTruckCandidates' category param), independent of truck_category which stays
    // 'part' regardless. Null means "any size".
    partTruckSizeCategory: row.part_truck_size_category || null,
    // Who's liable for the freight's RCM GST, and the mandatory E-Way Bill number — see
    // createBooking's billed_to/eway_bill_number handling and invoicePdf.js, which uses
    // billingPartyName/billingPartyGstin on the invoice instead of the client's own when
    // billedTo is 'receiver'.
    billedTo: row.billed_to || 'self',
    billingPartyName: row.billing_party_name || null,
    billingPartyGstin: row.billing_party_gstin || null,
    ewayBillNumber: row.eway_bill_number || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };

  // A broker already has a legitimate relationship with the client on their own booking (they
  // can already see the client's phone elsewhere, e.g. job_requests/driver_requests
  // projections) — client contact fields here are needed so the broker's invoice-email UI can
  // pre-fill a recipient, not just for admin.
  if (role === 'admin' || role === 'staff' || role === 'broker') {
    base.client = row.client_name;
    base.clientPhone = row.client_phone;
    base.clientEmail = row.client_email;
  }

  if (role === 'admin' || role === 'staff') {
    base.driverPhone = row.driver_phone;
    base.brokerPhone = row.broker_phone;
    // Only admin ever needs to know a booking was soft-deleted by its broker/driver — that's
    // exactly the "still visible to admin" case this field exists for.
    base.deletedAt = row.deleted_at || null;
    base.deletedBy = row.deleted_by || null;
  }

  // The pickup verification code — client-only, deliberately never sent to driver/broker/admin
  // projections. The whole point is that the driver has to ask the client for it out loud, not
  // read it off their own screen; it never expires on its own, only once pickup_otp_verified_at
  // is set (see trip.controller.js's updateTripStatus, which is what actually checks it against
  // what the driver types in).
  if (role === 'client') {
    base.pickupOtp = row.trip_pickup_otp_code || null;
    base.pickupOtpVerified = !!row.trip_pickup_otp_verified_at;
  }

  return base;
};

const assertCanView = (booking, user) => {
  // 'staff' only ever reaches here at all once requireAdminPage has confirmed they were granted
  // the bookings/invoices page — same full-visibility treatment as admin at that point.
  if (user.role === 'admin' || user.role === 'staff') return true;
  if (user.role === 'client') return booking.client_id === user.id;
  if (user.role === 'broker') return booking.broker_id === user.id;
  if (user.role === 'driver') return booking.driver_id === user.id;
  return false;
};

// ─── GET /api/bookings ────────────────────────────────────────────────────────
// One role-aware endpoint instead of separate ones per role — BookingModel.findAll already
// branches internally on req.user.role: client -> own bookings, broker -> assigned to them,
// driver -> assigned to them, admin -> everything. Same for GET /api/bookings/:id below.
const listBookings = async (req, res, next) => {
  try {
    const { status, sort = 'desc', page = 1, limit = 10 } = req.query;

    const result = await BookingModel.findAll({
      role: req.user.role,
      userId: req.user.id,
      status,
      sort,
      page: parseInt(page),
      limit: Math.min(parseInt(limit), 100),
    });

    const bookings = await Promise.all(
      result.bookings.map(async (row) => {
        const timeline = await BookingModel.getTimeline(row.id);
        return projectBooking(row, timeline, req.user.role);
      })
    );

    return successResponse(res, 200, 'Bookings fetched', { ...result, bookings });
  } catch (err) {
    next(err);
  }
};

// ─── GET /api/bookings/:id ────────────────────────────────────────────────────
const getBooking = async (req, res, next) => {
  try {
    const booking = await BookingModel.findById(req.params.id);
    if (!booking) return errorResponse(res, 404, 'Booking not found');
    if (!assertCanView(booking, req.user)) return errorResponse(res, 403, 'You do not have access to this booking');
    // A broker/driver-soft-deleted booking is invisible to that same broker/driver (but the
    // row still fully exists — assertCanView already let admin through unconditionally above).
    if (booking.deleted_at && ['broker', 'driver'].includes(req.user.role)) {
      return errorResponse(res, 404, 'Booking not found');
    }

    const timeline = await BookingModel.getTimeline(booking.id);
    return successResponse(res, 200, 'Booking fetched', { booking: projectBooking(booking, timeline, req.user.role) });
  } catch (err) {
    next(err);
  }
};

// ─── GET /api/bookings/:id/track ─────────────────────────────────────────────
// Polled by the frontend every 5-10s — plain lat/lng snapshot, no WebSocket infra.
// Shared by the authenticated trackBooking below and the public, token-based
// getPublicTracking (a client-generated share link — see createTrackingShareLink) — same
// live-location computation either way, just with the client-only pickupOtp field and the
// incident's free-text notes stripped out for a public/anonymous viewer (includePrivate=false).
const buildTrackingPayload = async (booking, { includePrivate }) => {
    // Surfaced so the client's tracking screen can show an incident banner without a
    // separate call to GET /api/trips/:id/incidents. Fetched first (not just for the
    // incident) since a delivered/completed booking needs it for the frozen-location branch
    // below too.
    const trip = await TripModel.findByBookingId(booking.id);
    const incident = trip ? await TripIncidentModel.findLatestUnresolvedByTrip(trip.id) : null;

    // Once a trip is delivered/completed, the driver's location keeps moving (their next
    // trip, heading home, etc.) — driver_profiles.current_lat/lng is the driver's live
    // position, not this trip's. Showing it here would silently drift the map away from
    // where this shipment actually ended up. trips.current_lat/lng, by contrast, stops
    // updating the moment this trip leaves the driver's "active trip" (GET /api/trips/active
    // excludes delivered/completed/cancelled — see useDriverLocationTracking.js), so it's
    // frozen at (or very near) the real delivery point — exactly what a finished shipment's
    // tracking screen should show.
    const isTerminal = ['delivered', 'completed'].includes(booking.status);
    const location = isTerminal
      ? (trip && trip.current_lat != null && trip.current_lng != null ? { current_lat: trip.current_lat, current_lng: trip.current_lng, last_location_at: trip.delivered_at } : null)
      : (booking.driver_id ? await DriverProfileModel.findLocation(booking.driver_id) : null);
    const hasLocation = !!(location && location.current_lat != null && location.current_lng != null);

    let distanceRemainingKm = null;
    let etaMinutes = null;
    if (!isTerminal && hasLocation && booking.drop_lat != null && booking.drop_lng != null) {
      distanceRemainingKm = haversineKm(
        Number(location.current_lat), Number(location.current_lng),
        Number(booking.drop_lat), Number(booking.drop_lng)
      );
      etaMinutes = Math.round((distanceRemainingKm / AVERAGE_SPEED_KMPH) * 60);
    }

    // Only sourced from driver_profiles.current_heading — trips has no heading column, so the
    // terminal (frozen-location) branch above never has one to show; direction of travel isn't
    // meaningful for an already-delivered shipment anyway.
    const hasHeading = !isTerminal && hasLocation && location.current_heading != null;

    return {
      // Enough for a public viewer to orient themselves without exposing anything sensitive —
      // bookingNumber/pickup/drop text only make sense once includePrivate is false, since a
      // public link recipient never authenticated as this booking's client.
      bookingNumber: booking.booking_number,
      pickup: booking.pickup_location,
      drop: booking.drop_location,
      status: booking.status,
      driverName: includePrivate ? undefined : (booking.driver_name || null),
      truckReg: includePrivate ? undefined : (booking.truck_reg || null),
      driverLat: hasLocation ? Number(location.current_lat) : null,
      driverLng: hasLocation ? Number(location.current_lng) : null,
      driverHeading: hasHeading ? Number(location.current_heading) : null,
      lastLocationAt: location ? location.last_location_at : null,
      isTerminal,
      deliveredAt: trip?.delivered_at || null,
      // Driver-toggled overlay, independent of `status` above — see trip.controller.js's
      // toggleMaintenance. Shown as an additional banner, never in place of the real status.
      underMaintenance: trip?.under_maintenance || false,
      maintenanceSince: trip?.maintenance_since || null,
      distanceRemainingKm: distanceRemainingKm != null ? Math.round(distanceRemainingKm * 100) / 100 : null,
      etaMinutes,
      // Client-only — never sent to driver/broker/admin (same gating as projectBooking's
      // pickupOtp), and never to a public link recipient either. The driver has to ask the
      // client for this out loud, not read it from their own screen. See trip.controller.js's
      // updateTripStatus for where it's actually checked.
      ...(includePrivate ? {
        pickupOtp: trip?.pickup_otp_code || null,
        pickupOtpVerified: !!trip?.pickup_otp_verified_at,
      } : {}),
      incident: incident ? {
        reason: incident.reason,
        // Free-text notes are the reporter's own words about what went wrong — not something
        // to hand to an anonymous link recipient.
        notes: includePrivate ? incident.notes : undefined,
        status: incident.status,
        reportedAt: incident.reported_at,
        // Only set for reason='breakdown' — lets the client see "mechanic on the way" instead
        // of just a generic "we're on it" message.
        mechanicStatus: incident.mechanic_status || null,
      } : null,
    };
};

const trackBooking = async (req, res, next) => {
  try {
    const booking = await BookingModel.findById(req.params.id);
    if (!booking) return errorResponse(res, 404, 'Booking not found');
    if (!assertCanView(booking, req.user)) return errorResponse(res, 403, 'You do not have access to this booking');

    const payload = await buildTrackingPayload(booking, { includePrivate: req.user.role === 'client' });
    return successResponse(res, 200, 'Booking location fetched', payload);
  } catch (err) {
    next(err);
  }
};

// ─── POST /api/bookings/:id/track/share-link ──────────────────────────────────
// Generates (once — idempotent, reuses the existing token if already created) an opaque,
// unguessable share link for GET /api/track/:token below. Anyone able to already view this
// booking can create/re-fetch its link, not just the client — a broker/driver forwarding the
// link to the client's own recipient is a reasonable thing to want to do too.
const createTrackingShareLink = async (req, res, next) => {
  try {
    const booking = await BookingModel.findById(req.params.id);
    if (!booking) return errorResponse(res, 404, 'Booking not found');
    if (!assertCanView(booking, req.user)) return errorResponse(res, 403, 'You do not have access to this booking');

    const token = await BookingModel.getOrCreateTrackingShareToken(booking.id);
    const baseUrl = (process.env.CLIENT_WEB_BASE_URL || 'https://gadidostclient.asynk.in').replace(/\/+$/, '');
    return successResponse(res, 200, 'Tracking link created', { token, shareUrl: `${baseUrl}/t/${token}` });
  } catch (err) {
    next(err);
  }
};

// ─── GET /api/track/:token ─────────────────────────────────────────────────────
// The public, unauthenticated landing endpoint the share link above actually points at (via
// gadidosti-client's own /t/:token page, which calls this) — no login, no ownership check,
// since the whole point is "anyone holding the link can see it," like a delivery-tracking SMS
// link. Deliberately a narrower payload than trackBooking's (see buildTrackingPayload) — no
// contact info, no pickup OTP, no incident notes.
const getPublicTracking = async (req, res, next) => {
  try {
    const booking = await BookingModel.findByTrackingShareToken(req.params.token);
    if (!booking) return errorResponse(res, 404, 'Tracking link not found or expired');

    const payload = await buildTrackingPayload(booking, { includePrivate: false });
    return successResponse(res, 200, 'Booking location fetched', payload);
  } catch (err) {
    next(err);
  }
};

// A booking may be cancelled by the client any time before cargo is actually picked up —
// once picked_up/in_transit/delivered/completed, the goods are already in the truck, so a
// straight cancel is no longer appropriate (report-a-problem/dispute is the right path then).
const CANCELLABLE_STATUSES = ['pending', 'confirmed', 'assigned', 'en_route_pickup'];

// ─── PATCH /api/bookings/:id/cancel ───────────────────────────────────────────
// Client-initiated cancellation, with a required reason. Covers every stage from a still-open
// request (no broker/driver yet) through an already-assigned, en-route driver — previously
// only cancellable while still 'pending', which meant a client couldn't back out at all once
// a driver had taken the job.
const cancelBooking = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { reason } = req.body;
    if (!reason || !reason.trim()) return errorResponse(res, 422, 'A cancellation reason is required');

    const booking = await BookingModel.findById(id);
    if (!booking) return errorResponse(res, 404, 'Booking not found');
    if (booking.client_id !== req.user.id) return errorResponse(res, 403, 'Not your booking');
    if (!CANCELLABLE_STATUSES.includes(booking.status)) {
      return errorResponse(res, 409, `This booking can no longer be cancelled (status: ${booking.status})`);
    }

    const wasPaid = booking.payment_status === 'paid';
    await BookingModel.update(id, {
      status: 'cancelled',
      payment_status: wasPaid ? 'refunded' : booking.payment_status,
    });
    await BookingModel.addTimelineStep(id, { step: 'cancelled', position: 99 });
    // See createBooking's matching emit — a pending booking that just got cancelled should
    // disappear from the admin dashboard's Assign Bookings list without a manual refresh.
    getIO()?.to('admins').emit('admin-bookings-changed', { bookingId: id, status: 'cancelled' });

    // Clear out any still-open negotiation offers so nobody can accept a booking that's just
    // been cancelled out from under them — and notify each one, since a silent bulk-decline
    // with no push/notification would otherwise leave that driver/broker's card sitting stale
    // (still 'pending'/'countered') until they happen to reload the page.
    const declinedJobRequests = await JobRequestModel.declineAllForBooking(id);
    await Promise.all(declinedJobRequests.map(async (row) => {
      if (row.broker_id) {
        await NotificationModel.create({
          userId: row.broker_id,
          title: 'Booking Cancelled',
          message: `The client cancelled booking ${booking.booking_number} before it was confirmed.`,
          type: 'booking',
          meta: { booking_id: id, job_request_id: row.id },
        });
      }
      const fresh = await JobRequestModel.findById(row.id);
      emitJobRequestUpdate(row.broker_id, fresh);
    }));

    const declinedDriverRequests = await DriverRequestModel.declineAllForBooking(id);
    await Promise.all(declinedDriverRequests.map(async (row) => {
      const notifyUserId = row.driver_timeout_at ? row.broker_id : row.driver_id;
      if (notifyUserId) {
        await NotificationModel.create({
          userId: notifyUserId,
          title: 'Booking Cancelled',
          message: `The client cancelled booking ${booking.booking_number} before it was confirmed.`,
          type: 'booking',
          meta: { booking_id: id, driver_request_id: row.id },
        });
      }
      const fresh = await DriverRequestModel.findById(row.id);
      emitDriverRequestUpdate(notifyUserId, fresh);
    }));

    // A driver/truck may already be assigned (confirmed/assigned/en_route_pickup) — free them
    // up and cancel the linked trip too, same release-on-cancel logic trip.controller.js's
    // updateTripStatus already uses for a driver-initiated cancellation.
    const trip = await TripModel.findByBookingId(id);
    if (trip) {
      await TripModel.updateStatus(trip.id, 'cancelled');
      await TripModel.addTimelineStep(trip.id, { step: 'cancelled', position: 99 });
      // Not if the driver has another trip still active (part-load) — see the same guard in
      // trip.controller.js's updateTripStatus.
      const driverStillBusy = trip.driver_id && await TripModel.hasOtherActiveTrips(trip.driver_id, trip.id);
      if (trip.driver_id && !driverStillBusy) await DriverProfileModel.update(trip.driver_id, { status: 'available' });
      if (trip.truck_id && !driverStillBusy) await TruckModel.update(trip.truck_id, { status: 'available' });
      // The notification below lands in the driver's/broker's notification list, but their
      // currently-open trip screen (MyTrip.jsx / JobDetail.jsx) has no reason to know anything
      // changed until they navigate away and back — this is what PATCH /api/trips/:id/status
      // already does via emitTripStatusUpdate for every OTHER status change, but this path
      // updates the trip directly rather than through that controller, so it never fired here.
      // Both listeners just treat this as "something changed, refetch" (MyTrip.jsx matches on
      // `id`, JobDetail.jsx on `bookingId`) rather than reading fields off the payload, so a
      // minimal shape is enough — no need to fully re-project the (now cancelled) trip.
      const io = getIO();
      if (io) {
        for (const userId of [trip.driver_id, trip.broker_id]) {
          if (userId) io.to(`user:${userId}`).emit('trip-status-updated', { id: trip.id, bookingId: id, status: 'cancelled' });
        }
      }
    } else if (booking.driver_id || booking.truck_id) {
      // No trip row exists for THIS booking yet, but the driver/truck could still have a
      // DIFFERENT active trip (part-load) — same guard as above, just with no trip.id to exclude.
      const driverStillBusy = booking.driver_id && await TripModel.hasOtherActiveTrips(booking.driver_id, null);
      if (booking.driver_id && !driverStillBusy) await DriverProfileModel.update(booking.driver_id, { status: 'available' });
      if (booking.truck_id && !driverStillBusy) await TruckModel.update(booking.truck_id, { status: 'available' });
    }

    const driverId = trip?.driver_id || booking.driver_id;
    if (driverId) {
      await NotificationModel.create({
        userId: driverId,
        title: 'Booking Cancelled',
        message: `The client cancelled booking ${booking.booking_number}. Reason: ${reason.trim()}`,
        type: 'booking',
        meta: { booking_id: id, reason: reason.trim() },
      });
    }
    const brokerId = trip?.broker_id || booking.broker_id;
    if (brokerId) {
      await NotificationModel.create({
        userId: brokerId,
        title: 'Booking Cancelled',
        message: `The client cancelled booking ${booking.booking_number}. Reason: ${reason.trim()}`,
        type: 'booking',
        meta: { booking_id: id, reason: reason.trim() },
      });
    }

    await AuditLogModel.log({
      userId: req.user.id,
      action: 'BOOKING_CANCELLED_BY_CLIENT',
      entity: 'bookings',
      entityId: id,
      meta: { reason: reason.trim(), previous_status: booking.status },
      ipAddress: req.ip,
    });

    logger.info(`Booking ${id} cancelled by client ${req.user.id}: ${reason.trim()}`);
    const full = await BookingModel.findById(id);
    const timeline = await BookingModel.getTimeline(id);
    return successResponse(res, 200, 'Booking cancelled', { booking: projectBooking(full, timeline, req.user.role) });
  } catch (err) {
    next(err);
  }
};

// Shared geofence check — both ends must fall inside the admin's pincode whitelist, once one is
// configured (an empty/all-inactive whitelist means "not configured yet", fail-open, so a fresh
// deploy doesn't instantly block every booking before an admin populates it). Used by both
// validateLocation (Step 1's "Next Step", so the client finds out immediately instead of at
// final Confirm) and createBooking (the real lock — validateLocation is just earlier UX, not a
// substitute for it, since nothing stops a client calling POST /bookings directly).
const checkGeofence = async (pickupPincode, dropPincode) => {
  if (!(await GeofenceModel.isAnyConfigured())) return null;
  if (!pickupPincode || !dropPincode) {
    return { status: 422, code: 'PINCODE_REQUIRED', message: 'A precise pickup and drop location (with a resolvable pincode) is required.' };
  }
  const [pickupAllowed, dropAllowed] = await Promise.all([
    GeofenceModel.isAllowed(pickupPincode),
    GeofenceModel.isAllowed(dropPincode),
  ]);
  if (pickupAllowed && dropAllowed) return null;
  const message = !pickupAllowed && !dropAllowed
    ? 'We do not currently service either the pickup or drop pincode.'
    : !pickupAllowed ? 'We do not currently service the pickup pincode.' : 'We do not currently service the drop pincode.';
  return { status: 422, code: 'PINCODE_NOT_SERVICEABLE', message };
};

// Shared eligibility check for anything that's about to take the client's money — the direct
// /pay endpoint (fake/manual mode), and both ends of the real-gateway flow below (order
// creation AND verification both re-check this, since time passes between the two and another
// payment could've landed, or the booking could've been cancelled, in between).
const checkPayable = (booking, userId, pay_type) => {
  if (!booking) return { status: 404, message: 'Booking not found' };
  if (booking.client_id !== userId) return { status: 403, message: 'Not your booking' };
  if (['paid', 'partial'].includes(booking.payment_status)) {
    return { status: 409, message: 'A payment has already been recorded for this booking' };
  }
  if (booking.status === 'cancelled') return { status: 409, message: 'This booking is cancelled' };
  // No amount-based gate on 'advance' anymore — every tier of the new configurable advance
  // rule defines *some* advance value (see PricingModel.computeAdvanceAmount), so it's always a
  // valid choice now, unlike the old flat 20%-above-₹5000 rule this replaced.
  return null;
};

// Async now (reads the admin-configurable advance-rule tiers from pricing_config) — every
// caller already awaits this or runs inside an async function, see the call sites below.
const computeAmountPaid = async (booking, pay_type) => {
  if (pay_type !== 'advance') return Number(booking.amount);
  const configRow = await PricingModel.getConfig();
  return PricingModel.computeAdvanceAmount(booking.amount, configRow?.config?.advanceRule);
};

// Actually records a completed payment — DB update, driver/broker notification + live push,
// audit log, and the re-projected booking to hand back. Used by both the direct /pay endpoint
// (fake/manual "mark paid") and /payment/verify (real gateway, only reached after the
// signature checks out) so the two can never diverge in what "paid" actually does.
const finalizePayment = async ({ id, booking, pay_type, payment_mode, user }) => {
  const amountPaid = await computeAmountPaid(booking, pay_type);
  const paymentStatus = pay_type === 'advance' ? 'partial' : 'paid';

  await BookingModel.update(id, {
    payment_status: paymentStatus,
    payment_mode: payment_mode || null,
    amount_paid: amountPaid,
    paid_at: new Date(),
  });

  // Whoever's assigned to this booking (driver/broker) should see "paid" without having to
  // reach the delivery-completion screen first — a trip may already exist by this point
  // (booking status 'assigned' or later), so prefer its driver_id/broker_id, falling back to
  // the booking row's own for the rare case a trip hasn't been created yet.
  const trip = await TripModel.findByBookingId(id);
  const driverId = trip?.driver_id || booking.driver_id;
  const brokerId = trip?.broker_id || booking.broker_id;
  const modeLabel = payment_mode ? payment_mode.toUpperCase() : 'the app';
  const remaining = Math.round((Number(booking.amount) - amountPaid) * 100) / 100;
  const notificationMessage = pay_type === 'advance'
    ? `The client paid an advance (₹${amountPaid}) for booking ${booking.booking_number} via ${modeLabel} — ₹${remaining} remains to collect on delivery.`
    : `The client paid for booking ${booking.booking_number} via ${modeLabel} — no COD collection needed.`;
  for (const [userId, title] of [[driverId, 'Payment Received'], [brokerId, 'Payment Received']]) {
    if (!userId) continue;
    await NotificationModel.create({
      userId,
      title,
      message: notificationMessage,
      type: 'payment',
      meta: { booking_id: id, payment_mode: payment_mode || null, pay_type, amount_paid: amountPaid },
    });
    getIO()?.to(`user:${userId}`).emit('booking-payment-updated', {
      bookingId: id,
      bookingNumber: booking.booking_number,
      paymentStatus,
      paymentMode: payment_mode || null,
      amountPaid,
    });
  }

  await AuditLogModel.log({
    userId: user.id,
    action: 'BOOKING_PAID_BY_CLIENT',
    entity: 'bookings',
    entityId: id,
    meta: { payment_mode: payment_mode || null, pay_type, amount_paid: amountPaid },
    ipAddress: user.ip,
  });

  logger.info(`Booking ${id} marked ${paymentStatus} by client ${user.id} (mode: ${payment_mode || 'unspecified'}, pay_type: ${pay_type})`);
  const full = await BookingModel.findById(id);
  const timeline = await BookingModel.getTimeline(id);
  return { booking: projectBooking(full, timeline, user.role) };
};

// ─── PATCH /api/bookings/:id/pay ──────────────────────────────────────────────
// Client marks a booking as paid directly — no gateway round-trip. Used only by
// PAYMENT_PROVIDER=fake's simulated checkout in the past; nothing in gadidosti-client calls
// this anymore (it now goes through createPaymentOrder/verifyBookingPayment below, for both the
// fake and real-gateway cases). Once PAYMENT_PROVIDER=razorpay is active, this endpoint is
// blocked outright — without that block, it's a free "mark myself as paid" bypass the moment
// real money is on the line, since nothing here ever asks a gateway whether a payment actually
// happened. That was harmless while every "payment" was simulated; it stops being harmless the
// instant a real gateway goes live. (Driver/broker in-person COD collection is a separate
// endpoint, trip.controller.js's collectPayment, and unaffected by this.)
const payBooking = async (req, res, next) => {
  try {
    if (process.env.PAYMENT_PROVIDER === 'razorpay') {
      return errorResponse(res, 409, 'Online payments must go through the payment gateway — use /payment/order and /payment/verify instead.');
    }

    const { id } = req.params;
    const { payment_mode, pay_type = 'full' } = req.body;
    if (!['full', 'advance'].includes(pay_type)) {
      return errorResponse(res, 422, "pay_type must be 'full' or 'advance'");
    }

    const booking = await BookingModel.findById(id);
    const ineligible = checkPayable(booking, req.user.id, pay_type);
    if (ineligible) return errorResponse(res, ineligible.status, ineligible.message);

    const result = await finalizePayment({ id, booking, pay_type, payment_mode, user: { ...req.user, ip: req.ip } });
    return successResponse(res, 200, 'Payment recorded', result);
  } catch (err) {
    next(err);
  }
};

// ─── POST /api/bookings/:id/pay/wallet ─────────────────────────────────────────
// Pays from the client's wallet balance — an internal debit, no gateway round-trip needed since
// the money already sits in their account. Same eligibility rule as payBooking/createPaymentOrder
// (checkPayable), same finalizePayment effect once the debit succeeds.
const payFromWallet = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { pay_type = 'full' } = req.body;
    if (!['full', 'advance'].includes(pay_type)) {
      return errorResponse(res, 422, "pay_type must be 'full' or 'advance'");
    }

    const booking = await BookingModel.findById(id);
    const ineligible = checkPayable(booking, req.user.id, pay_type);
    if (ineligible) return errorResponse(res, ineligible.status, ineligible.message);

    const amount = await computeAmountPaid(booking, pay_type);
    const debit = await WalletModel.debit(req.user.id, amount, { type: 'booking_payment', referenceBookingId: id });
    if (debit.insufficientFunds) {
      return errorResponse(res, 402, 'Insufficient wallet balance');
    }

    const result = await finalizePayment({ id, booking, pay_type, payment_mode: 'wallet', user: { ...req.user, ip: req.ip } });
    return successResponse(res, 200, 'Paid from wallet', { ...result, wallet_balance: Number(debit.wallet.balance) });
  } catch (err) {
    next(err);
  }
};

// ─── POST /api/bookings/:id/payment/order ──────────────────────────────────────
// Client wants to pay online — opens a gateway order (a real Razorpay order when
// PAYMENT_PROVIDER=razorpay, a mock one in fake/demo mode) for the client's checkout widget to
// run against. Doesn't touch payment_status at all yet — only verifyBookingPayment does that,
// once the signature actually checks out.
const createPaymentOrder = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { pay_type = 'full' } = req.body;
    if (!['full', 'advance'].includes(pay_type)) {
      return errorResponse(res, 422, "pay_type must be 'full' or 'advance'");
    }

    const booking = await BookingModel.findById(id);
    const ineligible = checkPayable(booking, req.user.id, pay_type);
    if (ineligible) return errorResponse(res, ineligible.status, ineligible.message);

    const amount = await computeAmountPaid(booking, pay_type);
    const order = await getPaymentProvider().createOrder({ bookingId: id, amount });
    return successResponse(res, 200, 'Order created', { order, pay_type });
  } catch (err) {
    next(err);
  }
};

// ─── POST /api/bookings/:id/payment/verify ─────────────────────────────────────
// Client's checkout widget completed — verify the gateway's signature server-side (never trust
// a bare "it succeeded" from the frontend) before recording anything as paid.
const verifyBookingPayment = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { order_id, pay_type = 'full', payment_mode = 'razorpay', ...payload } = req.body;
    if (!order_id) return errorResponse(res, 422, 'order_id is required');
    if (!['full', 'advance'].includes(pay_type)) {
      return errorResponse(res, 422, "pay_type must be 'full' or 'advance'");
    }

    const booking = await BookingModel.findById(id);
    const ineligible = checkPayable(booking, req.user.id, pay_type);
    if (ineligible) return errorResponse(res, ineligible.status, ineligible.message);

    const verification = await getPaymentProvider().verifyPayment({ orderId: order_id, payload });
    if (!verification.success) return errorResponse(res, 402, 'Payment verification failed');

    const result = await finalizePayment({ id, booking, pay_type, payment_mode, user: { ...req.user, ip: req.ip } });
    return successResponse(res, 200, 'Payment verified', result);
  } catch (err) {
    next(err);
  }
};

// ─── GET /api/bookings/:id/advance-amount ──────────────────────────────────────
// Lets the client see what the "Advance" stage would actually charge before opening a real
// payment order for it — the tiers are admin-configurable, so the frontend can't just compute
// this itself (see PricingModel.computeAdvanceAmount).
const getAdvanceAmount = async (req, res, next) => {
  try {
    const { id } = req.params;
    const booking = await BookingModel.findById(id);
    if (!booking) return errorResponse(res, 404, 'Booking not found');
    if (booking.client_id !== req.user.id) return errorResponse(res, 403, 'Not your booking');

    const configRow = await PricingModel.getConfig();
    const advanceAmount = PricingModel.computeAdvanceAmount(booking.amount, configRow?.config?.advanceRule);
    return successResponse(res, 200, 'Advance amount calculated', { advanceAmount });
  } catch (err) {
    next(err);
  }
};

// ─── PATCH /api/bookings/:id/mark-to-be-billed ─────────────────────────────────
// The third payment stage — nothing collected now, and nothing collected at delivery either
// (unlike 'to_pay', the existing "Pay Later"/COD path, unchanged and still just payment_status
// 'pending'). The booking is settled out of band later; this only records the client's choice.
// No gateway involved — there's no payment happening here to verify.
const markToBeBilled = async (req, res, next) => {
  try {
    const { id } = req.params;
    const booking = await BookingModel.findById(id);
    if (!booking) return errorResponse(res, 404, 'Booking not found');
    if (booking.client_id !== req.user.id) return errorResponse(res, 403, 'Not your booking');
    if (['paid', 'partial', 'to_be_billed'].includes(booking.payment_status)) {
      return errorResponse(res, 409, 'A payment choice has already been recorded for this booking');
    }
    if (booking.status === 'cancelled') return errorResponse(res, 409, 'This booking is cancelled');

    await BookingModel.update(id, { payment_status: 'to_be_billed' });

    const trip = await TripModel.findByBookingId(id);
    const driverId = trip?.driver_id || booking.driver_id;
    const brokerId = trip?.broker_id || booking.broker_id;
    for (const userId of [driverId, brokerId]) {
      if (!userId) continue;
      await NotificationModel.create({
        userId,
        title: 'Booking To Be Billed',
        message: `Booking ${booking.booking_number} will be billed later — no payment needs to be collected on delivery.`,
        type: 'payment',
        meta: { booking_id: id },
      });
      getIO()?.to(`user:${userId}`).emit('booking-payment-updated', {
        bookingId: id,
        bookingNumber: booking.booking_number,
        paymentStatus: 'to_be_billed',
      });
    }

    await AuditLogModel.log({
      userId: req.user.id,
      action: 'BOOKING_MARKED_TO_BE_BILLED',
      entity: 'bookings',
      entityId: id,
      meta: {},
      ipAddress: req.ip,
    });

    const full = await BookingModel.findById(id);
    const timeline = await BookingModel.getTimeline(id);
    return successResponse(res, 200, 'Booking marked to be billed', { booking: projectBooking(full, timeline, req.user.role) });
  } catch (err) {
    next(err);
  }
};

// Only after actual delivery, and only once — mirrors gadidosti-client's own
// isRatable = ["Delivered", "Completed"].includes(booking.status) && !booking.rating gate
// (BookingDetail.jsx), enforced here too since the client-side check alone can't be trusted.
const RATABLE_STATUSES = ['delivered', 'completed'];

// ─── POST /api/bookings/:id/rate ────────────────────────────────────────────────
const rateBooking = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { stars, review } = req.body;
    const numericStars = Number(stars);
    if (!Number.isInteger(numericStars) || numericStars < 1 || numericStars > 5) {
      return errorResponse(res, 422, 'stars must be an integer from 1 to 5');
    }

    const booking = await BookingModel.findById(id);
    if (!booking) return errorResponse(res, 404, 'Booking not found');
    if (booking.client_id !== req.user.id) return errorResponse(res, 403, 'Not your booking');
    if (!RATABLE_STATUSES.includes(booking.status)) {
      return errorResponse(res, 409, 'This booking can only be rated once it has been delivered');
    }
    if (booking.rating) return errorResponse(res, 409, 'This booking has already been rated');

    const rating = { stars: numericStars, review: review?.trim() || null, ratedAt: new Date().toISOString() };
    await BookingModel.update(id, { rating: JSON.stringify(rating) });

    // Let whoever delivered it know how they did.
    const trip = await TripModel.findByBookingId(id);
    const driverId = trip?.driver_id || booking.driver_id;
    const brokerId = trip?.broker_id || booking.broker_id;
    for (const userId of [driverId, brokerId]) {
      if (!userId) continue;
      await NotificationModel.create({
        userId,
        title: 'New Rating',
        message: `The client rated booking ${booking.booking_number || id} ${numericStars} star${numericStars === 1 ? '' : 's'}${rating.review ? `: "${rating.review}"` : '.'}`,
        type: 'general',
        meta: { booking_id: id, stars: numericStars },
      });
    }

    await AuditLogModel.log({
      userId: req.user.id, action: 'BOOKING_RATED', entity: 'bookings', entityId: id,
      meta: { stars: numericStars }, ipAddress: req.ip,
    });

    logger.info(`Booking ${id} rated ${numericStars} stars by client ${req.user.id}`);
    return successResponse(res, 200, 'Rating submitted', { rating });
  } catch (err) {
    next(err);
  }
};

// Only these statuses may be removed from a broker/driver's own list — an in-progress
// shipment (confirmed/assigned/en_route_pickup/picked_up/in_transit/delivered) can't be
// hidden this way, so an active or just-finished-but-unsettled trip is never accidentally
// lost from view.
const DELETABLE_STATUSES = ['pending', 'cancelled', 'completed'];

// ─── DELETE /api/bookings/:id ──────────────────────────────────────────────────
// Two different operations behind one endpoint, split entirely by role:
//   - admin: a real, irreversible DELETE FROM (BookingModel.hardDelete) — no status
//     restriction, admin has the final say.
//   - broker (or a self-registered driver, who is their own broker_id — the same
//     booking.broker_id match covers both without checking req.user.role at all) — a soft
//     hide (deleted_at set), only allowed while status is pending/cancelled/completed, and
//     the row stays fully visible to admin the whole time.
// A regular driver working under a real broker never matches booking.broker_id, so they're
// turned away with 403 regardless of status — matches "only admin and broker (or a
// broker-less driver) can delete."
const deleteBooking = async (req, res, next) => {
  try {
    const booking = await BookingModel.findById(req.params.id);
    if (!booking) return errorResponse(res, 404, 'Booking not found');

    if (req.user.role === 'admin') {
      await BookingModel.hardDelete(booking.id);
      await AuditLogModel.log({
        userId: req.user.id,
        action: 'BOOKING_HARD_DELETED',
        entity: 'bookings',
        entityId: booking.id,
        meta: { booking_number: booking.booking_number, status: booking.status },
        ipAddress: req.ip,
      });
      logger.info(`Booking ${booking.id} permanently deleted by admin ${req.user.id}`);
      return successResponse(res, 200, 'Booking permanently deleted');
    }

    if (booking.broker_id !== req.user.id) return errorResponse(res, 403, 'Not your booking');
    if (booking.deleted_at) return errorResponse(res, 409, 'Booking already deleted');
    if (!DELETABLE_STATUSES.includes(booking.status)) {
      return errorResponse(res, 409, `Cannot delete a booking with status "${booking.status}" — only pending, cancelled, or completed bookings can be removed from your list`);
    }

    await BookingModel.softDelete(booking.id, req.user.id);
    await AuditLogModel.log({
      userId: req.user.id,
      action: 'BOOKING_SOFT_DELETED',
      entity: 'bookings',
      entityId: booking.id,
      meta: { booking_number: booking.booking_number, status: booking.status },
      ipAddress: req.ip,
    });
    logger.info(`Booking ${booking.id} soft-deleted by ${req.user.role} ${req.user.id}`);
    return successResponse(res, 200, 'Booking removed from your list — still visible to admin');
  } catch (err) {
    next(err);
  }
};

// ─── POST /api/bookings/validate-location ────────────────────────────────────
// Lets the frontend gate progress past the Locations step before the user fills in Load
// Info / Truck / Review — runs the exact same pickup/drop/city rule as POST /api/bookings
// (createBookingValidation, shared verbatim) but writes nothing. If this 200s, the same
// payload's location fields are guaranteed to pass validation on the real POST /api/bookings
// call later, since both routes run the identical validation chain.
// ─── POST /api/bookings/validate-location ────────────────────────────────────
// Step 1's "Next Step" button — lets a client find out their pickup/drop isn't serviceable
// immediately, rather than filling out the whole wizard and only hitting the geofence block at
// final Confirm (createBooking re-checks the same thing — this is earlier UX, not a substitute).
const validateLocation = async (req, res) => {
  const { pickup_pincode, drop_pincode } = req.body;
  const geofenceError = await checkGeofence(pickup_pincode, drop_pincode);
  if (geofenceError) return errorResponse(res, geofenceError.status, geofenceError.message, { code: geofenceError.code });
  return successResponse(res, 200, 'Location is valid', { valid: true });
};

// ─── POST /api/bookings/quote ─────────────────────────────────────────────────
// Preview a price before creating a booking — the same PricingModel.estimate() call
// createBooking makes internally when distance is given, exposed standalone so the frontend
// can show a live price on the Truck-selection step without actually creating anything.
const quoteBooking = async (req, res, next) => {
  try {
    const {
      truck_category, transport_type = 'intra', distance,
      capacity_used_pct, duration_min, duration_in_traffic_min,
      pickup_lat, pickup_lng, is_express, drop_state,
      pickup_location, drop_location,
    } = req.body;

    if (is_express && transport_type !== 'intra') {
      return errorResponse(res, 422, 'Express Delivery is only available for intra-city bookings');
    }

    const breakdown = await PricingModel.estimate({
      truckCategory: truck_category,
      transportType: transport_type,
      distance,
      capacityUsedPct: capacity_used_pct,
      durationMin: duration_min,
      durationInTrafficMin: duration_in_traffic_min,
      pickupLat: pickup_lat,
      pickupLng: pickup_lng,
      isExpress: is_express,
      dropState: drop_state,
      // Optional — lets a local-market rate card (e.g. Sampla/Rohtak/Jhajjar) match here too,
      // not just at actual booking creation. No scheduled-date context exists at quote time, so
      // pickupTime is omitted (PricingModel.estimate defaults it to "now" for the night-charge
      // check) — a Book Later quote previewed in daylight just won't show the night charge yet,
      // which is already true of every other live-clock-dependent figure this estimate returns.
      pickupLocation: pickup_location,
      dropLocation: drop_location,
    });
    // Estimated delivery DATE (not just days-from-now) — computed here since quoteBooking has
    // no scheduled_date/is_scheduled context of its own; always relative to "now", since a
    // Book Later booking's actual pickup date isn't known yet at plain quote time.
    breakdown.estimatedDeliveryDate = new Date(Date.now() + breakdown.estimatedDeliveryDays * 24 * 3600 * 1000).toISOString();

    return successResponse(res, 200, 'Pricing estimate calculated', breakdown);
  } catch (err) {
    if (err.message === 'Pricing configuration not found') return errorResponse(res, 404, err.message);
    next(err);
  }
};

// Shared by both "Find Truck" and "Part Truck" below — each already queried its own candidate
// pool (TruckModel.findNearbyForBroadcast vs findPartTruckCandidates), this just creates one
// driver_requests row + notification + socket push per candidate, first to respond wins either
// way. allSettled, not all — one candidate's row/notification failing (a bad broker_id FK, a
// transient DB blip) used to reject the whole Promise.all, which would throw all the way up
// through createBooking and fail the ENTIRE booking-creation request for the client even though
// the booking row itself already existed — and worse, any candidate before the failing one in
// iteration order could still have silently succeeded with no log of it. Each candidate is now
// fully independent and its own failure (if any) is explicit below.
const fanOutToDrivers = async (booking, candidates, radiusKm, pickupText, dropText) => {
  const results = await Promise.allSettled(candidates.map(async (c) => {
    const driverRequest = await DriverRequestModel.create({
      bookingId: booking.id,
      truckId: c.truck_id,
      driverId: c.driver_id,
      brokerId: c.broker_id,
      amount: booking.amount,
    });
    await NotificationModel.create({
      userId: c.driver_id,
      title: booking.search_mode === 'part_load' ? 'New Part Truck Request' : 'New Booking Request',
      message: `A client wants a truck for ${pickupText} -> ${dropText} at ₹${booking.amount ?? 'TBD'}. First to accept gets the job.`,
      type: 'booking',
      meta: { booking_id: booking.id, driver_request_id: driverRequest.id },
    });
    // Socket push (not just the push-notification above, which depends on the driver having
    // granted notification permission) — see FcmBridge.jsx's popup, which listens for this
    // exact event instead of relying solely on a foreground push.
    const fresh = await DriverRequestModel.findById(driverRequest.id);
    emitDriverRequestCreated(c.driver_id, fresh);
  }));
  results.forEach((r, i) => {
    if (r.status === 'rejected') {
      logger.error(`Booking ${booking.id}: failed to notify driver ${candidates[i].driver_id} — ${r.reason?.message || r.reason}`);
    }
  });
  logger.info(`Booking ${booking.id} broadcast to ${results.filter((r) => r.status === 'fulfilled').length}/${candidates.length} nearby drivers (radius ${radiusKm}km)`);
};

// Fans out a just-created (or just-due, for a scheduled booking) booking to the right
// audience, branching on its search_mode — called once, either synchronously from createBooking
// (immediate bookings) or from scheduledBookingBroadcastSweep.js (Book Later, once broadcast_at
// arrives). Takes the full booking row (as returned by BookingModel.create/findById), not the
// raw request body, so it works identically from either caller.
const broadcastBooking = async (booking) => {
  const pickupText = booking.pickup_location || 'an unspecified pickup point';
  const dropText = booking.drop_location || 'an unspecified drop point';

  // "Find Truck": broadcast the offered amount to every available driver within radius —
  // first to accept wins. Reuses driver_requests' existing sibling-decline machinery
  // (DriverRequestModel.declineOthersForBooking is already N-way generic) with zero changes;
  // only the fan-out at creation time is new.
  if (booking.search_mode === 'truck') {
    const radiusKm = booking.search_radius_km || DEFAULT_BROADCAST_RADIUS_KM;
    const candidates = await TruckModel.findNearbyForBroadcast({
      lat: booking.pickup_lat,
      lng: booking.pickup_lng,
      radiusKm,
      category: booking.truck_category,
      bodyType: booking.truck_body_type,
    });
    // Logs exactly who the query found at this exact moment (name + driver id + distance) —
    // a driver's eligibility (KYC, online status, live location freshness) can genuinely change
    // second to second, so a pgAdmin check run even a minute later can legitimately show
    // different results than what the broadcast itself saw. This is the only way to know what
    // it actually saw, not what it looked like shortly before or after.
    logger.info(`Booking ${booking.id} (${booking.booking_number}) broadcasting: found ${candidates.length} candidate(s) within ${radiusKm}km of [${booking.pickup_lat}, ${booking.pickup_lng}]${booking.truck_category ? ` for category '${booking.truck_category}'` : ''} — ${candidates.map((c) => `driver=${c.driver_id} truck=${c.truck_id} dist=${Number(c.distance_km).toFixed(2)}km`).join('; ') || 'none'}`);
    await fanOutToDrivers(booking, candidates, radiusKm, pickupText, dropText);
    return;
  }

  // "Part Truck": same broadcast-and-negotiate mechanism as "Find Truck" above (driver_requests,
  // first to respond wins, full counter-offer negotiation) — just matched against a different,
  // narrower candidate pool: drivers who've explicitly toggled their own truck into Part Truck
  // mode (TruckModel.findPartTruckCandidates), whether idle or already on_trip with real spare
  // capacity for this booking's weight. Replaces the old design where the client searched for
  // and targeted one specific on-trip truck directly (trip_join_requests) — that put all the
  // matching decision on the client; this puts the willingness decision on the driver instead,
  // and the actual match/accept on the exact same negotiation flow every other booking uses.
  if (booking.search_mode === 'part_load') {
    const radiusKm = booking.search_radius_km || DEFAULT_BROADCAST_RADIUS_KM;
    const weightTons = TruckModel.normalizeWeightToTons(booking.weight, booking.weight_unit);
    const candidates = await TruckModel.findPartTruckCandidates({
      lat: booking.pickup_lat,
      lng: booking.pickup_lng,
      radiusKm,
      weightTons,
      category: booking.part_truck_size_category,
    });
    logger.info(`Booking ${booking.id} (${booking.booking_number}) part-truck broadcasting: found ${candidates.length} candidate(s) within ${radiusKm}km of [${booking.pickup_lat}, ${booking.pickup_lng}] for ${weightTons}t${booking.part_truck_size_category ? ` (size filter: ${booking.part_truck_size_category})` : ''} — ${candidates.map((c) => `driver=${c.driver_id} truck=${c.truck_id} dist=${Number(c.distance_km).toFixed(2)}km`).join('; ') || 'none'}`);
    await fanOutToDrivers(booking, candidates, radiusKm, pickupText, dropText);
    return;
  }

  // "Search for Broker": the client already picked exactly one broker (see
  // GET /api/bookings/eligible-brokers) — send the request to them alone, not every eligible
  // broker.
  if (booking.search_mode === 'broker') {
    if (!booking.selected_broker_id) {
      logger.warn(`Booking ${booking.id} has search_mode='broker' but no selected_broker_id — nothing to broadcast`);
      return;
    }
    const jobRequest = await JobRequestModel.create({
      bookingId: booking.id,
      brokerId: booking.selected_broker_id,
      distance: booking.distance,
      amount: booking.amount,
    });
    await NotificationModel.create({
      userId: booking.selected_broker_id,
      title: 'New Job Request',
      message: `A new booking (${pickupText} to ${dropText}) is awaiting your response.`,
      type: 'booking',
      meta: { booking_id: booking.id, job_request_id: jobRequest.id },
    });
    emitJobRequestCreated(booking.selected_broker_id, await JobRequestModel.findById(jobRequest.id));
    return;
  }

  // Legacy fallback — no search_mode sent (pre-existing clients, e.g. the Flutter app until it
  // adopts this feature): unchanged behavior, broadcast to every eligible broker. Falls back to
  // every active broker if zero brokers are zoned for this city, so a booking never silently
  // gets zero offers just because no broker has set up a matching service_city yet.
  let brokerIds = await BrokerProfileModel.findEligibleBrokers({ city: booking.city || pickupText });
  if (!brokerIds.length) {
    brokerIds = await UserModel.findActiveBrokers();
    logger.warn(`No brokers zoned for pickup city "${booking.city || pickupText}" — falling back to broadcasting to all ${brokerIds.length} active brokers`);
  }
  await Promise.all(brokerIds.map(async (brokerId) => {
    const jobRequest = await JobRequestModel.create({
      bookingId: booking.id,
      brokerId,
      distance: booking.distance,
      amount: booking.amount,
    });
    await NotificationModel.create({
      userId: brokerId,
      title: 'New Job Request',
      message: `A new booking (${pickupText} to ${dropText}) is awaiting your response.`,
      type: 'booking',
      meta: { booking_id: booking.id, job_request_id: jobRequest.id },
    });
    emitJobRequestCreated(brokerId, await JobRequestModel.findById(jobRequest.id));
  }));
};

// Re-runs the "Find Truck"/"Part Truck" fan-out for a booking that's already been broadcast
// once — the client's "Search Again" action (PATCH /api/bookings/:id/rebroadcast below). A
// driver who declined the first round is a completely legitimate candidate again here:
// eligibility is based on their CURRENT truck/driver state (available or on-trip-with-capacity,
// in range, toggled the right way), not on driver_requests history, and nothing else ever gives
// a declined driver another chance at this booking — this is deliberately how they get one.
// Only excludes drivers who already have a still-live (non-declined) row, so someone
// mid-negotiation on the first round doesn't get a second, redundant one racing it.
const rebroadcastDriverFanOut = async (booking) => {
  const pickupText = booking.pickup_location || 'an unspecified pickup point';
  const dropText = booking.drop_location || 'an unspecified drop point';
  const radiusKm = booking.search_radius_km || DEFAULT_BROADCAST_RADIUS_KM;

  const liveDriverIds = new Set(await DriverRequestModel.findLiveDriverIdsForBooking(booking.id));
  const allNearby = booking.search_mode === 'part_load'
    ? await TruckModel.findPartTruckCandidates({
        lat: booking.pickup_lat,
        lng: booking.pickup_lng,
        radiusKm,
        weightTons: TruckModel.normalizeWeightToTons(booking.weight, booking.weight_unit),
        category: booking.part_truck_size_category,
      })
    : await TruckModel.findNearbyForBroadcast({
        lat: booking.pickup_lat,
        lng: booking.pickup_lng,
        radiusKm,
        category: booking.truck_category,
        bodyType: booking.truck_body_type,
      });
  const candidates = allNearby.filter((c) => !liveDriverIds.has(c.driver_id));
  // See the matching log in broadcastBooking above for why this is logged at the moment of the
  // query rather than reconstructed later — also notes which nearby drivers were skipped for
  // already having a live request (not excluded by eligibility, just not re-notified).
  logger.info(`Booking ${booking.id} (${booking.booking_number}) re-broadcasting: ${allNearby.length} nearby, ${liveDriverIds.size} already live (skipped), ${candidates.length} to notify — ${candidates.map((c) => `driver=${c.driver_id} truck=${c.truck_id} dist=${Number(c.distance_km).toFixed(2)}km`).join('; ') || 'none'}`);

  const results = await Promise.allSettled(candidates.map(async (c) => {
    const driverRequest = await DriverRequestModel.create({
      bookingId: booking.id,
      truckId: c.truck_id,
      driverId: c.driver_id,
      brokerId: c.broker_id,
      amount: booking.amount,
    });
    await NotificationModel.create({
      userId: c.driver_id,
      title: booking.search_mode === 'part_load' ? 'New Part Truck Request' : 'New Booking Request',
      message: `A client wants a truck for ${pickupText} -> ${dropText} at ₹${booking.amount ?? 'TBD'}. First to accept gets the job.`,
      type: 'booking',
      meta: { booking_id: booking.id, driver_request_id: driverRequest.id },
    });
    const fresh = await DriverRequestModel.findById(driverRequest.id);
    emitDriverRequestCreated(c.driver_id, fresh);
  }));
  results.forEach((r, i) => {
    if (r.status === 'rejected') {
      logger.error(`Booking ${booking.id}: failed to re-notify driver ${candidates[i].driver_id} — ${r.reason?.message || r.reason}`);
    }
  });

  const notifiedCount = results.filter((r) => r.status === 'fulfilled').length;
  logger.info(`Booking ${booking.id} re-broadcast to ${notifiedCount}/${candidates.length} nearby drivers (search again)`);
  return notifiedCount;
};

// ─── PATCH /api/bookings/{id}/rebroadcast ──────────────────────────────────────
// Client's "Search Again" action on the Find Truck / Part Truck waiting screen — only valid
// while the booking is still broadcasting ('truck' or 'part_load' search_mode) and still
// 'pending' (no driver has accepted yet; once one has, the booking moves on and there's nothing
// left to search for).
const rebroadcastBooking = async (req, res, next) => {
  try {
    const { id } = req.params;
    const booking = await BookingModel.findById(id);
    if (!booking) return errorResponse(res, 404, 'Booking not found');
    if (booking.client_id !== req.user.id) return errorResponse(res, 403, 'Not your booking');
    if (!['truck', 'part_load'].includes(booking.search_mode)) {
      return errorResponse(res, 409, 'This booking was not searching for a truck');
    }
    if (booking.status !== 'pending') {
      return errorResponse(res, 409, `This booking can no longer search for a truck (status: ${booking.status})`);
    }

    const notifiedCount = await rebroadcastDriverFanOut(booking);
    return successResponse(res, 200, 'Nearby drivers notified again', { notifiedCount });
  } catch (err) {
    next(err);
  }
};

// ─── GET /api/bookings/{id}/driver-requests ────────────────────────────────────
// The client's view of every driver_requests sibling for one of their own bookings — needed
// once "Find Truck" mode can fan a single booking out to many drivers at once (one row per
// driver within radius). GET /api/driver-requests/booking/:bookingId (getDriverRequestForBooking
// in driverRequest.controller.js) predates this fan-out and only ever returns requests[0] — the
// most recently created row, not necessarily the one that ends up accepted — so it can't be used
// to watch a multi-driver broadcast; this is the list counterpart, mirroring job.controller.js's
// getBookingOffers for job_requests.
const listBookingDriverRequests = async (req, res, next) => {
  try {
    const { id } = req.params;

    const booking = await BookingModel.findById(id);
    if (!booking) return errorResponse(res, 404, 'Booking not found');
    if (booking.client_id !== req.user.id) return errorResponse(res, 403, 'Not your booking');

    const rows = await DriverRequestModel.findByBookingId(id);
    return successResponse(res, 200, 'Driver requests fetched', {
      requests: rows.map(projectDriverRequest),
      bookingStatus: booking.status,
      // true once bookingSearchStuckSweep.js has escalated this booking (30+ min with nobody
      // responding) — lets the client's waiting screen show a real, server-confirmed "we've
      // widened the search and notified our team" message instead of only its own client-side
      // elapsed-time guess.
      searchDelayed: !!booking.search_timeout_notified_at,
    });
  } catch (err) {
    next(err);
  }
};

// ─── GET /api/bookings/:id/reassignment-history ────────────────────────────────
// The "who/when/why" audit trail for every time a broker has swapped this booking's driver
// mid-trip (see job.controller.js's assignDriver, reassignment branch) — same view-access rule
// as trackBooking (client/broker/driver/admin who can already see this booking at all), since a
// client reasonably wants to know their shipment changed hands, not just the broker.
const getReassignmentHistory = async (req, res, next) => {
  try {
    const booking = await BookingModel.findById(req.params.id);
    if (!booking) return errorResponse(res, 404, 'Booking not found');
    if (!assertCanView(booking, req.user)) return errorResponse(res, 403, 'You do not have access to this booking');

    const rows = await DriverReassignmentModel.findByBooking(booking.id);
    return successResponse(res, 200, 'Reassignment history fetched', {
      history: rows.map((row) => ({
        id: row.id,
        tripId: row.trip_id,
        fromDriverId: row.from_driver_id,
        fromDriverName: row.from_driver_name || null,
        toDriverId: row.to_driver_id,
        toDriverName: row.to_driver_name,
        reason: row.reason || null,
        reassignedByName: row.reassigned_by_name,
        createdAt: row.created_at,
      })),
    });
  } catch (err) {
    next(err);
  }
};

// ─── GET /api/bookings/eligible-brokers ───────────────────────────────────────
// Not booking-scoped — called before a booking exists, so the client can browse brokers and
// pick exactly one for search_mode='broker' before/while submitting POST /api/bookings.
const listEligibleBrokers = async (req, res, next) => {
  try {
    const { city } = req.query;
    const brokers = await BrokerProfileModel.listEligibleForClient({ city: city || undefined });
    return successResponse(res, 200, 'Eligible brokers fetched', {
      brokers: brokers.map((b) => ({
        id: b.id,
        name: b.name,
        phone: b.phone,
        serviceCity: b.service_city,
        isOnline: b.is_online,
        truckCount: parseInt(b.truck_count, 10) || 0,
      })),
    });
  } catch (err) {
    next(err);
  }
};

// ─── POST /api/bookings ──────────────────────────────────────────────────────
const createBooking = async (req, res, next) => {
  try {
    const {
      pickup_location, pickup_lat, pickup_lng, pickup_pincode, drop_location, drop_lat, drop_lng, drop_pincode, drop_state,
      truck_type, truck_category, truck_body_type, weight, weight_unit, quantity, material,
      transport_type = 'intra', city, scheduled_date, distance, duration_min, duration_in_traffic_min,
      amount: providedAmount, payment_status, notes,
      add_loading_location, add_unloading_location,
      search_mode, search_radius_km, broker_id, is_scheduled, is_express,
      part_truck_size_category,
      billed_to = 'self', billing_party_name, billing_party_gstin, eway_bill_number,
    } = req.body;

    // Mandatory for every client, no exceptions — PAN + Aadhaar (via DigiLocker) + GST, same KYC
    // machinery drivers/brokers already go through (see kyc.controller.js's
    // REQUIRED_CHECKS_BY_ROLE.client and maybeAutoFinalizeClientKyc). The frontend shows a
    // "verify now" popup before ever reaching this call, but this is the real lock.
    if (req.user.role === 'client' && req.user.kyc_status !== 'verified') {
      return errorResponse(res, 403, 'Verification is required before you can create a booking.', { code: 'KYC_VERIFICATION_REQUIRED' });
    }

    const geofenceError = await checkGeofence(pickup_pincode, drop_pincode);
    if (geofenceError) return errorResponse(res, geofenceError.status, geofenceError.message, { code: geofenceError.code });

    // Postpaid clients skip the payment step entirely (see below, forced to payment_status
    // 'to_be_billed') and accumulate charges against an admin-set credit limit instead — blocked
    // here, before any pricing work, once what they already owe (unbilled + billed-but-unpaid)
    // has reached it. Prepaid clients (the default, and everyone else) are completely unaffected
    // by any of this — billingInfo stays unused for them.
    let billingInfo = null;
    if (req.user.role === 'client') {
      billingInfo = await UserModel.getBillingInfo(req.user.id);
      if (billingInfo?.billing_type === 'postpaid') {
        const outstanding = await PostpaidBillModel.getOutstandingTotal(req.user.id);
        const limit = Number(billingInfo.credit_limit || 0);
        if (outstanding >= limit) {
          return errorResponse(res, 403, `You've reached your credit limit of ₹${limit.toLocaleString('en-IN')}. Please clear your outstanding bill before booking again.`, { code: 'CREDIT_LIMIT_REACHED' });
        }
      }
    }

    // Nothing here is required (see booking.validation.js) — pickup_location/drop_location
    // can be missing, so every place that builds human-readable text from them needs a
    // fallback rather than printing "undefined".
    const pickupText = pickup_location || 'an unspecified pickup point';
    const dropText = drop_location || 'an unspecified drop point';

    if (search_mode === 'broker' && !broker_id) {
      return errorResponse(res, 422, 'broker_id is required when search_mode is "broker"');
    }
    if (is_express && transport_type !== 'intra') {
      return errorResponse(res, 422, 'Express Delivery is only available for intra-city bookings');
    }

    // Who's liable for the freight's RCM GST — a named receiver/consignee needs their own name
    // + GSTIN (used on the invoice instead of the client's own, see invoicePdf.js); omitting
    // either once "Receiver Pays" is chosen is a hard 422, not silently falling back to the
    // client's own details.
    if (billed_to === 'receiver' && (!billing_party_name || !billing_party_gstin)) {
      return errorResponse(res, 422, 'Supplier Name and GST Number are required when the receiver is paying', { code: 'BILLING_PARTY_REQUIRED' });
    }
    // No longer mandatory here — a client often doesn't have one yet this far ahead of pickup.
    // Still collected if the client already has it (kept on the booking either way), but it's
    // the driver who's now required to supply one at pickup if it's still missing by then — see
    // trip.controller.js's updateTripStatus, the 'picked_up' transition.

    let amount = providedAmount;
    let pricingBreakdown = null;
    let platformFee = null;

    if (distance != null) {
      pricingBreakdown = await PricingModel.estimate({
        truckCategory: truck_category,
        transportType: transport_type,
        distance,
        durationMin: duration_min,
        durationInTrafficMin: duration_in_traffic_min,
        pickupLat: pickup_lat,
        pickupLng: pickup_lng,
        isExpress: is_express,
        dropState: drop_state,
        // Lets a local-market rate card (e.g. Sampla/Rohtak/Jhajjar) match — see
        // PricingModel.computeLocalMarketFare. pickupTime drives that rate card's night charge:
        // the client's actual scheduled pickup moment for a Book Later booking, else "now".
        pickupLocation: pickup_location,
        dropLocation: drop_location,
        pickupTime: is_scheduled && scheduled_date ? scheduled_date : undefined,
      });
      amount = amount != null ? amount : pricingBreakdown.total;
      platformFee = pricingBreakdown.platformFee;
    }

    // Book Later: when the client explicitly schedules for a future date/time, the booking row
    // is created right away (so it exists to browse/cancel) but the broker/driver broadcast is
    // deliberately deferred until close to that time (see SCHEDULED_BROADCAST_LEAD_HOURS above
    // and scheduledBookingBroadcastSweep.js) instead of firing immediately like a normal booking.
    const isScheduled = !!is_scheduled && !!scheduled_date;
    const broadcastAt = isScheduled
      ? new Date(new Date(scheduled_date).getTime() - SCHEDULED_BROADCAST_LEAD_HOURS * 3600 * 1000)
      : null;

    // No broker/truck is assigned at booking time — a broker picks up the request via the job
    // queue and assigns a driver + truck themselves (see POST /api/jobs/{id}/assign-driver).
    // city is only ever set for an intra-city booking (see booking.validation.js) — an
    // inter-city booking crosses city lines by definition, so it's stored as null.
    const booking = await BookingModel.create({
      clientId: req.user.id,
      pickupLocation: pickup_location,
      pickupLat: pickup_lat,
      pickupLng: pickup_lng,
      pickupPincode: pickup_pincode,
      dropLocation: drop_location,
      dropLat: drop_lat,
      dropLng: drop_lng,
      dropPincode: drop_pincode,
      city: transport_type === 'intra' ? city : null,
      truckType: truck_type,
      truckCategory: truck_category,
      truckBodyType: truck_body_type,
      weight,
      weightUnit: weight_unit,
      quantity,
      material,
      transportType: transport_type,
      scheduledDate: scheduled_date,
      amount,
      pricingBreakdown,
      distance,
      platformFee,
      paymentStatus: billingInfo?.billing_type === 'postpaid' ? 'to_be_billed' : payment_status,
      notes,
      loadingLocations: add_loading_location,
      unloadingLocations: add_unloading_location,
      isScheduled,
      broadcastAt,
      searchMode: search_mode,
      searchRadiusKm: search_radius_km,
      selectedBrokerId: search_mode === 'broker' ? broker_id : null,
      isExpress: transport_type === 'intra' ? !!is_express : false,
      partTruckSizeCategory: search_mode === 'part_load' ? part_truck_size_category : null,
      billedTo: billed_to,
      billingPartyName: billed_to === 'receiver' ? billing_party_name : null,
      billingPartyGstin: billed_to === 'receiver' ? billing_party_gstin : null,
      ewayBillNumber: eway_bill_number,
    });

    await BookingModel.addTimelineStep(booking.id, { step: 'pending', position: 0 });

    // Save this receiver for next time — same "typed once, picked thereafter" reuse as Saved
    // Addresses. A plain DB upsert, not worth wrapping in try/catch (unlike the postpaid/credit-
    // limit block below, which calls out to notifications) — a failure here should surface like
    // any other unexpected error rather than being silently swallowed.
    if (billed_to === 'receiver' && billing_party_name && billing_party_gstin) {
      await ClientBillingPartyModel.upsert(req.user.id, { name: billing_party_name, gstin: billing_party_gstin });
    }

    // Re-check after this booking's own amount is now counted — if it pushed them to (or past)
    // their limit, raise a bill immediately for everything outstanding rather than waiting for
    // the monthly sweep, and let admin know. Best-effort: a failure here must never fail the
    // booking that already succeeded.
    if (billingInfo?.billing_type === 'postpaid') {
      try {
        const newOutstanding = await PostpaidBillModel.getOutstandingTotal(req.user.id);
        if (newOutstanding >= Number(billingInfo.credit_limit || 0)) {
          const bill = await PostpaidBillModel.generate(req.user.id, { trigger: 'credit_limit' });
          if (bill) {
            logger.info(`Postpaid credit limit reached for ${req.user.id} — bill ${bill.id} raised for ₹${bill.total_amount}`);
            const admins = await UserModel.findAll({ role: 'admin', limit: 100 });
            for (const admin of admins.users || []) {
              await NotificationModel.create({
                userId: admin.id,
                title: 'Postpaid Credit Limit Reached',
                message: `${req.user.name} has reached their ₹${Number(billingInfo.credit_limit).toLocaleString('en-IN')} credit limit — a bill for ₹${Number(bill.total_amount).toLocaleString('en-IN')} has been raised.`,
                type: 'payment',
                meta: { bill_id: bill.id, client_id: req.user.id },
              });
            }
          }
        }
      } catch (err) {
        logger.error(`Postpaid credit-limit bill generation failed for ${req.user.id}: ${err.message}`);
      }
    }

    if (isScheduled) {
      logger.info(`Booking ${booking.id} scheduled — broadcast deferred to ${broadcastAt.toISOString()}`);
    } else {
      await broadcastBooking(booking);
      await BookingModel.markBroadcastTriggered(booking.id);
    }

    await AuditLogModel.log({
      userId: req.user.id,
      action: 'BOOKING_CREATED',
      entity: 'bookings',
      entityId: booking.id,
      meta: { transport_type, truck_category, city, search_mode: search_mode || null, is_scheduled: isScheduled },
      ipAddress: req.ip,
    });

    logger.info(`Booking created: ${booking.id} by client ${req.user.id}`);
    const full = await BookingModel.findById(booking.id);
    const timeline = await BookingModel.getTimeline(booking.id);
    // Lets the admin dashboard's Assign Bookings page (and any other "needs attention" list
    // built the same way later) refetch live instead of needing a manual refresh — deliberately
    // a bare nudge, not a full projected booking, since every listener here just re-queries its
    // own filtered view rather than trying to patch one row into a list it may or may not belong
    // in (e.g. a scheduled booking isn't "needs a driver now" the moment it's created).
    getIO()?.to('admins').emit('admin-bookings-changed', { bookingId: full.id, status: full.status });
    return successResponse(res, 201, 'Booking created', { booking: projectBooking(full, timeline, req.user.role) });
  } catch (err) {
    next(err);
  }
};

// ─── POST /api/bookings/:id/request-truck ─────────────────────────────────────
// The client's entry point into the direct negotiation flow — picks one specific truck
// (from GET /api/vehicles/trucks/nearby) and sends its driver a request at the booking's
// current amount, instead of waiting for the broker-broadcast (job_requests) flow to produce
// offers. Parallel to that flow, not a replacement — a booking can still separately receive
// broker job_request offers at the same time; whichever gets accepted first wins (the loser
// finds out via the 409 "This booking is no longer available" on its own accept attempt).
const requestTruckForBooking = async (req, res, next) => {
  try {
    const { truck_id } = req.body;

    const booking = await BookingModel.findById(req.params.id);
    if (!booking) return errorResponse(res, 404, 'Booking not found');
    if (booking.client_id !== req.user.id) return errorResponse(res, 403, 'Not your booking');
    if (booking.status !== 'pending') return errorResponse(res, 409, `Booking is no longer pending (${booking.status})`);

    const truck = await TruckModel.findById(truck_id);
    if (!truck) return errorResponse(res, 404, 'Truck not found');
    if (truck.status !== 'available') return errorResponse(res, 409, 'Truck is not available');
    if (!truck.driver_id) return errorResponse(res, 409, 'Truck has no driver assigned');

    const driverRequest = await DriverRequestModel.create({
      bookingId: booking.id,
      truckId: truck.id,
      driverId: truck.driver_id,
      brokerId: truck.broker_id,
      amount: booking.amount,
    });

    await NotificationModel.create({
      userId: truck.driver_id,
      title: 'New Booking Request',
      message: `A client wants to book your truck (${truck.registration}) for ${booking.pickup_location || 'pickup'} -> ${booking.drop_location || 'drop'} at ₹${booking.amount ?? 'TBD'}. Respond within a few minutes or your broker will be notified.`,
      type: 'booking',
      meta: { booking_id: booking.id, driver_request_id: driverRequest.id },
    });

    await AuditLogModel.log({
      userId: req.user.id,
      action: 'DRIVER_REQUEST_CREATED',
      entity: 'driver_requests',
      entityId: driverRequest.id,
      meta: { booking_id: booking.id, truck_id: truck.id, driver_id: truck.driver_id },
      ipAddress: req.ip,
    });

    logger.info(`Driver request created: booking ${booking.id} -> truck ${truck.id} (driver ${truck.driver_id})`);
    const full = await DriverRequestModel.findById(driverRequest.id);
    emitDriverRequestCreated(truck.driver_id, full);
    return successResponse(res, 201, 'Request sent to driver', { request: projectDriverRequest(full) });
  } catch (err) {
    next(err);
  }
};

// ─── PATCH /api/bookings/:id ───────────────────────────────────────────────────
// Admin's price/trip-detail edit, used before assigning a driver (a WhatsApp-sourced lead has no
// amount at all until admin sets one here — see adminAssignDriver below, which just uses
// whatever amount is already on the booking). Deliberately only touches columns that live on
// `bookings` itself — pickup/drop/truck/material/weight/quantity/amount; the admin dashboard's
// EditBooking.jsx form also has client name/phone/email fields, but those belong to the `users`
// row (joined in, not stored on bookings), and editing a client's identity (phone/email
// uniqueness, re-notifying them, etc.) is a separate concern this endpoint doesn't take on.
const EDITABLE_BOOKING_FIELDS = {
  pickup: 'pickup_location',
  drop: 'drop_location',
  truck_category: 'truck_category',
  material: 'material',
  weight: 'weight',
  weight_unit: 'weight_unit',
  quantity: 'quantity',
  amount: 'amount',
};
const updateBookingDetails = async (req, res, next) => {
  try {
    const booking = await BookingModel.findById(req.params.id);
    if (!booking) return errorResponse(res, 404, 'Booking not found');

    const fields = {};
    for (const [bodyKey, column] of Object.entries(EDITABLE_BOOKING_FIELDS)) {
      if (req.body[bodyKey] !== undefined) fields[column] = req.body[bodyKey];
    }
    if (!Object.keys(fields).length) return errorResponse(res, 422, 'No editable fields provided');

    const updated = await BookingModel.update(booking.id, fields);

    await AuditLogModel.log({
      userId: req.user.id, action: 'BOOKING_DETAILS_UPDATED', entity: 'bookings', entityId: booking.id,
      meta: { fields: Object.keys(fields) }, ipAddress: req.ip,
    });

    logger.info(`Booking ${booking.id} updated by ${req.user.role} ${req.user.id}: ${Object.keys(fields).join(', ')}`);
    const full = await BookingModel.findById(updated.id);
    const timeline = await BookingModel.getTimeline(full.id);
    return successResponse(res, 200, 'Booking updated', { booking: projectBooking(full, timeline, req.user.role) });
  } catch (err) {
    next(err);
  }
};

// ─── POST /api/admin/bookings/:id/assign-driver ────────────────────────────────
// Admin's own driver-assignment path — didn't exist before this. Unlike the broker's
// (job.controller.js's assignDriver — scoped to that broker's own fleet, via a job_request) and
// the client's (requestTruckForBooking above — scoped to one specific truck_id the client
// picked from a nearby-only list), admin can pick ANY driver anywhere in the system, no
// fleet-ownership check and no distance restriction at all. Also no negotiation, by design
// (confirmed): admin_assigned_by marks this row the same "no counter-offers, driver's own
// accept finalizes immediately" way job_request_id already does for the broker-assign origin
// (see driverRequest.controller.js's isDirectAssignment) — the price is whatever the booking
// already asks, admin isn't re-opening that once a driver's picked. The driver still gets to
// accept or decline, just not counter.
const adminAssignDriver = async (req, res, next) => {
  try {
    const { driver_id } = req.body;

    const booking = await BookingModel.findById(req.params.id);
    if (!booking) return errorResponse(res, 404, 'Booking not found');
    if (booking.status !== 'pending') return errorResponse(res, 409, `Booking is no longer pending (${booking.status})`);

    const driverProfile = await DriverProfileModel.findById(driver_id);
    if (!driverProfile) return errorResponse(res, 404, 'Driver not found');
    if (!driverProfile.truck_id) return errorResponse(res, 409, 'This driver has no truck assigned');

    const truck = await TruckModel.findById(driverProfile.truck_id);
    if (!truck) return errorResponse(res, 404, 'Truck not found');
    if (truck.status !== 'available') return errorResponse(res, 409, 'Truck is not available');

    const driverRequest = await DriverRequestModel.create({
      bookingId: booking.id,
      truckId: truck.id,
      driverId: driver_id,
      brokerId: truck.broker_id,
      amount: booking.amount,
      adminAssignedBy: req.user.id,
    });

    await NotificationModel.create({
      userId: driver_id,
      title: 'New Booking Request',
      message: `You've been directly assigned a booking: ${booking.pickup_location || 'pickup'} -> ${booking.drop_location || 'drop'} at ₹${booking.amount ?? 'TBD'}. This price is fixed — accept or decline within a few minutes.`,
      type: 'booking',
      meta: { booking_id: booking.id, driver_request_id: driverRequest.id },
    });

    await AuditLogModel.log({
      userId: req.user.id,
      action: 'ADMIN_DRIVER_ASSIGNED',
      entity: 'driver_requests',
      entityId: driverRequest.id,
      meta: { booking_id: booking.id, truck_id: truck.id, driver_id },
      ipAddress: req.ip,
    });

    logger.info(`Admin ${req.user.id} assigned driver ${driver_id} (truck ${truck.id}) to booking ${booking.id}`);
    const full = await DriverRequestModel.findById(driverRequest.id);
    emitDriverRequestCreated(driver_id, full);
    return successResponse(res, 201, 'Request sent to driver', { request: projectDriverRequest(full) });
  } catch (err) {
    next(err);
  }
};

// ─── GET /api/analytics/client ─────────────────────────────────────────────────
// Client-scoped mirror of GET /api/analytics/admin — the client dashboard's own "Recent
// Activities" stats plus the two chart series (spend sparkline, weekly booking count), all
// filtered to this client's own bookings.
const getClientAnalytics = async (req, res, next) => {
  try {
    const [stats, spendSparkline, weeklyBookings] = await Promise.all([
      AnalyticsModel.clientDashboard(req.user.id),
      AnalyticsModel.clientSpendSparkline(req.user.id),
      AnalyticsModel.clientWeeklyBookings(req.user.id),
    ]);

    return successResponse(res, 200, 'Client analytics fetched', { ...stats, spendSparkline, weeklyBookings });
  } catch (err) {
    next(err);
  }
};

module.exports = { createBooking, validateLocation, quoteBooking, listBookings, getBooking, trackBooking, requestTruckForBooking, updateBookingDetails, adminAssignDriver, cancelBooking, payBooking, payFromWallet, createPaymentOrder, verifyBookingPayment, rateBooking, deleteBooking, getClientAnalytics, listEligibleBrokers, broadcastBooking, rebroadcastBooking, rebroadcastDriverFanOut, listBookingDriverRequests, getAdvanceAmount, markToBeBilled, createTrackingShareLink, getPublicTracking, getReassignmentHistory, DEFAULT_BROADCAST_RADIUS_KM };
