const DriverRequestModel = require('../models/driverRequest.model');
const JobRequestModel = require('../models/jobRequest.model');
const BookingModel = require('../models/booking.model');
const TripModel = require('../models/trip.model');
const PricingModel = require('../models/pricing.model');
const TruckModel = require('../models/truck.model');
const DriverProfileModel = require('../models/driverProfile.model');
const AuditLogModel = require('../models/auditLog.model');
const NotificationModel = require('../models/notification.model');
const UserModel = require('../models/user.model');
const { getIO } = require('../realtime/socket');
const { getWhatsappProvider } = require('../providers/whatsapp');
const RazorpayPaymentProvider = require('../providers/payment/RazorpayPaymentProvider');
const { successResponse, errorResponse } = require('../utils/response');
const logger = require('../utils/logger');

const STATUS_STEPS = ['pending', 'confirmed', 'assigned', 'en_route_pickup', 'picked_up', 'in_transit', 'delivered', 'completed'];

// Counting is still tracked and shown to both sides (clientCountersUsed/respondentCountersUsed
// below) — only the hard cap that used to block a 3rd counter is gone. Negotiation now continues
// for as many rounds as either side wants, right up until the client accepts one specific offer
// (finalizeDriverRequest then auto-declines every other still-open driver_requests row for this
// booking — see job.controller.js's identical MAX_COUNTERS_PER_SIDE import). null (not a finite
// number, and deliberately not Infinity — that serializes to `null` over JSON anyway, and would
// make a naive `count >= maxCountersPerSide` check on the frontend evaluate against 0 instead)
// signals "no limit" explicitly to every consumer of this field. offer_history's very first
// entry is always the seed starting price (set once in DriverRequestModel.create), never a real
// counter action by either side, so it's excluded from both counts below.
const MAX_COUNTERS_PER_SIDE = null;
const countClientCounters = (offerHistory) => (offerHistory || []).filter((entry, i) => i > 0 && entry.by === 'client').length;
const countRespondentCounters = (offerHistory) => (offerHistory || []).filter((entry, i) => i > 0 && entry.by !== 'client').length;

// Two distinct no-negotiation origins, same treatment everywhere below: job_request_id (broker
// already agreed a price with the client via job_requests) and admin_assigned_by (admin picked
// the driver directly, booking.controller.js's adminAssignDriver — no broker/job_request
// involved at all, but the same "fixed price, accept or decline, driver's accept finalizes
// immediately" rule applies). Centralized here so every gate below checks both the same way
// instead of risking one getting the OR and another not.
const isDirectAssignment = (dr) => !!(dr.job_request_id || dr.admin_assigned_by);

const projectDriverRequest = (row) => ({
  id: row.id,
  bookingId: row.booking_id,
  bookingNumber: row.booking_number,
  clientName: row.client_name,
  clientPhone: row.client_phone,
  driverId: row.driver_id,
  driverName: row.driver_name,
  driverPhone: row.driver_phone,
  // Driver's last-reported GPS (driver_profiles, not this row) — lets the client's "Finding you
  // a nearby truck" screen plot each responding driver on a map instead of just a text list.
  // Null until the driver's app has ever reported a location.
  driverLat: row.driver_current_lat != null ? Number(row.driver_current_lat) : null,
  driverLng: row.driver_current_lng != null ? Number(row.driver_current_lng) : null,
  driverHeading: row.driver_heading != null ? Number(row.driver_heading) : null,
  brokerId: row.broker_id,
  brokerName: row.broker_name,
  brokerPhone: row.broker_phone,
  truckId: row.truck_id,
  truckReg: row.truck_reg,
  truckType: row.truck_type,
  truckCategory: row.truck_category,
  // True for a request that came from a Part Truck broadcast (TruckModel.findPartTruckCandidates)
  // rather than a normal Find Truck one — same negotiation flow either way, this just lets the
  // UI flag it (e.g. "this is a SECOND load on top of your current trip" is worth calling out).
  isPartLoad: row.booking_search_mode === 'part_load',
  // Capacity context for the client's offer card — only meaningful (and only ever non-null) for
  // a Part Truck request, since capacity_tons is specifically a part-load concept. spareTons
  // excludes this request's own booking (still unaccepted, so not yet "used"), i.e. the room
  // left over if the client picks this truck.
  truckCapacityTons: row.truck_capacity_tons != null ? Number(row.truck_capacity_tons) : null,
  truckSpareTons: row.truck_spare_tons != null ? Number(row.truck_spare_tons) : null,
  pickup: row.pickup,
  drop: row.drop_location,
  weight: row.weight ? `${row.weight} ${row.weight_unit || ''}`.trim() : null,
  amount: row.amount,
  status: row.status,
  // Set only for the broker-assign origin (broker picked this driver for an already-negotiated
  // job_requests booking) — null for the direct client-pick origin.
  jobRequestId: row.job_request_id || null,
  // True for the admin-direct-assign origin (booking.controller.js's adminAssignDriver) — kept
  // separate from jobRequestId since there's no actual job_requests row behind this one.
  isAdminAssigned: !!row.admin_assigned_by,
  // Either no-negotiation origin — both frontends (driver/broker app's DriverRequestCard.jsx,
  // client app's DriverOfferCard.jsx) use this single flag to decide whether to show a Counter
  // button at all, instead of each re-deriving the OR of the two raw fields itself.
  noNegotiation: isDirectAssignment(row),
  // Whose turn it is to respond: while status='pending' and driverTimedOut is false, it's the
  // driver's; once driverTimedOut is true, it's the broker's; while 'countered', it's the client's.
  driverTimedOut: !!row.driver_timeout_at,
  // Only meaningful while status='awaiting_confirmation' — 'client' means the client already
  // committed and it's the driver/broker's turn to confirm or decline; 'respondent' means the
  // reverse. Null otherwise.
  pendingConfirmationBy: row.pending_confirmation_by || null,
  // Full back-and-forth: [{ by: 'client'|'driver'|'broker', amount, note, at }], oldest first.
  offerHistory: row.offer_history || [],
  // Lets each frontend hide its own Counter button once its side has used up its counters,
  // without re-deriving the count itself — see MAX_COUNTERS_PER_SIDE above.
  clientCountersUsed: countClientCounters(row.offer_history),
  respondentCountersUsed: countRespondentCounters(row.offer_history),
  maxCountersPerSide: MAX_COUNTERS_PER_SIDE,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

// Pushes the fresh request straight to a specific user's socket (see socket.js's auto-joined
// `user:${id}` room) — same recipients as whichever NotificationModel.create call sits next
// to each call site, so the UI updates live instead of waiting on the next poll.
const emitDriverRequestUpdate = (userId, driverRequest) => {
  if (!userId || !driverRequest) return;
  getIO()?.to(`user:${userId}`).emit('driver-request-updated', projectDriverRequest(driverRequest));
};

// A distinct event from the update above, fired exactly once — the instant a brand-new
// driver_requests row is created (single direct-pick, or one row of a "Find Truck" radius
// broadcast) — so a listener can tell "this needs your attention right now" apart from any
// other change to a request it already knows about (accept/counter/decline/timeout, which all
// go through emitDriverRequestUpdate instead). This is a socket push, not a push notification —
// it doesn't depend on the driver having granted notification permission, unlike the
// NotificationModel.create call that sits next to every call site of this function.
const emitDriverRequestCreated = (userId, driverRequest) => {
  if (!userId || !driverRequest) return;
  getIO()?.to(`user:${userId}`).emit('driver-request-created', projectDriverRequest(driverRequest));
};

// Only the driver may act while their window is open; only the broker may act once the
// timeout sweep has flagged it (driver_timeout_at set) — never both, never neither.
const assertCanRespond = (driverRequest, user) => {
  if (driverRequest.driver_timeout_at) return user.role === 'broker' && driverRequest.broker_id === user.id;
  return user.role === 'driver' && driverRequest.driver_id === user.id;
};

// Notifies + live-pushes every driver_requests row that just got silently bulk-declined
// (declineOthersForBooking/declineAllForBooking) — without this, a driver who loses the race
// against a sibling in the same "Find Truck" radius broadcast (or whose request is moot because
// the booking was won via job_requests instead) never learns their request died; their card
// just sits stale showing the old status until they happen to reload the page.
const notifyDeclinedDriverRequests = async (declinedRows, bookingNumber) => {
  await Promise.all((declinedRows || []).map(async (row) => {
    // Whichever side's turn it was gets notified — the driver, unless they'd already timed out
    // and their broker had taken over responding on their behalf.
    const notifyUserId = row.driver_timeout_at ? row.broker_id : row.driver_id;
    if (notifyUserId) {
      await NotificationModel.create({
        userId: notifyUserId,
        title: 'Booking No Longer Available',
        message: `Booking ${bookingNumber} was taken by another driver.`,
        type: 'booking',
        meta: { booking_id: row.booking_id, driver_request_id: row.id },
      });
    }
    const fresh = await DriverRequestModel.findById(row.id);
    emitDriverRequestUpdate(notifyUserId, fresh);
  }));
};

// Same as notifyDeclinedDriverRequests, but for job_requests siblings that die when a booking
// is won through the direct driver-pick flow instead. Requires job.controller.js lazily (not a
// top-level require) — that file already requires this one at its own top, so a top-level
// require here would create a circular import and get back an incomplete, not-yet-populated
// module.exports; requiring inside the function instead defers it until well after both
// modules have finished loading.
const notifyDeclinedJobRequests = async (declinedRows, bookingNumber) => {
  if (!declinedRows?.length) return;
  const { emitJobRequestUpdate } = require('./job.controller');
  await Promise.all(declinedRows.map(async (row) => {
    if (row.broker_id) {
      await NotificationModel.create({
        userId: row.broker_id,
        title: 'Booking No Longer Available',
        message: `Booking ${bookingNumber} was taken through a different flow.`,
        type: 'booking',
        meta: { booking_id: row.booking_id, job_request_id: row.id },
      });
    }
    const fresh = await JobRequestModel.findById(row.id);
    emitJobRequestUpdate(row.broker_id, fresh);
  }));
};

// Locks the truck/driver, creates the trip, and mirrors the status onto the parent booking —
// shared between acceptDriverRequest (driver/broker agrees to the client's current asking
// price) and clientAcceptDriverRequest (client agrees to the driver/broker's counter-offer).
// Either direction is "both sides have now agreed on a price," so both finalize the booking
// the same way — there's no reason to require a second explicit confirmation once that's true.
// Returns null if the booking moved on some other way in the meantime (caller must undo the
// accept it just made).
const finalizeDriverRequest = async (driverRequest, amount) => {
  // A second concurrent booking on a truck that's already on_trip is only ever legitimate
  // through Part Truck mode with real spare capacity still available — re-checked here, right
  // at accept time, not just when the client originally searched (TruckModel.
  // findPartTruckCandidates), since that candidate pool can go stale: another part-load request
  // on the same truck could win the race in between, or (the general case this also closes) a
  // perfectly ordinary driver_requests row could be sitting pending on a truck that's since been
  // taken by an unrelated booking entirely. Without this, finalizeDriverRequest below would
  // unconditionally re-set status='on_trip' (a no-op, already true) and create a second trip
  // with no capacity check at all — returning null here instead reuses the exact "booking moved
  // on some other way" 409 both callers already handle.
  const truck = await TruckModel.findById(driverRequest.truck_id);
  if (truck?.status === 'on_trip') {
    const weightTons = TruckModel.normalizeWeightToTons(driverRequest.weight, driverRequest.weight_unit);
    const usedTons = await TruckModel.getActiveCargoWeight(driverRequest.truck_id);
    // No cap on how many bookings a truck can carry at once beyond what capacity_tons actually
    // allows — see TruckModel.findPartTruckCandidates for the matching-time version of this
    // same check (kept in sync by hand, both intentionally weight-only now).
    const hasCapacity = truck.part_truck_mode
      && truck.accepting_loads
      && truck.capacity_tons != null
      && (Number(truck.capacity_tons) - usedTons) >= weightTons;
    if (!hasCapacity) return null;
  }

  const fromStatus = driverRequest.job_request_id ? 'confirmed' : 'pending';
  const booking = await BookingModel.advanceStatusIfCurrent(driverRequest.booking_id, fromStatus, {
    status: 'assigned',
    currentStep: STATUS_STEPS.indexOf('assigned'),
    brokerId: driverRequest.broker_id,
    driverId: driverRequest.driver_id,
    truckId: driverRequest.truck_id,
  });
  if (!booking) return null;

  // See booking.controller.js's createBooking/cancelBooking for the matching emits — this is
  // the one place every "a driver got assigned" path (direct pick, broker-assign, admin-assign)
  // funnels through, so it's the single spot that needs to tell the admin dashboard's Assign
  // Bookings page this booking no longer needs one, without a manual refresh.
  getIO()?.to('admins').emit('admin-bookings-changed', { bookingId: booking.id, status: booking.status });

  if (amount != null && Number(booking.amount) !== Number(amount)) {
    await BookingModel.update(booking.id, { amount });
  }

  await BookingModel.addTimelineStep(booking.id, { step: 'confirmed', position: 1 });
  await BookingModel.addTimelineStep(booking.id, { step: 'assigned', position: 2 });
  const declinedSiblings = await DriverRequestModel.declineOthersForBooking(booking.id, driverRequest.id);
  await notifyDeclinedDriverRequests(declinedSiblings, booking.booking_number);
  // This booking was won through the direct client-pick flow, not the broker-broadcast one —
  // every job_requests row ever fanned out to brokers for it (potentially many, since every
  // eligible broker gets one on booking creation) is now stale and would otherwise sit
  // 'pending' forever in each of those brokers' inboxes.
  const declinedJobRequests = await JobRequestModel.declineAllForBooking(booking.id);
  await notifyDeclinedJobRequests(declinedJobRequests, booking.booking_number);

  await TruckModel.update(driverRequest.truck_id, { status: 'on_trip' });
  await DriverProfileModel.update(driverRequest.driver_id, { status: 'on_trip', truckId: driverRequest.truck_id });

  // Ordered sequence of every stop this trip visits — pickup, any extra loading/unloading
  // points the client added at booking time (bookings.loading_locations/unloading_locations,
  // dormant until now), and the final drop. Built once here so it never drifts from the
  // booking; the driver app only shows a checklist when there are loading/unloading entries,
  // so a booking with none of those produces the same [pickup, drop] shape trips always had.
  const stops = [
    { type: 'pickup', location: booking.pickup_location, lat: booking.pickup_lat, lng: booking.pickup_lng, status: 'pending', completedAt: null },
    ...(booking.loading_locations || []).map((s) => ({ type: 'loading', location: s.location, lat: s.lat, lng: s.lng, status: 'pending', completedAt: null })),
    ...(booking.unloading_locations || []).map((s) => ({ type: 'unloading', location: s.location, lat: s.lat, lng: s.lng, status: 'pending', completedAt: null })),
    { type: 'drop', location: booking.drop_location, lat: booking.drop_lat, lng: booking.drop_lng, status: 'pending', completedAt: null },
  ];

  // Total door-to-door SLA for this trip — distinct from the halting grace period, and fixed at
  // creation time (not recomputed live) so it stays stable/auditable even if the admin later
  // retunes the tiers. Express (intra-city only) tightens it by expressService.slaFactor.
  const configRow = await PricingModel.getConfig();
  const baseSlaHours = PricingModel.getExpectedDeliveryHours(booking.distance, configRow?.config?.deliverySla);
  const expectedDeliveryHours = booking.is_express
    ? Math.round(baseSlaHours * PricingModel.getExpressService(configRow?.config).slaFactor * 100) / 100
    : baseSlaHours;

  const trip = await TripModel.create({
    bookingId: booking.id,
    driverId: driverRequest.driver_id,
    brokerId: driverRequest.broker_id,
    pickupAddress: booking.pickup_location,
    pickupLat: booking.pickup_lat,
    pickupLng: booking.pickup_lng,
    dropAddress: booking.drop_location,
    dropLat: booking.drop_lat,
    dropLng: booking.drop_lng,
    distance: booking.distance,
    cargoMaterial: booking.material,
    cargoWeight: booking.weight,
    cargoQuantity: booking.quantity,
    cargoValue: booking.amount,
    earnings: booking.amount && booking.platform_fee ? booking.amount - booking.platform_fee : booking.amount,
    stops,
    expectedDeliveryHours,
  });
  await TripModel.addTimelineStep(trip.id, { step: 'Pickup', done: false, position: 0, occurredAt: null });
  await TripModel.addTimelineStep(trip.id, { step: 'In Transit', done: false, position: 1, occurredAt: null });
  await TripModel.addTimelineStep(trip.id, { step: 'Delivered', done: false, position: 2, occurredAt: null });

  // Fire-and-forget — this function runs inside the driver's own "Accept" HTTP request (both
  // callers below are driver-facing endpoints); a slow/down WhatsApp or Razorpay API must never
  // delay or fail that response. `booking.source` is a plain column on the row
  // advanceStatusIfCurrent already returned above, so this check is free — the re-fetch inside
  // notifyWhatsappDriverAssigned only happens for the (rare) WhatsApp case.
  if (booking.source === 'whatsapp') {
    notifyWhatsappDriverAssigned(booking.id, trip).catch((err) => (
      logger.error(`notifyWhatsappDriverAssigned failed for booking ${booking.id}: ${err.message}`)
    ));
  }

  return { booking, trip };
};

// A WhatsApp-only customer (no app, no login) has no other way to learn any of this — driver
// name/phone, the pickup OTP (normally only ever shown in the client app's own screens), a live
// tracking link (the public, no-login `/t/:token` page already exists — see
// booking.controller.js's createTrackingShareLink/getPublicTracking — nothing before this auto-
// generated/sent it), and a Razorpay Payment Link for the full amount (this app's policy for
// these bookings: always full payment upfront, never advance/COD/to-be-billed — see
// RazorpayPaymentProvider.createPaymentLink). The payment-link step is its own try/catch so a
// Razorpay failure (most commonly: admin hasn't priced this booking yet, see
// booking.controller.js's updateBookingDetails) never prevents the driver-assigned message
// itself from going out.
const notifyWhatsappDriverAssigned = async (bookingId, trip) => {
  const booking = await BookingModel.findById(bookingId); // joined view — client_phone/driver_name/driver_phone
  if (!booking?.client_phone) return;

  const token = await BookingModel.getOrCreateTrackingShareToken(bookingId);
  const trackingUrl = `${(process.env.CLIENT_WEB_BASE_URL || 'https://gadidostclient.asynk.in').replace(/\/+$/, '')}/t/${token}`;

  await getWhatsappProvider().sendTemplate({
    to: booking.client_phone,
    templateName: 'wa_driver_assigned_v2',
    components: [{
      type: 'body',
      parameters: [
        { type: 'text', text: booking.client_name || 'there' },
        { type: 'text', text: booking.booking_number },
        { type: 'text', text: booking.driver_name || 'Driver' },
        { type: 'text', text: booking.driver_phone || '' },
        { type: 'text', text: trip.pickup_otp_code || '' },
        { type: 'text', text: trackingUrl },
      ],
    }],
  });

  if (!(Number(booking.amount) > 0)) {
    logger.warn(`WhatsApp booking ${booking.id} assigned a driver with no amount set — payment link skipped`);
    const { users: admins } = await UserModel.findAll({ role: 'admin', limit: 100 });
    await Promise.all((admins || []).map((admin) => NotificationModel.create({
      userId: admin.id,
      title: 'WhatsApp booking needs pricing',
      message: `Booking ${booking.booking_number} was assigned a driver but has no price set, so no payment link could be sent. Set its amount (Edit Booking) and resend.`,
      type: 'booking',
      meta: { booking_id: booking.id },
    })));
    return;
  }

  try {
    const link = await new RazorpayPaymentProvider().createPaymentLink({
      amount: booking.amount,
      bookingId: booking.id,
      bookingNumber: booking.booking_number,
      customerName: booking.client_name,
      customerPhone: booking.client_phone,
      description: `GadiDost booking ${booking.booking_number}`,
    });
    await TripModel.setRazorpayPaymentLink(trip.id, { linkId: link.id, url: link.shortUrl, status: link.status });

    await getWhatsappProvider().sendTemplate({
      to: booking.client_phone,
      templateName: 'wa_payment_request',
      components: [{
        type: 'body',
        parameters: [
          { type: 'text', text: booking.client_name || 'there' },
          { type: 'text', text: booking.booking_number },
          { type: 'text', text: String(booking.amount) },
          { type: 'text', text: link.shortUrl },
        ],
      }],
    });
  } catch (err) {
    logger.error(`WhatsApp payment link creation failed for booking ${booking.id}: ${err.message}`);
  }
};

// ─── PATCH /api/driver-requests/:id/accept ────────────────────────────────────
// Driver (or broker, once the driver's timed out) agreeing to the client's current asking
// price. Two different behaviors depending on origin:
//   - Direct client-pick (job_request_id is null): mutual-confirmation, dual-purpose CAS
//     (DriverRequestModel.respondentAccept) — if the client hasn't already committed, this call
//     only commits the respondent's own side (status -> 'awaiting_confirmation') and the
//     booking is NOT finalized yet; the client must separately confirm via client-accept.
//   - Broker-assign origin (job_request_id set — confirmed design): no negotiation at all. The
//     client already agreed a price with the BROKER via job_requests; this driver is just being
//     asked "will you do it" — a single-sided accept (respondentAcceptDirect) that finalizes the
//     trip immediately, no client confirmation step.
const acceptDriverRequest = async (req, res, next) => {
  try {
    const driverRequest = await DriverRequestModel.findById(req.params.id);
    if (!driverRequest) return errorResponse(res, 404, 'Driver request not found');
    if (!assertCanRespond(driverRequest, req.user)) return errorResponse(res, 403, 'Not yours to respond to');
    const canActNow = driverRequest.status === 'pending'
      || (!isDirectAssignment(driverRequest) && driverRequest.status === 'awaiting_confirmation' && driverRequest.pending_confirmation_by === 'client');
    if (!canActNow) return errorResponse(res, 400, `Request is not awaiting your response (${driverRequest.status})`);

    const updated = isDirectAssignment(driverRequest)
      ? await DriverRequestModel.respondentAcceptDirect(driverRequest.id)
      : await DriverRequestModel.respondentAccept(driverRequest.id);
    if (!updated) return errorResponse(res, 400, 'Request is already actioned');

    if (updated.status === 'awaiting_confirmation') {
      // First mover — nothing is finalized yet. Notify the client that it's their turn.
      await NotificationModel.create({
        userId: driverRequest.client_id,
        title: 'Driver Accepted — Please Confirm',
        message: `${driverRequest.driver_name || 'The driver'} accepted your request at ₹${updated.amount} for booking ${driverRequest.booking_number}. Confirm to finalize.`,
        type: 'booking',
        meta: { booking_id: driverRequest.booking_id, driver_request_id: driverRequest.id },
      });
      const fresh = await DriverRequestModel.findById(driverRequest.id);
      emitDriverRequestUpdate(driverRequest.client_id, fresh);
      logger.info(`Driver request ${driverRequest.id} accepted by ${req.user.role} ${req.user.id} — awaiting client confirmation`);
      return successResponse(res, 200, 'Accepted — waiting for the client to confirm', { request: projectDriverRequest(fresh) });
    }

    const result = await finalizeDriverRequest(updated, updated.amount);
    if (!result) {
      // Booking moved on some other way (e.g. the broker-broadcast flow won it first) —
      // undo the accept so this request doesn't sit in a false 'accepted' state. Must CAS
      // from 'accepted' (rollbackAccepted), not 'pending' — the row is already 'accepted' here.
      await DriverRequestModel.rollbackAccepted(driverRequest.id).catch(() => {});
      return errorResponse(res, 409, 'This booking is no longer available');
    }
    const { trip } = result;

    await NotificationModel.create({
      userId: driverRequest.client_id,
      title: 'Trip Confirmed',
      message: `${driverRequest.driver_name} confirmed your request at ₹${updated.amount} for booking ${driverRequest.booking_number}.`,
      type: 'booking',
      meta: { booking_id: driverRequest.booking_id, trip_id: trip.id },
    });

    // Notify whichever of driver/broker didn't act — the other one doesn't otherwise learn
    // this happened (e.g. broker accepted on a timed-out driver's behalf, or vice versa).
    const otherPartyId = req.user.id === driverRequest.driver_id ? driverRequest.broker_id : driverRequest.driver_id;
    if (otherPartyId && otherPartyId !== req.user.id) {
      await NotificationModel.create({
        userId: otherPartyId,
        title: 'Trip Confirmed',
        message: `The trip for booking ${driverRequest.booking_number} was confirmed at ₹${updated.amount}.`,
        type: 'booking',
        meta: { booking_id: driverRequest.booking_id, trip_id: trip.id },
      });
    }

    await AuditLogModel.log({
      userId: req.user.id,
      action: 'DRIVER_REQUEST_ACCEPTED',
      entity: 'driver_requests',
      entityId: driverRequest.id,
      meta: { booking_id: driverRequest.booking_id, amount: updated.amount, trip_id: trip.id },
      ipAddress: req.ip,
    });

    const fresh = await DriverRequestModel.findById(driverRequest.id);
    emitDriverRequestUpdate(driverRequest.client_id, fresh);
    if (otherPartyId && otherPartyId !== req.user.id) emitDriverRequestUpdate(otherPartyId, fresh);

    logger.info(`Driver request ${driverRequest.id} accepted by ${req.user.role} ${req.user.id} — trip ${trip.id} created`);
    return successResponse(res, 200, 'Accepted — booking confirmed', { request: projectDriverRequest(fresh) });
  } catch (err) {
    next(err);
  }
};

// ─── PATCH /api/driver-requests/:id/decline ───────────────────────────────────
const declineDriverRequest = async (req, res, next) => {
  try {
    const driverRequest = await DriverRequestModel.findById(req.params.id);
    if (!driverRequest) return errorResponse(res, 404, 'Driver request not found');
    if (!assertCanRespond(driverRequest, req.user)) return errorResponse(res, 403, 'Not yours to respond to');
    const canActNow = driverRequest.status === 'pending'
      || (driverRequest.status === 'awaiting_confirmation' && driverRequest.pending_confirmation_by === 'client');
    if (!canActNow) return errorResponse(res, 400, `Request is not awaiting your response (${driverRequest.status})`);

    const updated = await DriverRequestModel.respondentDecline(driverRequest.id);
    if (!updated) return errorResponse(res, 400, 'Request is already actioned');

    // Broker-assign origin: the broker picked this driver, not the client — so the broker
    // needs to try someone else from their fleet, not the client "picking another truck"
    // (they never picked a truck in this flow to begin with). Same reasoning covers the
    // admin-assign origin — the truck's owning broker still finds out their driver declined.
    const notifyUserId = isDirectAssignment(driverRequest) ? driverRequest.broker_id : driverRequest.client_id;
    if (isDirectAssignment(driverRequest)) {
      await NotificationModel.create({
        userId: driverRequest.broker_id,
        title: 'Driver Declined Assignment',
        message: `The driver declined the assignment for booking ${driverRequest.booking_number}. Assign a different driver from your fleet.`,
        type: 'booking',
        meta: { booking_id: driverRequest.booking_id, driver_request_id: driverRequest.id },
      });
      // Admin specifically gets their own notification too — they're the one who'll need to
      // pick a different driver (or let the broker), not just the fleet's owning broker.
      if (driverRequest.admin_assigned_by) {
        await NotificationModel.create({
          userId: driverRequest.admin_assigned_by,
          title: 'Driver Declined Your Assignment',
          message: `${driverRequest.driver_name || 'The driver'} declined the booking ${driverRequest.booking_number} you assigned them. Pick a different driver.`,
          type: 'booking',
          meta: { booking_id: driverRequest.booking_id, driver_request_id: driverRequest.id },
        });
      }
    } else {
      await NotificationModel.create({
        userId: driverRequest.client_id,
        title: 'Driver Unavailable',
        message: `This truck's driver declined your request for booking ${driverRequest.booking_number}. Pick another truck to try again.`,
        type: 'booking',
        meta: { booking_id: driverRequest.booking_id, driver_request_id: driverRequest.id },
      });
    }

    const fresh = await DriverRequestModel.findById(driverRequest.id);
    emitDriverRequestUpdate(notifyUserId, fresh);

    return successResponse(res, 200, 'Declined', { request: projectDriverRequest(fresh) });
  } catch (err) {
    next(err);
  }
};

// ─── PATCH /api/driver-requests/:id/counter ───────────────────────────────────
const counterDriverRequest = async (req, res, next) => {
  try {
    const { amount, note } = req.body;
    const driverRequest = await DriverRequestModel.findById(req.params.id);
    if (!driverRequest) return errorResponse(res, 404, 'Driver request not found');
    if (!assertCanRespond(driverRequest, req.user)) return errorResponse(res, 403, 'Not yours to respond to');
    // No-negotiation origin (broker-assign or admin-assign, confirmed design) — the price was
    // already fixed before this driver was ever offered it; this is a plain accept/decline.
    if (isDirectAssignment(driverRequest)) {
      return errorResponse(res, 409, driverRequest.admin_assigned_by
        ? 'This booking was assigned directly by admin — accept or decline, no counter-offers.'
        : 'This job was already agreed with the broker — accept or decline, no counter-offers.');
    }
    if (driverRequest.status !== 'pending') return errorResponse(res, 400, `Request is not awaiting your response (${driverRequest.status})`);

    const updated = await DriverRequestModel.respondentCounter(driverRequest.id, { amount, note, actor: req.user.role });
    if (!updated) return errorResponse(res, 400, 'Request is already actioned');

    await NotificationModel.create({
      userId: driverRequest.client_id,
      title: 'New Counter-Offer',
      message: `${req.user.role === 'broker' ? 'The broker' : 'The driver'} countered with ₹${amount} for booking ${driverRequest.booking_number}.`,
      type: 'booking',
      meta: { booking_id: driverRequest.booking_id, driver_request_id: driverRequest.id },
    });

    const fresh = await DriverRequestModel.findById(driverRequest.id);
    emitDriverRequestUpdate(driverRequest.client_id, fresh);

    return successResponse(res, 200, 'Counter-offer sent', { request: projectDriverRequest(fresh) });
  } catch (err) {
    next(err);
  }
};

// ─── PATCH /api/driver-requests/:id/client-accept ─────────────────────────────
// Mutual-confirmation, same dual-purpose CAS pattern as acceptDriverRequest above
// (DriverRequestModel.clientAcceptIfCountered): if the driver/broker hasn't already committed,
// this only commits the client's own side (status -> 'awaiting_confirmation') and does NOT
// finalize anything yet. Only once BOTH sides have accepted does this finalize the whole
// booking in one shot: status -> 'assigned', truck/driver marked on_trip, trip record created —
// mirroring job.controller.js's assignDriver, minus the reassignment branch (this is always a
// first assignment, since a driver request only exists for a still-'pending' booking).
const clientAcceptDriverRequest = async (req, res, next) => {
  try {
    const driverRequest = await DriverRequestModel.findById(req.params.id);
    if (!driverRequest) return errorResponse(res, 404, 'Driver request not found');
    if (driverRequest.client_id !== req.user.id) return errorResponse(res, 403, 'Not your booking');
    // No-negotiation origin (broker-assign or admin-assign) — the price is already fixed and
    // this driver's own accept (see acceptDriverRequest's respondentAcceptDirect) finalizes the
    // trip on its own, no client action needed or possible here.
    if (isDirectAssignment(driverRequest)) {
      return errorResponse(res, 409, 'This request is being handled directly with the driver — no action needed from you.');
    }
    const canActNow = ['pending', 'countered'].includes(driverRequest.status)
      || (driverRequest.status === 'awaiting_confirmation' && driverRequest.pending_confirmation_by === 'respondent');
    if (!canActNow) return errorResponse(res, 400, `Request is not awaiting your response (${driverRequest.status})`);

    const claimed = await DriverRequestModel.clientAcceptIfCountered(driverRequest.id);
    if (!claimed) return errorResponse(res, 400, 'Request is already actioned');

    if (claimed.status === 'awaiting_confirmation') {
      // First mover — nothing is finalized yet. Notify the driver/broker that it's their turn.
      await NotificationModel.create({
        userId: driverRequest.driver_id,
        title: 'Client Accepted — Please Confirm',
        message: `The client accepted at ₹${claimed.amount} for booking ${driverRequest.booking_number}. Confirm to finalize.`,
        type: 'booking',
        meta: { booking_id: driverRequest.booking_id, driver_request_id: driverRequest.id },
      });
      const fresh = await DriverRequestModel.findById(driverRequest.id);
      emitDriverRequestUpdate(driverRequest.driver_id, fresh);
      emitDriverRequestUpdate(driverRequest.broker_id, fresh);
      logger.info(`Driver request ${driverRequest.id} accepted by client ${req.user.id} — awaiting driver confirmation`);
      return successResponse(res, 200, 'Accepted — waiting for the driver to confirm', { request: projectDriverRequest(fresh) });
    }

    const result = await finalizeDriverRequest(claimed, claimed.amount);
    if (!result) {
      // Booking moved on some other way (e.g. the broker-broadcast flow won it first) —
      // undo the accept so this request doesn't sit in a false 'accepted' state. Must CAS
      // from 'accepted' (rollbackAccepted), not 'pending' — the row is already 'accepted' here.
      await DriverRequestModel.rollbackAccepted(driverRequest.id).catch(() => {});
      return errorResponse(res, 409, 'This booking is no longer available');
    }
    const { booking, trip } = result;

    await NotificationModel.create({
      userId: driverRequest.driver_id,
      title: 'Trip Confirmed',
      message: `Booking confirmed at ₹${claimed.amount}: ${booking.pickup_location} -> ${booking.drop_location}`,
      type: 'booking',
      meta: { booking_id: booking.id, trip_id: trip.id },
    });
    await NotificationModel.create({
      userId: driverRequest.broker_id,
      title: 'Trip Confirmed',
      message: `Your driver's trip was confirmed by the client at ₹${claimed.amount} (booking ${booking.booking_number}).`,
      type: 'booking',
      meta: { booking_id: booking.id, trip_id: trip.id },
    });

    await AuditLogModel.log({
      userId: req.user.id,
      action: 'DRIVER_REQUEST_CLIENT_ACCEPTED',
      entity: 'driver_requests',
      entityId: driverRequest.id,
      meta: { booking_id: booking.id, amount: claimed.amount, trip_id: trip.id },
      ipAddress: req.ip,
    });

    const fresh = await DriverRequestModel.findById(driverRequest.id);
    emitDriverRequestUpdate(driverRequest.driver_id, fresh);
    emitDriverRequestUpdate(driverRequest.broker_id, fresh);

    logger.info(`Driver request ${driverRequest.id} confirmed by client ${req.user.id} — trip ${trip.id} created`);
    return successResponse(res, 200, 'Booking confirmed', { request: projectDriverRequest(fresh) });
  } catch (err) {
    next(err);
  }
};

// ─── PATCH /api/driver-requests/:id/client-reject ─────────────────────────────
// Booking itself is untouched (still 'pending') — the client is expected to go back to
// GET /api/vehicles/trucks/nearby and request a different truck.
const clientRejectDriverRequest = async (req, res, next) => {
  try {
    const driverRequest = await DriverRequestModel.findById(req.params.id);
    if (!driverRequest) return errorResponse(res, 404, 'Driver request not found');
    if (driverRequest.client_id !== req.user.id) return errorResponse(res, 403, 'Not your booking');
    if (isDirectAssignment(driverRequest)) {
      return errorResponse(res, 409, 'This request is being handled directly with the driver — no action needed from you.');
    }

    const updated = await DriverRequestModel.clientRejectIfCountered(driverRequest.id);
    if (!updated) return errorResponse(res, 400, 'Request is not awaiting your response');

    const notifyUserId = driverRequest.driver_timeout_at ? driverRequest.broker_id : driverRequest.driver_id;
    await NotificationModel.create({
      userId: notifyUserId,
      title: 'Offer Declined',
      message: `The client declined the ₹${driverRequest.amount} offer for booking ${driverRequest.booking_number}.`,
      type: 'booking',
      meta: { booking_id: driverRequest.booking_id },
    });

    const fresh = await DriverRequestModel.findById(driverRequest.id);
    emitDriverRequestUpdate(notifyUserId, fresh);

    return successResponse(res, 200, 'Declined', { request: projectDriverRequest(fresh) });
  } catch (err) {
    next(err);
  }
};

// ─── PATCH /api/driver-requests/:id/client-counter ────────────────────────────
const clientCounterDriverRequest = async (req, res, next) => {
  try {
    const { amount, note } = req.body;
    const driverRequest = await DriverRequestModel.findById(req.params.id);
    if (!driverRequest) return errorResponse(res, 404, 'Driver request not found');
    if (driverRequest.client_id !== req.user.id) return errorResponse(res, 403, 'Not your booking');
    if (isDirectAssignment(driverRequest)) {
      return errorResponse(res, 409, 'This request is being handled directly with the driver — no action needed from you.');
    }
    if (!['pending', 'countered'].includes(driverRequest.status)) return errorResponse(res, 400, `Request is not open for negotiation (${driverRequest.status})`);

    const updated = await DriverRequestModel.clientCounter(driverRequest.id, { amount, note });
    if (!updated) return errorResponse(res, 400, 'Request is already actioned');

    // Countering resets driver_timeout_at to null (a fresh turn) — always notify the driver
    // first even if the broker had taken over, since the driver gets a fresh window.
    await NotificationModel.create({
      userId: driverRequest.driver_id,
      title: 'New Counter-Offer',
      message: `The client countered with ₹${amount} for booking ${driverRequest.booking_number}.`,
      type: 'booking',
      meta: { booking_id: driverRequest.booking_id },
    });

    const fresh = await DriverRequestModel.findById(driverRequest.id);
    emitDriverRequestUpdate(driverRequest.driver_id, fresh);

    return successResponse(res, 200, 'Counter-offer sent', { request: projectDriverRequest(fresh) });
  } catch (err) {
    next(err);
  }
};

// ─── GET /api/driver-requests ─────────────────────────────────────────────────
// Driver -> requests addressed to them. Broker -> requests their driver timed out on
// (nothing to act on until then, so no point showing the rest of their fleet's inbox).
const listDriverRequests = async (req, res, next) => {
  try {
    const { page = 1, limit = 10 } = req.query;
    const opts = { page: parseInt(page), limit: Math.min(parseInt(limit), 100) };

    const result = req.user.role === 'broker'
      ? await DriverRequestModel.findTimedOutByBroker(req.user.id, opts)
      : await DriverRequestModel.findByDriver(req.user.id, opts);

    return successResponse(res, 200, 'Driver requests fetched', { ...result, requests: result.requests.map(projectDriverRequest) });
  } catch (err) {
    next(err);
  }
};

// ─── GET /api/driver-requests/:id ─────────────────────────────────────────────
const getDriverRequest = async (req, res, next) => {
  try {
    const driverRequest = await DriverRequestModel.findById(req.params.id);
    if (!driverRequest) return errorResponse(res, 404, 'Driver request not found');

    const canView = req.user.role === 'admin'
      || driverRequest.client_id === req.user.id
      || driverRequest.driver_id === req.user.id
      || driverRequest.broker_id === req.user.id;
    if (!canView) return errorResponse(res, 403, 'You do not have access to this request');

    return successResponse(res, 200, 'Driver request fetched', { request: projectDriverRequest(driverRequest) });
  } catch (err) {
    next(err);
  }
};

// ─── GET /api/driver-requests/booking/:bookingId ──────────────────────────────
// Lets a client discover a driver_request they didn't create themselves — the broker-assign
// origin (job_request_id set) is created by the broker via job.controller.js's assignDriver,
// so the client has no id to look it up by otherwise (unlike the direct client-pick origin,
// where the client already has the id from their own POST /request-truck response).
const getDriverRequestForBooking = async (req, res, next) => {
  try {
    const requests = await DriverRequestModel.findByBookingId(req.params.bookingId);
    const driverRequest = requests[0] || null;
    if (!driverRequest) return errorResponse(res, 404, 'No driver request found for this booking');

    const canView = req.user.role === 'admin'
      || driverRequest.client_id === req.user.id
      || driverRequest.driver_id === req.user.id
      || driverRequest.broker_id === req.user.id;
    if (!canView) return errorResponse(res, 403, 'You do not have access to this booking');

    return successResponse(res, 200, 'Driver request fetched', { request: projectDriverRequest(driverRequest) });
  } catch (err) {
    next(err);
  }
};

module.exports = {
  acceptDriverRequest, declineDriverRequest, counterDriverRequest,
  clientAcceptDriverRequest, clientRejectDriverRequest, clientCounterDriverRequest,
  listDriverRequests, getDriverRequest, getDriverRequestForBooking,
  projectDriverRequest, emitDriverRequestUpdate, emitDriverRequestCreated,
  MAX_COUNTERS_PER_SIDE, countClientCounters, countRespondentCounters,
  notifyWhatsappDriverAssigned,
};
