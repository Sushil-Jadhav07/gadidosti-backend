const pool = require('../config/db');
const TripModel = require('../models/trip.model');
const BookingModel = require('../models/booking.model');
const PricingModel = require('../models/pricing.model');
const DriverProfileModel = require('../models/driverProfile.model');
const TruckModel = require('../models/truck.model');
const SettlementModel = require('../models/settlement.model');
const UserModel = require('../models/user.model');
const WalletModel = require('../models/wallet.model');
const TripIncidentModel = require('../models/tripIncident.model');
const MechanicRequestModel = require('../models/mechanicRequest.model');
const TripPodPhotoModel = require('../models/tripPodPhoto.model');
const AdminSettingsModel = require('../models/adminSettings.model');
const { generateAndEmailBilty } = require('./bilty.controller');
const AuditLogModel = require('../models/auditLog.model');
const NotificationModel = require('../models/notification.model');
const { successResponse, errorResponse } = require('../utils/response');
const logger = require('../utils/logger');
const { getStorageProvider } = require('../providers/storage');
const { toAbsoluteUrl } = require('../utils/fileUrl');
const { haversineKm, AVERAGE_SPEED_KMPH } = require('../utils/geo');
const { getIO } = require('../realtime/socket');

const RazorpayPaymentProvider = require('../providers/payment/RazorpayPaymentProvider');
const { getWhatsappProvider } = require('../providers/whatsapp');

const storageProvider = getStorageProvider();
const STATUS_STEPS = ['pending', 'confirmed', 'assigned', 'en_route_pickup', 'picked_up', 'in_transit', 'delivered', 'completed'];

// Commission is the platform's own cut of a driver/broker's earnings — independent of the
// client-facing service charge already netted out of settlements.net_earnings. A person's own
// override (users.commission_rate) wins if set; otherwise the admin-wide default
// (admin_settings.commission_rate, same field the Settings page's "Commission" tab already
// edits) applies.
const resolveCommissionRate = async (userId) => {
  const override = await UserModel.getCommissionRate(userId);
  if (override != null) return Number(override);
  const settings = await AdminSettingsModel.get();
  return Number(settings?.commission_rate ?? 0);
};

// Credits a driver/broker's earnings wallet for one completed trip — net_earnings (the
// settlement's own amount-minus-service-charge figure) further reduced by their commission rate.
// Both roles can be credited independently off the same net_earnings, mirroring how the existing
// broker/driver Earnings screens already each display the full net_earnings as their own (see
// the research behind this feature — not something this change invents).
const creditEarningsWallet = async ({ userId, netEarnings, bookingId }) => {
  if (!userId || !(netEarnings > 0)) return;
  const commissionRate = await resolveCommissionRate(userId);
  const payout = Math.round(netEarnings * (1 - commissionRate / 100) * 100) / 100;
  if (payout <= 0) return;
  await WalletModel.credit(userId, payout, { type: 'earning', referenceBookingId: bookingId });
};

// How close the truck's last-reported GPS position must be to the pickup/drop point before a
// driver (not broker/admin, who may need to override manually) is allowed to mark it picked
// up / delivered.
const PICKUP_PROXIMITY_KM = 0.8;

// Notifies the broker on every trip status change so they don't have to poll — mirrors the
// MECHANIC_STATUS_MESSAGES pattern below. Keyed by the same `status` value the driver app sends.
const BROKER_STATUS_MESSAGES = {
  en_route_pickup: (t) => `Your driver is en route to pickup for ${t.booking_number || 'a booking'}.`,
  picked_up: (t) => `Your driver picked up the shipment for ${t.booking_number || 'a booking'}.`,
  in_transit: (t) => `Your driver is now in transit for ${t.booking_number || 'a booking'}.`,
  delivered: (t) => `Your driver marked ${t.booking_number || 'a booking'} as delivered.`,
  completed: (t) => `Trip ${t.booking_number || ''} has been completed.`,
  cancelled: (t) => `Trip ${t.booking_number || 'a booking'} was cancelled.`,
};

// The client-facing counterpart to BROKER_STATUS_MESSAGES above — but only sent for a
// source='whatsapp' booking (trip.booking_source, joined in trip.model.js's SELECT_WITH_JOINS),
// since an app customer already gets this via push/the in-app tracker and has no 24h messaging-
// window concern the way a WhatsApp send does. 'completed' is handled separately, in the
// isNewCompletion branch below, where the final payment-status context is already computed.
// One concrete template per status (not one shared template with an open free-text variable) —
// Meta's review flags a template whose entire body is "insert any text here" as high-risk for
// smuggling marketing content under a Utility label, rejected regardless of wording.
// 'delivered' is deliberately left out: the approved wa_status_delivered template's body text is
// actually the cancellation message ("...has been cancelled...") — a content mixup on the Meta
// side, not a code bug. Do not re-add it until that template's text is corrected and re-approved.
// 'cancelled' is also handled separately below (wa_booking_cancelled takes 2 parameters, not the
// single booking_number every other status template here takes).
const WHATSAPP_STATUS_TEMPLATES = {
  picked_up: 'wa_status_picked_up',
  in_transit: 'wa_status_in_transit',
};

// Fire-and-forget — never let a WhatsApp/Meta hiccup block the status-update response a driver's
// app is waiting on. Every one of these templates takes only {{1}}=booking_number.
const sendWhatsappStatusUpdate = (trip, templateName) => {
  if (!trip.client_phone) return;
  getWhatsappProvider().sendTemplate({
    to: trip.client_phone,
    templateName,
    components: [{ type: 'body', parameters: [
      { type: 'text', text: trip.booking_number || '' },
    ] }],
  }).catch((err) => logger.error(`WhatsApp status update failed for trip ${trip.id}: ${err.message}`));
};

// A trip is "active" (still underway, incident-reportable) once it's past creation
// but before it's wrapped up one way or another.
const ACTIVE_TRIP_STATUSES = ['confirmed', 'en_route_pickup', 'picked_up', 'in_transit'];

// Subset of the booking status stepper that applies once a trip exists.
const TRIP_STEPS = ['confirmed', 'en_route_pickup', 'picked_up', 'in_transit', 'delivered', 'completed'];

// Called once, the instant a trip transitions into 'delivered' — computes the inter-city
// halting overage (if any) using the same tier table PricingModel.estimate already surfaces
// informationally at quote time, and bumps the booking's amount by the overage so every
// existing amountToCollect/collectPayment/invoice code path picks it up automatically with no
// further changes. No-ops (silently) for intra-city bookings, short trips, or a missing
// started_at — none of those should ever produce a charge.
const applyHaltingCharge = async (trip) => {
  if (trip.transport_type !== 'inter' || !trip.started_at) return;

  const tier = PricingModel.getHaltingTier(trip.distance);
  if (!tier) return;

  const elapsedHours = (Date.now() - new Date(trip.started_at).getTime()) / 3600000;
  const overageHours = Math.round(Math.max(0, elapsedHours - tier.graceHours) * 100) / 100;
  if (overageHours <= 0) return;

  const configRow = await PricingModel.getConfig();
  const rate = PricingModel.getHaltingRate(configRow?.config, trip.truck_category);
  if (rate <= 0) return;

  const haltingCharge = Math.round(overageHours * rate * 100) / 100;
  await TripModel.setHaltingCharge(trip.id, { hours: overageHours, charge: haltingCharge });
  // A booking that was already fully paid up front (online, before the trip even started) has
  // no way to collect this after-the-fact overage — collectPayment only ever activates for
  // 'pending'/'partial'. Downgrade 'paid' -> 'partial' so the driver's Payments step re-opens
  // for just the new outstanding balance (the halting charge itself, since the rest was already
  // paid) instead of the charge silently going uncollected.
  await BookingModel.update(trip.booking_id, {
    amount: Number(trip.booking_amount || 0) + haltingCharge,
    payment_status: trip.booking_payment_status === 'paid' ? 'partial' : undefined,
  });

  if (trip.client_id) {
    await NotificationModel.create({
      userId: trip.client_id,
      title: 'Halting Charges Applied',
      message: `Your trip ${trip.booking_number || ''} exceeded the free halting window by ${overageHours.toFixed(1)}h — a halting charge of ₹${haltingCharge} has been added to your bill.`,
      type: 'payment',
      meta: { trip_id: trip.id, booking_id: trip.booking_id, halting_hours: overageHours, halting_charge: haltingCharge },
    });
  }
  logger.info(`Halting charge applied: trip ${trip.id} — ${overageHours}h overage x ₹${rate}/h = ₹${haltingCharge}`);
};

// Also called once, the instant a trip transitions into 'delivered' — a distinct charge from
// the halting one above: this measures the WHOLE door-to-door journey against its distance-
// tiered expected delivery time (trip.expected_delivery_hours, fixed at trip creation — see
// driverRequest.controller.js's finalizeDriverRequest — so it stays stable even if the admin
// later retunes the SLA tiers), not time spent stopped mid-trip. Applies to every transport
// type/distance (unlike halting, which only applies inter-city above 200km) — confirmed design
// reuses the same per-truck-category waitingCharge rate for the overage amount.
const applySlaOverageCharge = async (trip) => {
  if (!trip.started_at || trip.expected_delivery_hours == null) return;

  const elapsedHours = (Date.now() - new Date(trip.started_at).getTime()) / 3600000;
  const overageHours = Math.round(Math.max(0, elapsedHours - Number(trip.expected_delivery_hours)) * 100) / 100;
  if (overageHours <= 0) return;

  const configRow = await PricingModel.getConfig();
  const rate = PricingModel.getHaltingRate(configRow?.config, trip.truck_category);
  if (rate <= 0) return;

  const slaCharge = Math.round(overageHours * rate * 100) / 100;
  await TripModel.setSlaOverageCharge(trip.id, { hours: overageHours, charge: slaCharge });
  // Same reasoning as applyHaltingCharge's own downgrade — refetch trip.booking_amount fresh
  // via the caller's re-fetch below rather than trusting a value that may already reflect a
  // halting charge just applied moments earlier in the same request.
  const booking = await BookingModel.findById(trip.booking_id);
  await BookingModel.update(trip.booking_id, {
    amount: Number(booking.amount || 0) + slaCharge,
    payment_status: booking.payment_status === 'paid' ? 'partial' : undefined,
  });

  if (trip.client_id) {
    await NotificationModel.create({
      userId: trip.client_id,
      title: 'Delivery Delay Charge Applied',
      message: `Your trip ${trip.booking_number || ''} exceeded its expected delivery time by ${overageHours.toFixed(1)}h — a delay charge of ₹${slaCharge} has been added to your bill.`,
      type: 'payment',
      meta: { trip_id: trip.id, booking_id: trip.booking_id, sla_overage_hours: overageHours, sla_overage_charge: slaCharge },
    });
  }
  logger.info(`SLA overage charge applied: trip ${trip.id} — ${overageHours}h overage x ₹${rate}/h = ₹${slaCharge}`);
};

// Straight-line remaining distance/ETA from the truck's last-reported position to wherever
// it's headed next — the pickup point while still "en_route_pickup", the drop point once
// "picked_up"/"in_transit". Same haversineKm + AVERAGE_SPEED_KMPH approach already used by
// booking.controller.js's trackBooking, just computed once here so every trip endpoint
// (list/detail/active/upcoming) gets it for free instead of each caller recomputing it.
const computeRemaining = (row) => {
  const targetLat = row.status === 'en_route_pickup' ? row.pickup_lat
    : ['picked_up', 'in_transit'].includes(row.status) ? row.drop_lat
    : null;
  const targetLng = row.status === 'en_route_pickup' ? row.pickup_lng
    : ['picked_up', 'in_transit'].includes(row.status) ? row.drop_lng
    : null;
  if (targetLat == null || targetLng == null || row.current_lat == null || row.current_lng == null) {
    return { distanceRemainingKm: null, etaMinutes: null };
  }
  const distanceRemainingKm = haversineKm(Number(row.current_lat), Number(row.current_lng), Number(targetLat), Number(targetLng));
  return {
    distanceRemainingKm: Math.round(distanceRemainingKm * 100) / 100,
    etaMinutes: Math.round((distanceRemainingKm / AVERAGE_SPEED_KMPH) * 60),
  };
};

const projectTrip = async (row, timeline) => {
  const podPhotos = await TripPodPhotoModel.findByTrip(row.id);
  const { distanceRemainingKm, etaMinutes } = computeRemaining(row);
  // Platform-wide, not booking-specific — same one row every trip reads, so an extra query
  // here is cheap and keeps this function self-contained (same reasoning as podPhotos above).
  const settings = await AdminSettingsModel.get();
  // The free-halting-window info a live timer needs (see the driver/client "halting timer" UI)
  // — null when this trip isn't halting-eligible at all (intra-city, or inter-city at/under the
  // 200km base threshold). Purely a function of distance/truck category, both fixed on the
  // trip already, so this is computed fresh on every read rather than frozen at creation —
  // safe either way since neither ever changes after the trip exists. The ACTUAL overage/charge
  // (haltingHours/haltingCharge below) only gets computed once, at delivery — this is the
  // "how much of the free window is left / already used" figure a live countdown needs *before*
  // that happens.
  const haltingConfigRow = row.transport_type === 'inter' ? await PricingModel.getConfig() : null;
  const haltingTier = haltingConfigRow ? PricingModel.getHaltingTier(row.distance) : null;
  return {
  id: row.id,
  bookingId: row.booking_id,
  bookingNumber: row.booking_number,
  // Null until either the client supplies one at booking time or the driver supplies one at
  // pickup (see updateTripStatus) — the driver app uses this to decide whether its Confirm
  // Pickup modal needs its own E-Way Bill input, or can skip straight to the pickup code.
  ewayBillNumber: row.eway_bill_number || null,
  status: row.status,
  // Driver-toggled overlay, independent of `status` above — see toggleMaintenance. Apps show
  // this as an additional banner/badge alongside the real status, never in place of it.
  underMaintenance: row.under_maintenance || false,
  maintenanceSince: row.maintenance_since || null,
  broker: row.broker_name || null,
  brokerPhone: row.broker_phone || null,
  driverId: row.driver_id,
  driverName: row.driver_name || null,
  driverPhone: row.driver_phone || null,
  clientName: row.client_name,
  clientPhone: row.client_phone,
  truckId: row.truck_id,
  truckReg: row.truck_reg || null,
  pickup: {
    location: row.pickup_address,
    address: row.pickup_address,
    contactPerson: row.pickup_contact_person,
    contactPhone: row.pickup_contact_phone,
    time: row.pickup_time,
    lat: row.pickup_lat,
    lng: row.pickup_lng,
  },
  drop: {
    location: row.drop_address,
    address: row.drop_address,
    contactPerson: row.drop_contact_person,
    contactPhone: row.drop_contact_phone,
    time: row.drop_time,
    lat: row.drop_lat,
    lng: row.drop_lng,
  },
  distance: row.distance,
  estimatedTime: row.estimated_time,
  // Ordered pickup -> loading -> unloading -> drop sequence (see driverRequest.controller.js's
  // finalizeDriverRequest). Just [pickup, drop] for every trip with no extra stops — the
  // driver app only renders the checklist when a 'loading'/'unloading' entry is present.
  stops: row.stops || [],
  cargo: {
    material: row.cargo_material,
    weight: row.cargo_weight,
    quantity: row.cargo_quantity,
    specialInstructions: row.cargo_special_instructions,
    value: row.cargo_value,
  },
  earnings: row.earnings,
  startedAt: row.started_at,
  deliveredAt: row.delivered_at,
  // Total delivery duration once both endpoints of the trip are known — null while still
  // in progress (delivered_at not set yet) or if the trip somehow never got a started_at.
  timeTakenMinutes: row.started_at && row.delivered_at
    ? Math.round((new Date(row.delivered_at) - new Date(row.started_at)) / 60000)
    : null,
  currentLocation: { lat: row.current_lat, lng: row.current_lng },
  // null unless there's both a live position and a meaningful destination for this trip's
  // current phase (en_route_pickup -> pickup point, picked_up/in_transit -> drop point).
  distanceRemainingKm,
  etaMinutes,
  podUrl: row.pod_url,
  podPhotos: podPhotos.map((p) => p.url),
  podMedia: podPhotos.map((p) => ({ url: p.url, type: p.media_type })),
  podMinRequired: TripPodPhotoModel.MIN_UPLOADS_PER_TRIP,
  podStatus: row.pod_status || 'not_submitted',
  podRejectionReason: row.pod_rejection_reason || null,
  // Drives the driver app's delivery-completion flow: whether the Payments step is needed
  // at all (paymentStatus — now 'pending' OR 'partial', not just 'pending', since a >5k
  // booking may have had only a 20% advance paid upfront), and what to show on it
  // (amountToCollect — the true REMAINING balance, not the full booking amount, so a booking
  // that already had its advance paid doesn't ask the driver to collect the whole thing again).
  paymentStatus: row.booking_payment_status,
  amountToCollect: row.booking_amount != null
    ? Number(row.booking_amount) - Number(row.booking_amount_paid || 0)
    : null,
  // The driver's own saved UPI ID (see vehicle.controller.js's updateMyUpiId) — the Payments
  // step generates a fresh UPI QR from this + amountToCollect, so it's never stale/wrong the
  // way a manually-uploaded static QR image (no encoded amount) used to be. Null until the
  // driver's saved one in their profile.
  driverUpiId: row.driver_upi_id || null,
  // Brought back deliberately, as an ADDITIONAL option alongside (not a replacement for) the
  // generated UPI-intent QR above — some drivers' bank apps don't scan the intent format
  // cleanly, or they just prefer their own app's code. Same caveat as before it was removed: no
  // amount is encoded in an uploaded static image, unlike the generated one.
  driverQrCodeUrl: row.driver_qr_code_url || null,
  // The platform-wide Company UPI (admin-set) — an alternative to the driver's own personal
  // one above. Whether the driver shows this or their personal QR for a given collection is
  // entirely their own choice on the Payments step (see DeliveryCompletionFlow.jsx); this just
  // makes the option available when the admin has configured one.
  companyUpiId: settings?.company_upi_id || null,
  companyUpiName: settings?.company_upi_name || 'GadiDost Logistics',
  // Whether the driver's Payments step should offer the Razorpay-verified QR option at all
  // (see POST .../collect-payment/qr) — true only when the active gateway can actually create
  // one. The raw Personal/Company UPI QR above stays available either way as the free fallback.
  razorpayQrAvailable: process.env.PAYMENT_PROVIDER === 'razorpay',
  razorpayQrCodeId: row.razorpay_qr_code_id || null,
  razorpayQrImageUrl: row.razorpay_qr_image_url || null,
  razorpayQrStatus: row.razorpay_qr_status || null,
  // Overage past the distance-tiered free halting window, already folded into amountToCollect
  // above (booking.amount is bumped by this same charge the moment it's computed — see
  // applyHaltingCharge). Kept here as a breakdown so the driver/client can see it was applied
  // and why, not just a bigger total.
  haltingHours: row.halting_hours != null ? Number(row.halting_hours) : 0,
  haltingCharge: row.halting_charge != null ? Number(row.halting_charge) : 0,
  // Free-halting-window info for a live timer, BEFORE delivery — see the comment above
  // haltingConfigRow/haltingTier. null when this trip was never halting-eligible at all. Pair
  // this with startedAt below: deadline = startedAt + haltingGraceHours. Once genuinely past
  // that deadline while still in progress, the client/driver apps can show a live-accruing
  // "already over by Xh, ~₹Y and counting" using haltingRatePerHour — the real, final
  // haltingHours/haltingCharge above only get written once, at actual delivery.
  haltingGraceHours: haltingTier ? haltingTier.graceHours : null,
  haltingRatePerHour: haltingTier ? PricingModel.getHaltingRate(haltingConfigRow?.config, row.truck_category) : null,
  // The whole-journey delivery SLA — distinct from halting above (time spent stopped
  // mid-trip). Fixed at trip creation time (see finalizeDriverRequest), so it stays stable even
  // if the admin later retunes the tiers.
  expectedDeliveryHours: row.expected_delivery_hours != null ? Number(row.expected_delivery_hours) : null,
  slaOverageHours: row.sla_overage_hours != null ? Number(row.sla_overage_hours) : 0,
  slaOverageCharge: row.sla_overage_charge != null ? Number(row.sla_overage_charge) : 0,
  isExpress: row.booking_is_express || false,
  timeline: timeline.map((t) => ({ step: t.step, done: t.done, time: t.occurred_at })),
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  };
};

// Live push the instant a trip's status changes — client, broker, and driver all get it, so
// none of their screens need a reload/re-poll to reflect "picked up"/"in transit"/etc. Mirrors
// the emitDriverRequestUpdate/emitJobRequestUpdate pattern already used for negotiation and
// payment events; this was the one remaining poll-only gap (see DRIVER_TRIP_FLOW_GUIDE.md §6,
// written before this existed — now out of date on that point).
const emitTripStatusUpdate = async (row, timeline) => {
  const io = getIO();
  if (!io) return;
  const payload = await projectTrip(row, timeline);
  for (const userId of [row.client_id, row.broker_id, row.driver_id]) {
    if (userId) io.to(`user:${userId}`).emit('trip-status-updated', payload);
  }
  // Every admin socket auto-joins 'admins' (see socket.js) — lets the admin dashboard's booking
  // detail view update live too, without needing to know in advance which booking it's watching.
  io.to('admins').emit('trip-status-updated', payload);
};

const assertCanView = (trip, user) => {
  if (user.role === 'admin') return true;
  if (user.role === 'broker') return trip.broker_id === user.id;
  if (user.role === 'driver') return trip.driver_id === user.id;
  return false;
};

// Incidents are visible to a wider audience than the full trip record (which includes
// broker/driver-sensitive fields like earnings and phone numbers) — the client who owns
// the booking can see incidents on their own trip, but not the full trip via GET /api/trips/:id.
const assertCanViewIncidents = (trip, user) => {
  if (assertCanView(trip, user)) return true;
  if (user.role === 'client') return trip.client_id === user.id;
  return false;
};

const projectMechanicRequest = (row) => (row.mechanic_request_id ? {
  id: row.mechanic_request_id,
  status: row.mechanic_status,
  mechanicName: row.mechanic_name,
  mechanicPhone: row.mechanic_phone,
  notes: row.mechanic_notes,
  updatedAt: row.mechanic_updated_at,
} : null);

const projectIncident = (row) => ({
  id: row.id,
  tripId: row.trip_id,
  driverId: row.driver_id,
  reason: row.reason,
  notes: row.notes,
  status: row.status,
  reportedAt: row.reported_at,
  resolvedAt: row.resolved_at,
  resolution: row.resolution,
  // Only populated for reason='breakdown' — the mechanic dispatch/assignment sub-workflow.
  mechanicRequest: projectMechanicRequest(row),
});

const listTrips = async (req, res, next) => {
  try {
    const { status, truckId, driverId, page = 1, limit = 10 } = req.query;
    const result = await TripModel.findAll({
      role: req.user.role,
      userId: req.user.id,
      status,
      // Broker/admin only — narrows down to one truck's/driver's trip history (e.g. the
      // Trucks/Drivers fleet detail views). Ignored for a driver's own list since their
      // role-scoping (tr.driver_id = them) already fixes it to themselves.
      truckId: req.user.role !== 'driver' ? truckId : undefined,
      driverId: req.user.role !== 'driver' ? driverId : undefined,
      page: parseInt(page, 10),
      limit: Math.min(parseInt(limit, 10), 100),
    });

    const trips = await Promise.all(result.trips.map(async (row) => {
      const timeline = await TripModel.getTimeline(row.id);
      return await projectTrip(row, timeline);
    }));

    return successResponse(res, 200, 'Trips fetched', { ...result, trips });
  } catch (err) {
    next(err);
  }
};

// ─── GET /api/trips/active ────────────────────────────────────────────────────
const getActiveTrip = async (req, res, next) => {
  try {
    // trips (plural) is the real shape now — a driver can have more than one simultaneously
    // active trip (part-load: a second booking sharing the same truck/driver after a Part Truck
    // match, see TruckModel.findPartTruckCandidates). trip (singular, the first one) is kept
    // alongside it so existing callers that only ever read `data.trip` keep working unmodified;
    // new/updated screens should read `data.trips` instead.
    const trips = await TripModel.findActiveTripsByDriver(req.user.id);
    if (!trips.length) return successResponse(res, 200, 'No active trip', { trip: null, trips: [] });

    const projected = await Promise.all(trips.map(async (trip) => {
      const timeline = await TripModel.getTimeline(trip.id);
      return projectTrip(trip, timeline);
    }));
    return successResponse(res, 200, 'Active trip fetched', { trip: projected[0], trips: projected });
  } catch (err) {
    next(err);
  }
};

// ─── GET /api/trips/upcoming ───────────────────────────────────────────────────
// The driver's next assigned trip that hasn't started yet (status still 'confirmed').
// Distinct from /trips/active, which only ever returns one in-progress trip at a time —
// this lets the UI show "what's next" without it duplicating the active trip card.
const getUpcomingTrip = async (req, res, next) => {
  try {
    const active = await TripModel.findActiveByDriver(req.user.id);
    const trip = await TripModel.findUpcomingByDriver(req.user.id, active?.id);
    if (!trip) return successResponse(res, 200, 'No upcoming trip', { trip: null });

    const timeline = await TripModel.getTimeline(trip.id);
    return successResponse(res, 200, 'Upcoming trip fetched', { trip: await projectTrip(trip, timeline) });
  } catch (err) {
    next(err);
  }
};

// ─── GET /api/trips/dashboard-summary ──────────────────────────────────────────
// Backs the driver dashboard's stat cards (Home.jsx). Used to be computed client-side from
// GET /api/analytics/broker's tripHistory — but that endpoint returns settlement rows
// (SettlementModel), which have no distance field and only a payout amount/net, not a trip's
// earnings, so "Total Distance"/"Total Earnings" always rendered as 0/Rs 0. This aggregates
// the real trips table instead, same fix TripHistory.jsx already applied for its own list.
const getDriverDashboardSummary = async (req, res, next) => {
  try {
    const row = await TripModel.dashboardSummaryByDriver(req.user.id);

    const pctChange = (curr, prev) => (prev > 0 ? Math.round(((curr - prev) / prev) * 100) : null);
    const current = { trips: Number(row.current_trips), distance: Number(row.current_distance), earnings: Number(row.current_earnings) };
    const previous = { trips: Number(row.previous_trips), distance: Number(row.previous_distance), earnings: Number(row.previous_earnings) };

    return successResponse(res, 200, 'Dashboard summary fetched', {
      trips: Number(row.total_trips),
      distance: Number(row.total_distance),
      earnings: Number(row.total_earnings),
      trend: {
        trips: pctChange(current.trips, previous.trips),
        distance: pctChange(current.distance, previous.distance),
        earnings: pctChange(current.earnings, previous.earnings),
      },
    });
  } catch (err) {
    next(err);
  }
};

// ─── GET /api/trips/:id ───────────────────────────────────────────────────────
const getTrip = async (req, res, next) => {
  try {
    const trip = await TripModel.findById(req.params.id);
    if (!trip) return errorResponse(res, 404, 'Trip not found');
    if (!assertCanView(trip, req.user)) return errorResponse(res, 403, 'You do not have access to this trip');

    const timeline = await TripModel.getTimeline(trip.id);
    return successResponse(res, 200, 'Trip fetched', { trip: await projectTrip(trip, timeline) });
  } catch (err) {
    next(err);
  }
};

// ─── GET /api/trips/booking/:bookingId ────────────────────────────────────────
// Lets a broker's booking-detail page (JobDetail.jsx) find the trip for a booking it only
// knows the booking id for — mirrors GET /api/driver-requests/booking/:bookingId's existing
// "discover the linked record" pattern. 404 (not 200 with trip: null) if no trip exists yet
// (booking still mid-negotiation) — same shape as that endpoint.
const getTripByBooking = async (req, res, next) => {
  try {
    const trip = await TripModel.findByBookingId(req.params.bookingId);
    if (!trip) return errorResponse(res, 404, 'No trip exists yet for this booking');
    if (!assertCanView(trip, req.user)) return errorResponse(res, 403, 'You do not have access to this trip');

    const timeline = await TripModel.getTimeline(trip.id);
    return successResponse(res, 200, 'Trip fetched', { trip: await projectTrip(trip, timeline) });
  } catch (err) {
    next(err);
  }
};

// ─── PATCH /api/trips/:id/status ──────────────────────────────────────────────
const updateTripStatus = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { status, pickup_otp, eway_bill_number } = req.body;

    const trip = await TripModel.findById(id);
    if (!trip) return errorResponse(res, 404, 'Trip not found');
    if (!assertCanView(trip, req.user)) return errorResponse(res, 403, 'You do not have access to this trip');

    // Pickup/delivery must actually happen near the pickup/drop point — only enforced for the
    // driver themselves; broker/admin can still override manually (e.g. bad GPS fix). Uses the
    // truck's last-reported position (trips.current_lat/lng, kept fresh via PATCH .../location).
    if (req.user.role === 'driver' && (status === 'picked_up' || status === 'delivered')) {
      const targetLat = status === 'picked_up' ? trip.pickup_lat : trip.drop_lat;
      const targetLng = status === 'picked_up' ? trip.pickup_lng : trip.drop_lng;
      const hasTruckLocation = trip.current_lat != null && trip.current_lng != null;
      const hasTargetLocation = targetLat != null && targetLng != null;

      if (!hasTruckLocation || !hasTargetLocation) {
        return errorResponse(res, 409, 'Your current location is not available yet — enable location sharing and try again.');
      }

      const distanceKm = haversineKm(Number(trip.current_lat), Number(trip.current_lng), Number(targetLat), Number(targetLng));
      if (distanceKm > PICKUP_PROXIMITY_KM) {
        const pointLabel = status === 'picked_up' ? 'the pickup point' : 'the drop point';
        return errorResponse(
          res, 409,
          `You're ${distanceKm.toFixed(1)}km from ${pointLabel} — move within ${PICKUP_PROXIMITY_KM * 1000}m to mark this as ${status === 'picked_up' ? 'picked up' : 'delivered'}.`
        );
      }
    }

    // Pickup verification code — driver must ask the client for it (it's shown persistently in
    // their app, see booking.controller.js's projectBooking) and type it in here. Same
    // driver-only scope as the GPS-proximity check above; broker/admin can still override
    // manually. No equivalent check for 'delivered' — there's no drop-off/delivery OTP.
    if (req.user.role === 'driver' && status === 'picked_up') {
      if (!trip.pickup_otp_code) {
        // Trips created before this feature shipped have no code at all — don't lock drivers
        // out of a pre-existing trip that was never going to have one.
      } else if (!pickup_otp || String(pickup_otp).trim() !== trip.pickup_otp_code) {
        return errorResponse(res, 409, 'Ask the customer for their pickup code and enter it to confirm pickup.');
      }
    }

    // E-Way Bill number — optional at booking creation now (the client often doesn't have one
    // yet that far ahead), but mandatory by the time cargo is actually picked up, since the
    // physical movement itself needs to be covered. Only asked of the driver if the client never
    // supplied one at booking time — trip.eway_bill_number is joined straight from the booking
    // (see trip.model.js's SELECT_WITH_JOINS), so this never re-prompts for a value that's
    // already there. Same driver-only, picked_up-only scope as the pickup OTP check above.
    if (req.user.role === 'driver' && status === 'picked_up' && !trip.eway_bill_number) {
      if (!eway_bill_number || !String(eway_bill_number).trim()) {
        return errorResponse(res, 409, 'E-Way Bill number is required to confirm pickup.', { code: 'EWAY_BILL_REQUIRED' });
      }
      await BookingModel.update(trip.booking_id, { eway_bill_number: String(eway_bill_number).trim() });
    }

    // A trip with extra loading/unloading stops (trips.stops beyond the base [pickup, drop]
    // pair) must have those checked off via PATCH .../stops/:index/complete before the coarse
    // status can advance past them — prevents skipping the checklist by hitting this endpoint
    // directly. No-op for the common case (no extra stops).
    const stops = Array.isArray(trip.stops) ? trip.stops : [];
    if (status === 'in_transit' && stops.some((s) => s.type === 'loading' && s.status !== 'done')) {
      return errorResponse(res, 409, 'Complete all loading stops before starting delivery.');
    }
    if (status === 'delivered' && stops.some((s) => s.type === 'unloading' && s.status !== 'done')) {
      return errorResponse(res, 409, 'Complete all unloading stops before marking delivered.');
    }

    // Settlement/trip-count must fire exactly once per trip. The driver flow sends two
    // separate status updates for one trip (in_transit -> delivered, then, once POD is
    // uploaded, delivered -> completed) — only the transition *into* 'completed' pays out.
    // Uses an atomic compare-and-swap (not a read-then-write check) so two racing or
    // duplicate/retried PATCH calls can't both win and double up the settlement.
    let isNewCompletion = false;
    if (status === 'completed') {
      // POD must actually be CLIENT-VERIFIED before a driver can close the trip out — not just
      // uploaded (see pod_status on trips, and verifyPod/rejectPod below). Checked here rather
      // than at upload time since verification is an async step the client does on their own
      // schedule; this is the actual gate, same pattern as the loading/unloading stops check
      // above.
      //
      // Skipped for the trip's own broker or an admin — same manual-override reasoning as the
      // GPS/OTP bypass above and completeTripStop's isOverride: if the driver is stuck/
      // unreachable or the client never gets around to reviewing, requiring it here would make
      // the trip impossible for anyone to ever close out.
      if (req.user.role === 'driver' && trip.pod_status !== 'verified') {
        const message = trip.pod_status === 'pending_verification'
          ? 'Your proof-of-delivery photos are waiting for the customer to review — this trip can be completed once they confirm.'
          : trip.pod_status === 'rejected'
          ? `Your last proof of delivery was rejected${trip.pod_rejection_reason ? `: ${trip.pod_rejection_reason}` : ''} — please upload new photos.`
          : `At least ${TripPodPhotoModel.MIN_UPLOADS_PER_TRIP} proof-of-delivery photos/videos are required before completing this trip.`;
        return errorResponse(res, 409, message);
      }
      const completed = await TripModel.completeIfNotAlready(id);
      if (!completed) {
        // Already completed — idempotent no-op, don't re-run timeline/booking sync or settlement.
        const full = await TripModel.findById(id);
        const timeline = await TripModel.getTimeline(id);
        return successResponse(res, 200, 'Trip already completed', { trip: await projectTrip(full, timeline) });
      }
      isNewCompletion = true;
    } else {
      await TripModel.updateStatus(id, status);
      if (status === 'delivered') {
        await applyHaltingCharge(trip);
        await applySlaOverageCharge(trip);

        // Auto-email the Bilty (Lorry Receipt) to the client the moment the goods are marked
        // delivered — best-effort, a failure here must never fail the delivery status update
        // that already succeeded (same reasoning as the postpaid credit-limit block in
        // booking.controller.js's createBooking). Also re-sendable on demand, see
        // bilty.controller.js's sendBilty.
        try {
          const deliveredBooking = await BookingModel.findById(trip.booking_id);
          if (deliveredBooking) await generateAndEmailBilty(deliveredBooking);
        } catch (err) {
          logger.error(`Auto-Bilty email failed for booking ${trip.booking_id}: ${err.message}`);
        }
      }
    }
    const stepIndex = TRIP_STEPS.indexOf(status);
    await TripModel.addTimelineStep(id, { step: status, position: stepIndex >= 0 ? stepIndex : 99 });

    // Mirror the same status/step onto the parent booking so the client's tracker stays in sync.
    const bookingStepIndex = ['pending', 'confirmed', 'en_route_pickup', 'picked_up', 'in_transit', 'delivered', 'completed'].indexOf(status);
    await BookingModel.advanceStatus(trip.booking_id, { status, currentStep: bookingStepIndex >= 0 ? bookingStepIndex : undefined });
    await BookingModel.addTimelineStep(trip.booking_id, { step: status, position: bookingStepIndex >= 0 ? bookingStepIndex : 99 });

    if (isNewCompletion) {
      if (trip.driver_id) await DriverProfileModel.incrementTotalTrips(trip.driver_id);

      const booking = await BookingModel.findById(trip.booking_id);
      await SettlementModel.create({
        bookingId: trip.booking_id,
        brokerId: trip.broker_id,
        driverId: trip.driver_id,
        amount: booking.amount || 0,
        platformFee: booking.platform_fee || 0,
      });

      // Credit the earnings wallet — net of each person's own commission rate (see
      // resolveCommissionRate/creditEarningsWallet above). Independent of the settlement row
      // above, which stays the historical per-order record; this is the running balance a
      // superadmin later pays out against (see wallet.controller.js's admin payout endpoints).
      const netEarnings = Math.round(((booking.amount || 0) - (booking.platform_fee || 0)) * 100) / 100;
      await creditEarningsWallet({ userId: trip.driver_id, netEarnings, bookingId: trip.booking_id });
      await creditEarningsWallet({ userId: trip.broker_id, netEarnings, bookingId: trip.booking_id });

      // Free up the driver/truck now that the trip is over — previously left stuck at
      // 'on_trip' forever, since this was the only status-changing path that never reset them.
      // But not if the driver has ANOTHER trip still active (part-load: a second booking sharing
      // this same truck/driver, see TruckModel.findPartTruckCandidates) — reverting to
      // 'available' here would wrongly re-offer a truck that's still mid-delivery for someone
      // else.
      const driverStillBusy = trip.driver_id && await TripModel.hasOtherActiveTrips(trip.driver_id, trip.id);
      if (trip.driver_id && !driverStillBusy) await DriverProfileModel.update(trip.driver_id, { status: 'available' });
      if (trip.truck_id && !driverStillBusy) await TruckModel.update(trip.truck_id, { status: 'available' });

      if (trip.driver_id) {
        await NotificationModel.create({
          userId: trip.driver_id,
          title: 'Trip Completed',
          message: 'Your trip has been completed. Settlement is pending processing.',
          type: 'payment',
          meta: { trip_id: id },
        });
      }

      if (trip.client_id) {
        await NotificationModel.create({
          userId: trip.client_id,
          title: 'Invoice Ready',
          message: booking.payment_status === 'paid'
            ? `Your trip ${trip.booking_number || ''} is complete. Your invoice and payment receipt are ready to download.`
            : `Your trip ${trip.booking_number || ''} is complete. Your invoice is ready to download.`,
          type: 'payment',
          meta: { trip_id: id, booking_id: trip.booking_id },
        });
      }

      if (trip.booking_source === 'whatsapp' && trip.client_phone) {
        // wa_trip_completed takes 2 parameters — {{2}} is a fixed, Meta-approved line (not open
        // free text), same payment-status branching as the in-app notification above.
        getWhatsappProvider().sendTemplate({
          to: trip.client_phone,
          templateName: 'wa_trip_completed',
          components: [{ type: 'body', parameters: [
            { type: 'text', text: trip.booking_number || '' },
            { type: 'text', text: booking.payment_status === 'paid'
              ? 'Your invoice and payment receipt are ready.'
              : 'Your invoice is ready.' },
          ] }],
        }).catch((err) => logger.error(`WhatsApp completion message failed for trip ${id}: ${err.message}`));
      }
    } else if (status === 'cancelled') {
      // Same fix as completion — a cancelled trip must also release the driver/truck, unless
      // another of the driver's trips is still active (see the completion branch above).
      const driverStillBusy = trip.driver_id && await TripModel.hasOtherActiveTrips(trip.driver_id, trip.id);
      if (trip.driver_id && !driverStillBusy) await DriverProfileModel.update(trip.driver_id, { status: 'available' });
      if (trip.truck_id && !driverStillBusy) await TruckModel.update(trip.truck_id, { status: 'available' });

      // wa_booking_cancelled takes 2 parameters (unlike every other status template above, which
      // take only booking_number) — {{2}} is a fixed, Meta-approved line of support text, not a
      // real cancellation reason (nothing in this codebase captures one today).
      if (trip.booking_source === 'whatsapp' && trip.client_phone) {
        getWhatsappProvider().sendTemplate({
          to: trip.client_phone,
          templateName: 'wa_booking_cancelled',
          components: [{ type: 'body', parameters: [
            { type: 'text', text: trip.booking_number || '' },
            { type: 'text', text: 'Please contact our support team if you have any questions.' },
          ] }],
        }).catch((err) => logger.error(`WhatsApp cancellation message failed for trip ${trip.id}: ${err.message}`));
      }
    }

    // 'completed' is sent above, inside the isNewCompletion branch, where the final payment-
    // status context is already computed — this covers every OTHER milestone, including
    // 'cancelled' (the completion branch above never reaches this point for 'completed' on an
    // idempotent re-call, since that path returns early — so no duplicate sends either way).
    if (trip.booking_source === 'whatsapp' && status !== 'completed' && WHATSAPP_STATUS_TEMPLATES[status]) {
      sendWhatsappStatusUpdate(trip, WHATSAPP_STATUS_TEMPLATES[status]);
    }

    if (trip.broker_id && BROKER_STATUS_MESSAGES[status]) {
      await NotificationModel.create({
        userId: trip.broker_id,
        title: 'Trip Update',
        message: BROKER_STATUS_MESSAGES[status](trip),
        type: 'booking',
        meta: { trip_id: id, booking_id: trip.booking_id, status },
      });
    }

    await AuditLogModel.log({
      userId: req.user.id,
      action: 'TRIP_STATUS_UPDATED',
      entity: 'trips',
      entityId: id,
      meta: { new_status: status },
      ipAddress: req.ip,
    });

    logger.info(`Trip ${id} status -> ${status} by ${req.user.id}`);
    const full = await TripModel.findById(id);
    const timeline = await TripModel.getTimeline(id);
    await emitTripStatusUpdate(full || trip, timeline);
    return successResponse(res, 200, 'Trip status updated', { trip: await projectTrip(full || trip, timeline) });
  } catch (err) {
    next(err);
  }
};

// ─── PATCH /api/trips/:id/stops/:index/complete ───────────────────────────────
// Checks off one extra loading/unloading stop (never the base pickup/drop pair — those stay
// on PATCH .../status, untouched). Same proximity gate as pickup/delivered above, plus
// sequential-within-type enforcement so a driver can't skip ahead to stop 2 before stop 1.
const completeTripStop = async (req, res, next) => {
  try {
    const { id, index } = req.params;
    const stopIndex = Number(index);

    const trip = await TripModel.findById(id);
    if (!trip) return errorResponse(res, 404, 'Trip not found');
    if (!assertCanView(trip, req.user)) return errorResponse(res, 403, 'You do not have access to this trip');
    // Normally the driver themselves; also allowed for the trip's own broker and any admin, so
    // they can finish the stop checklist on the driver's behalf if the driver is stuck/
    // unreachable (phone dead, app crashed, etc.) — same override reasoning as uploadPod and
    // the GPS/OTP bypass in updateTripStatus below.
    const isOverride = req.user.role === 'broker' || req.user.role === 'admin';
    if (req.user.role !== 'driver' && !isOverride) {
      return errorResponse(res, 403, 'Only the driver on this trip (or their broker/admin) can complete a stop');
    }

    const stops = Array.isArray(trip.stops) ? trip.stops : [];
    const stop = stops[stopIndex];
    if (!stop) return errorResponse(res, 404, 'Stop not found');
    if (stop.type !== 'loading' && stop.type !== 'unloading') {
      return errorResponse(res, 422, 'Pickup and drop are completed via trip status, not this endpoint');
    }
    if (stop.status === 'done') return errorResponse(res, 409, 'This stop is already complete');

    const earlierPending = stops.some((s, i) => i < stopIndex && s.type === stop.type && s.status !== 'done');
    if (earlierPending) {
      return errorResponse(res, 409, `Complete the earlier ${stop.type} stops first`);
    }

    // Proximity is only meaningful (and only enforced) for the driver's own live GPS — a broker/
    // admin completing this on the driver's behalf has no "current location" of their own to
    // check, and is trusted to only do this when the driver genuinely can't act themselves.
    if (!isOverride) {
      const hasTruckLocation = trip.current_lat != null && trip.current_lng != null;
      if (!hasTruckLocation) {
        return errorResponse(res, 409, 'Your current location is not available yet — enable location sharing and try again.');
      }
      // add_loading_location/add_unloading_location's lat/lng are optional at booking time (a
      // client can type an address without picking a map suggestion) — unlike pickup/drop, which
      // are effectively always geocoded before submit. A stop with no target coordinates has
      // nothing to verify proximity against; blocking on that would strand the trip permanently
      // (this endpoint is the only way to check it off, and nothing else can ever populate
      // stop.lat/lng after the fact), so skip the distance check rather than refuse forever.
      if (stop.lat != null && stop.lng != null) {
        const distanceKm = haversineKm(Number(trip.current_lat), Number(trip.current_lng), Number(stop.lat), Number(stop.lng));
        if (distanceKm > PICKUP_PROXIMITY_KM) {
          return errorResponse(
            res, 409,
            `You're ${distanceKm.toFixed(1)}km from ${stop.location || 'this stop'} — move within ${PICKUP_PROXIMITY_KM * 1000}m to mark it complete.`
          );
        }
      }
    }

    const updated = await TripModel.completeStop(id, stopIndex);
    if (!updated) return errorResponse(res, 404, 'Stop not found');

    await TripModel.addTimelineStep(id, { step: `${stop.type}_stop_${stopIndex}`, position: 50 + stopIndex });
    await AuditLogModel.log({
      userId: req.user.id,
      action: 'TRIP_STOP_COMPLETED',
      entity: 'trips',
      entityId: id,
      meta: { stop_index: stopIndex, stop_type: stop.type },
      ipAddress: req.ip,
    });

    logger.info(`Trip ${id} stop ${stopIndex} (${stop.type}) completed by driver ${req.user.id}`);
    const timeline = await TripModel.getTimeline(id);
    return successResponse(res, 200, 'Stop completed', { trip: await projectTrip(updated, timeline) });
  } catch (err) {
    next(err);
  }
};

// ─── POST /api/trips/:id/decline ──────────────────────────────────────────────
// Lets a driver decline a trip that's been assigned to them but that they haven't
// started yet (trips are created with status 'confirmed' and stay there until the
// driver taps "Start Trip to Pickup", which moves it to 'en_route_pickup'). Once
// started, this is no longer available — report-issue is the right path instead,
// since cargo may already be picked up.
const declineTrip = async (req, res, next) => {
  try {
    const { id } = req.params;

    const trip = await TripModel.findById(id);
    if (!trip) return errorResponse(res, 404, 'Trip not found');
    if (trip.driver_id !== req.user.id) return errorResponse(res, 403, 'Not your trip');
    if (trip.status !== 'confirmed') {
      return errorResponse(res, 409, 'This trip has already started and can no longer be declined. Report an incident instead.');
    }

    // Not if the driver has another trip still active (part-load: this could be the joined
    // booking's own trip being declined while the original trip is still in progress) — see the
    // same guard in updateTripStatus above.
    const driverStillBusy = trip.driver_id && await TripModel.hasOtherActiveTrips(trip.driver_id, trip.id);
    if (trip.driver_id && !driverStillBusy) await DriverProfileModel.update(trip.driver_id, { status: 'available' });
    if (trip.truck_id && !driverStillBusy) await TruckModel.update(trip.truck_id, { status: 'available' });

    await BookingModel.update(trip.booking_id, {
      status: 'confirmed',
      current_step: STATUS_STEPS.indexOf('confirmed'),
      driver_id: null,
      truck_id: null,
    });
    await BookingModel.addTimelineStep(trip.booking_id, { step: 'driver_declined', position: 99 });

    await TripModel.remove(id);

    if (trip.broker_id) {
      await NotificationModel.create({
        userId: trip.broker_id,
        title: 'Driver Declined Trip',
        message: `${trip.driver_name || 'Your driver'} declined the assignment for ${trip.pickup_address} -> ${trip.drop_address}. Please assign another driver.`,
        type: 'booking',
        meta: { booking_id: trip.booking_id },
      });
    }
    // The client previously got nothing at all here — their booking silently reverted from
    // "assigned, driver on the way" back to "confirmed, waiting for a driver" with no
    // indication anything happened, until they noticed the driver's details had vanished (or
    // just kept waiting, unaware the broker now has to manually assign someone else). Booking
    // status intentionally stays 'confirmed', not 'cancelled' — the booking itself is still
    // very much alive and can still be completed once reassigned, only this specific driver
    // backed out.
    if (trip.client_id) {
      await NotificationModel.create({
        userId: trip.client_id,
        title: 'Driver Unavailable',
        message: `Your assigned driver is no longer available for booking ${trip.booking_number || trip.booking_id}. We're finding you another one.`,
        type: 'booking',
        meta: { booking_id: trip.booking_id },
      });
    }
    // Live push so an open BookingDetail.jsx/JobDetail.jsx refreshes immediately instead of
    // only on next reload — both just treat this as "something changed here, refetch" rather
    // than reading fields off the payload (see MyTrip.jsx/JobDetail.jsx's own
    // useTripStatusSocket handlers), so a minimal shape naming the booking is enough even
    // though the trip row itself no longer exists to re-project.
    const io = getIO();
    if (io) {
      for (const userId of [trip.client_id, trip.broker_id]) {
        if (userId) io.to(`user:${userId}`).emit('trip-status-updated', { id, bookingId: trip.booking_id, status: 'confirmed' });
      }
    }

    await AuditLogModel.log({
      userId: req.user.id,
      action: 'TRIP_DECLINED',
      entity: 'trips',
      entityId: id,
      meta: { booking_id: trip.booking_id },
      ipAddress: req.ip,
    });

    logger.info(`Trip ${id} declined by driver ${req.user.id}`);
    return successResponse(res, 200, 'Trip declined');
  } catch (err) {
    next(err);
  }
};

// ─── PATCH /api/trips/:id/location ────────────────────────────────────────────
const updateTripLocation = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { lat, lng } = req.body;

    const trip = await TripModel.findById(id);
    if (!trip) return errorResponse(res, 404, 'Trip not found');
    if (req.user.role === 'driver' && trip.driver_id !== req.user.id) return errorResponse(res, 403, 'Not your trip');

    const updated = await TripModel.updateLocation(id, { lat, lng });
    return successResponse(res, 200, 'Location updated', { currentLocation: { lat: updated.current_lat, lng: updated.current_lng } });
  } catch (err) {
    next(err);
  }
};

// ─── PATCH /api/trips/:id/maintenance ─────────────────────────────────────────
// A driver-toggleable overlay flag, separate from the trip's real status (confirmed /
// en_route_pickup / picked_up / in_transit) — switching it on never advances/changes status,
// so switching it back off needs no "previous status" to restore: the real status was never
// touched, it just stops being hidden behind the maintenance banner. Notifies the client and
// every admin on the way IN; only the client on the way out (admins don't need a second alert
// for "back to normal").
const toggleMaintenance = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { under_maintenance } = req.body;

    const trip = await TripModel.findById(id);
    if (!trip) return errorResponse(res, 404, 'Trip not found');
    if (trip.driver_id !== req.user.id) return errorResponse(res, 403, 'Not your trip');
    if (!ACTIVE_TRIP_STATUSES.includes(trip.status)) return errorResponse(res, 409, 'Trip is not in an active state');

    await TripModel.setMaintenance(id, under_maintenance);

    if (under_maintenance) {
      if (trip.client_id) {
        await NotificationModel.create({
          userId: trip.client_id,
          title: 'Shipment Under Maintenance',
          message: `Your shipment (trip ${trip.booking_number || id}) has been marked under maintenance by the driver. We'll update you once it's back on the way.`,
          type: 'maintenance',
          meta: { trip_id: id, booking_id: trip.booking_id },
        });
      }
      const { users: admins } = await UserModel.findAll({ role: 'admin', limit: 100 });
      await Promise.all((admins || []).map((admin) => NotificationModel.create({
        userId: admin.id,
        title: 'Trip Marked Under Maintenance',
        message: `Driver ${trip.driver_name || trip.driver_id} marked trip ${trip.booking_number || id} as under maintenance.${trip.driver_phone ? ` Contact them at ${trip.driver_phone}.` : ''}`,
        type: 'maintenance',
        meta: { trip_id: id, booking_id: trip.booking_id, driver_id: trip.driver_id },
      })));
    } else if (trip.client_id) {
      await NotificationModel.create({
        userId: trip.client_id,
        title: 'Shipment Back On The Way',
        message: `Your shipment (trip ${trip.booking_number || id}) is no longer under maintenance and is back on its way.`,
        type: 'maintenance',
        meta: { trip_id: id, booking_id: trip.booking_id },
      });
    }

    await AuditLogModel.log({
      userId: req.user.id,
      action: under_maintenance ? 'TRIP_MAINTENANCE_ON' : 'TRIP_MAINTENANCE_OFF',
      entity: 'trips',
      entityId: id,
      meta: { under_maintenance },
      ipAddress: req.ip,
    });

    logger.info(`Trip ${id} maintenance -> ${under_maintenance} by driver ${req.user.id}`);
    const full = await TripModel.findById(id);
    const timeline = await TripModel.getTimeline(id);
    await emitTripStatusUpdate(full || trip, timeline);
    return successResponse(
      res, 200,
      under_maintenance ? 'Trip marked under maintenance' : 'Maintenance cleared',
      { trip: await projectTrip(full || trip, timeline) }
    );
  } catch (err) {
    next(err);
  }
};

// ─── POST /api/trips/:id/report-issue ─────────────────────────────────────────
const reportIssue = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { reason, notes } = req.body;

    const trip = await TripModel.findById(id);
    if (!trip) return errorResponse(res, 404, 'Trip not found');
    if (trip.driver_id !== req.user.id) return errorResponse(res, 403, 'Not your trip');
    if (!ACTIVE_TRIP_STATUSES.includes(trip.status)) return errorResponse(res, 409, 'Trip is not in an active state');

    const incident = await TripIncidentModel.create({ tripId: id, driverId: req.user.id, reason, notes });
    const reasonLabel = reason.replace(/_/g, ' ');

    // Breakdown reports get a linked mechanic_requests row so the broker can track
    // dispatch/assignment progress separately from the incident's own resolved/unresolved state.
    if (reason === 'breakdown') {
      await MechanicRequestModel.create({ tripIncidentId: incident.id });
    }

    if (trip.broker_id) {
      await NotificationModel.create({
        userId: trip.broker_id,
        title: reason === 'breakdown' ? 'Driver Needs a Mechanic' : 'Trip Incident Reported',
        message: reason === 'breakdown'
          ? `Your driver reported a breakdown on trip ${trip.booking_number || id} and needs a mechanic arranged.`
          : `Your driver reported a ${reasonLabel} on trip ${trip.booking_number || id}. The trip may be delayed or need reassignment.`,
        type: 'incident',
        meta: { trip_id: id, incident_id: incident.id, reason },
      });
    }

    if (trip.client_id) {
      await NotificationModel.create({
        userId: trip.client_id,
        title: 'Delivery Update',
        message: `Your driver reported a ${reasonLabel}. Your shipment may be delayed or reassigned — our team has been notified.`,
        type: 'incident',
        meta: { trip_id: id, incident_id: incident.id, reason },
      });
    }

    await AuditLogModel.log({
      userId: req.user.id,
      action: 'TRIP_INCIDENT_REPORTED',
      entity: 'trip_incidents',
      entityId: incident.id,
      meta: { trip_id: id, reason },
      ipAddress: req.ip,
    });

    logger.info(`Trip incident reported: trip ${id} reason=${reason} by driver ${req.user.id}`);
    // Re-fetch so the response includes the joined mechanic_requests row created above.
    const full = await TripIncidentModel.findById(incident.id);
    return successResponse(res, 201, 'Incident reported. Broker and client have been notified.', { incident: projectIncident(full) });
  } catch (err) {
    next(err);
  }
};

// ─── GET /api/trips/:id/incidents ─────────────────────────────────────────────
const listIncidents = async (req, res, next) => {
  try {
    const trip = await TripModel.findById(req.params.id);
    if (!trip) return errorResponse(res, 404, 'Trip not found');
    if (!assertCanViewIncidents(trip, req.user)) return errorResponse(res, 403, 'You do not have access to this trip');

    const incidents = await TripIncidentModel.findByTrip(trip.id);
    return successResponse(res, 200, 'Incidents fetched', { incidents: incidents.map(projectIncident) });
  } catch (err) {
    next(err);
  }
};

// ─── PATCH /api/trips/:id/incidents/:incidentId/resolve ──────────────────────
const resolveIncident = async (req, res, next) => {
  try {
    const { id, incidentId } = req.params;
    const { resolution } = req.body;

    const trip = await TripModel.findById(id);
    if (!trip) return errorResponse(res, 404, 'Trip not found');
    if (req.user.role === 'broker' && trip.broker_id !== req.user.id) return errorResponse(res, 403, 'Not your trip');

    const incident = await TripIncidentModel.findById(incidentId);
    if (!incident || incident.trip_id !== id) return errorResponse(res, 404, 'Incident not found');
    if (incident.status === 'resolved') return errorResponse(res, 409, 'Incident already resolved');

    await TripIncidentModel.resolve(incidentId, resolution);

    // Keep the linked mechanic request in sync — resolving the incident from this generic
    // flow (not the dedicated mechanic-status endpoint) should still close out the mechanic
    // workflow, otherwise the broker/admin mechanic-status view would be stuck open forever.
    if (incident.mechanic_request_id && incident.mechanic_status !== 'resolved') {
      await MechanicRequestModel.update(incident.mechanic_request_id, { status: 'resolved' });
    }

    await AuditLogModel.log({
      userId: req.user.id,
      action: 'TRIP_INCIDENT_RESOLVED',
      entity: 'trip_incidents',
      entityId: incidentId,
      meta: { trip_id: id },
      ipAddress: req.ip,
    });

    if (trip.driver_id) {
      await NotificationModel.create({
        userId: trip.driver_id,
        title: 'Incident Resolved',
        message: 'The incident you reported has been marked resolved by your broker.',
        type: 'incident',
        meta: { trip_id: id, incident_id: incidentId },
      });
    }

    logger.info(`Trip incident ${incidentId} resolved by ${req.user.id}`);
    const full = await TripIncidentModel.findById(incidentId);
    return successResponse(res, 200, 'Incident resolved', { incident: projectIncident(full) });
  } catch (err) {
    next(err);
  }
};

const MECHANIC_STATUS_MESSAGES = {
  mechanic_assigned: (mr) => `A mechanic${mr.mechanic_name ? ` (${mr.mechanic_name}${mr.mechanic_phone ? `, ${mr.mechanic_phone}` : ''})` : ''} has been arranged for your breakdown.`,
  in_progress: () => 'The mechanic is now working on your vehicle.',
  resolved: () => 'Your breakdown has been resolved — you can resume the trip.',
};

// ─── PATCH /api/trips/:id/incidents/:incidentId/mechanic ─────────────────────
// Broker/admin dispatch workflow for a breakdown — separate from the generic resolve above so
// the broker can track "mechanic on the way" / "in progress" progress before the incident itself
// is closed out. Marking this 'resolved' also resolves the underlying trip_incidents row.
const updateMechanicRequest = async (req, res, next) => {
  try {
    const { id, incidentId } = req.params;
    const { status, mechanicName, mechanicPhone, notes } = req.body;

    const trip = await TripModel.findById(id);
    if (!trip) return errorResponse(res, 404, 'Trip not found');
    if (req.user.role === 'broker' && trip.broker_id !== req.user.id) return errorResponse(res, 403, 'Not your trip');

    const incident = await TripIncidentModel.findById(incidentId);
    if (!incident || incident.trip_id !== id) return errorResponse(res, 404, 'Incident not found');
    if (incident.reason !== 'breakdown' || !incident.mechanic_request_id) {
      return errorResponse(res, 400, 'This incident has no linked mechanic request');
    }

    const updated = await MechanicRequestModel.update(incident.mechanic_request_id, { status, mechanicName, mechanicPhone, notes });

    if (status === 'resolved' && incident.status !== 'resolved') {
      await TripIncidentModel.resolve(incidentId, notes || 'Resolved via mechanic assignment.');
    }

    await AuditLogModel.log({
      userId: req.user.id,
      action: 'MECHANIC_REQUEST_UPDATED',
      entity: 'mechanic_requests',
      entityId: updated.id,
      meta: { trip_id: id, incident_id: incidentId, status },
      ipAddress: req.ip,
    });

    if (trip.driver_id && status && MECHANIC_STATUS_MESSAGES[status]) {
      await NotificationModel.create({
        userId: trip.driver_id,
        title: 'Mechanic Update',
        message: MECHANIC_STATUS_MESSAGES[status](updated),
        type: 'incident',
        meta: { trip_id: id, incident_id: incidentId },
      });
    }

    logger.info(`Mechanic request ${updated.id} updated by ${req.user.id} (status=${status || 'unchanged'})`);
    const full = await TripIncidentModel.findById(incidentId);
    return successResponse(res, 200, 'Mechanic request updated', { incident: projectIncident(full) });
  } catch (err) {
    next(err);
  }
};

// ─── POST /api/trips/:id/pod ──────────────────────────────────────────────────
// Same pattern as kyc.controller.js's uploadKycDocument — multipart files handed to the
// active StorageProvider (upload.middleware.js, multer memory storage), then each returned
// URL becomes its own trip_pod_photos row. trips.pod_url (kept for any older code that only
// reads that single column) is only ever set once, from whichever photo happens to be the
// trip's first — later uploads never overwrite it. Only the assigned driver may upload, and
// only while the trip is in_transit or already delivered (POD is captured as part of the
// "Mark Delivered" step, before the driver advances the trip to completed).
const uploadPod = async (req, res, next) => {
  try {
    const { id } = req.params;

    const trip = await TripModel.findById(id);
    if (!trip) return errorResponse(res, 404, 'Trip not found');
    // Normally the driver themselves; also allowed for the trip's own broker or any admin, so
    // they can finish uploading proof of delivery on a driver's behalf if the driver's logged
    // out/unreachable — same reasoning as collectPayment below.
    if (trip.driver_id !== req.user.id && trip.broker_id !== req.user.id && req.user.role !== 'admin') {
      return errorResponse(res, 403, 'Not your trip');
    }
    if (!['in_transit', 'delivered'].includes(trip.status)) {
      return errorResponse(res, 409, 'Proof of delivery can only be uploaded while the trip is in transit or delivered');
    }
    const files = req.files || [];
    if (!files.length) return errorResponse(res, 422, 'No files uploaded — attach them as multipart form field "files"');

    const existingCount = await TripPodPhotoModel.countByTrip(id);
    if (existingCount + files.length > TripPodPhotoModel.MAX_PHOTOS_PER_TRIP) {
      return errorResponse(
        res, 422,
        `Maximum ${TripPodPhotoModel.MAX_PHOTOS_PER_TRIP} photos allowed per trip — ${existingCount} already uploaded, ${files.length} more would exceed that.`
      );
    }

    const uploadedUrls = [];
    for (const file of files) {
      const { url } = await storageProvider.upload({
        buffer: file.buffer,
        filename: file.originalname,
        mimeType: file.mimetype,
        folder: `pod/${id}`,
        resource: 'pod',
        resourceId: id,
      });
      const absoluteUrl = toAbsoluteUrl(req, url);
      const mediaType = file.mimetype.startsWith('video/') ? 'video' : 'image';
      await TripPodPhotoModel.create(id, absoluteUrl, mediaType);
      uploadedUrls.push(absoluteUrl);
    }

    if (!trip.pod_url) {
      await TripModel.updatePodUrl(id, uploadedUrls[0]);
    }

    // Enough photos to actually submit for review — every upload while below the minimum (the
    // driver can add them one at a time) leaves pod_status untouched. Also fires the moment a
    // *previously rejected* trip crosses the threshold again, clearing the old rejection reason
    // and giving the client a fresh review (see TripModel.setPodStatus).
    let updatedTrip = trip;
    const newCount = await TripPodPhotoModel.countByTrip(id);
    if (newCount >= TripPodPhotoModel.MIN_UPLOADS_PER_TRIP && trip.pod_status !== 'pending_verification') {
      updatedTrip = await TripModel.setPodStatus(id, { status: 'pending_verification' });
      if (trip.client_id) {
        await NotificationModel.create({
          userId: trip.client_id,
          title: 'Proof of delivery ready for review',
          message: 'Your driver has uploaded proof of delivery — please review and confirm.',
          type: 'trip',
          meta: { trip_id: id, booking_id: trip.booking_id },
        });
      }
      const timeline = await TripModel.getTimeline(id);
      await emitTripStatusUpdate(updatedTrip, timeline);

      // No app screen to tap Approve/Reject on, so a WhatsApp-only customer confirms by plain
      // text reply instead — see whatsappBookingBot.js's handling of "Confirm"/"Reject", routed
      // via TripModel.findPendingPodForPhone. No image-sending capability exists in this
      // codebase, so the photos are sent as plain (auto-linkified) URLs, not inline images.
      if (trip.booking_source === 'whatsapp' && trip.client_phone) {
        getWhatsappProvider().sendTemplate({
          to: trip.client_phone,
          templateName: 'wa_pod_ready',
          components: [{ type: 'body', parameters: [
            { type: 'text', text: trip.client_name || 'there' },
            { type: 'text', text: trip.booking_number || '' },
            { type: 'text', text: uploadedUrls.join(' | ') },
          ] }],
        }).catch((err) => logger.error(`WhatsApp POD-ready message failed for trip ${id}: ${err.message}`));
      }
    }

    await AuditLogModel.log({
      userId: req.user.id,
      action: 'TRIP_POD_UPLOADED',
      entity: 'trips',
      entityId: id,
      meta: { count: uploadedUrls.length },
      ipAddress: req.ip,
    });

    logger.info(`${uploadedUrls.length} POD file(s) uploaded for trip ${id} by ${req.user.role} ${req.user.id}`);
    const allPhotos = await TripPodPhotoModel.findByTrip(id);
    return successResponse(res, 200, 'Proof of delivery uploaded', {
      // podPhotos kept as bare URLs for any old caller still reading that shape; podMedia is the
      // new, richer shape ({url, type}) so the frontend can tell photo apart from video without
      // guessing from the URL.
      podPhotos: allPhotos.map((p) => p.url),
      podMedia: allPhotos.map((p) => ({ url: p.url, type: p.media_type })),
      minRequired: TripPodPhotoModel.MIN_UPLOADS_PER_TRIP,
      podStatus: updatedTrip.pod_status,
    });
  } catch (err) {
    next(err);
  }
};

// Shared by the HTTP handler below and whatsappBookingBot.js (a WhatsApp-only customer has no
// app screen to tap Approve on — they reply "Confirm" in plain text instead, routed via
// TripModel.findPendingPodForPhone to here with their own real user id as verifiedByUserId).
// Deliberately just flips pod_status; doesn't complete the trip itself — the driver's own app
// calls PATCH .../status {completed} next (already polling/listening for trip-status-updated),
// reusing the exact same completion path rather than duplicating it here.
const applyPodVerified = async (trip, verifiedByUserId) => {
  const updated = await TripModel.setPodStatus(trip.id, { status: 'verified', verifiedBy: verifiedByUserId });

  await AuditLogModel.log({
    userId: verifiedByUserId, action: 'TRIP_POD_VERIFIED', entity: 'trips', entityId: trip.id, ipAddress: null,
  });

  if (trip.driver_id) {
    await NotificationModel.create({
      userId: trip.driver_id,
      title: 'Proof of delivery approved',
      message: 'The customer confirmed your proof of delivery — you can now complete the trip.',
      type: 'trip',
      meta: { trip_id: trip.id, booking_id: trip.booking_id },
    });
  }

  const timeline = await TripModel.getTimeline(trip.id);
  await emitTripStatusUpdate(updated, timeline);
  return updated;
};

// Shared by the HTTP handler below and whatsappBookingBot.js — see applyPodVerified. Existing
// trip_pod_photos rows are left alone (audit trail) — the next upload that brings the count back
// over MIN_UPLOADS_PER_TRIP re-triggers 'pending_verification' automatically (see uploadPod),
// giving the client another look.
const applyPodRejected = async (trip, reason, verifiedByUserId) => {
  const updated = await TripModel.setPodStatus(trip.id, { status: 'rejected', rejectionReason: reason, verifiedBy: verifiedByUserId });

  await AuditLogModel.log({
    userId: verifiedByUserId, action: 'TRIP_POD_REJECTED', entity: 'trips', entityId: trip.id, meta: { reason }, ipAddress: null,
  });

  if (trip.driver_id) {
    await NotificationModel.create({
      userId: trip.driver_id,
      title: 'Proof of delivery rejected',
      message: `The customer rejected your proof of delivery: ${reason}. Please upload new photos.`,
      type: 'trip',
      meta: { trip_id: trip.id, booking_id: trip.booking_id },
    });
  }

  const timeline = await TripModel.getTimeline(trip.id);
  await emitTripStatusUpdate(updated, timeline);
  return updated;
};

// ─── PATCH /api/trips/:id/pod/verify ───────────────────────────────────────────
const verifyPod = async (req, res, next) => {
  try {
    const { id } = req.params;
    const trip = await TripModel.findById(id);
    if (!trip) return errorResponse(res, 404, 'Trip not found');
    if (trip.client_id !== req.user.id) return errorResponse(res, 403, 'Not your booking');
    if (trip.pod_status !== 'pending_verification') {
      return errorResponse(res, 409, 'There is no proof of delivery waiting for your review on this trip.');
    }

    const updated = await applyPodVerified(trip, req.user.id);
    const timeline = await TripModel.getTimeline(id);

    logger.info(`Client ${req.user.id} verified POD for trip ${id}`);
    return successResponse(res, 200, 'Proof of delivery approved', { trip: await projectTrip(updated, timeline) });
  } catch (err) {
    next(err);
  }
};

// ─── PATCH /api/trips/:id/pod/reject ───────────────────────────────────────────
const rejectPod = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { reason } = req.body;
    if (!reason || !reason.trim()) return errorResponse(res, 400, 'A reason is required to reject proof of delivery.');

    const trip = await TripModel.findById(id);
    if (!trip) return errorResponse(res, 404, 'Trip not found');
    if (trip.client_id !== req.user.id) return errorResponse(res, 403, 'Not your booking');
    if (trip.pod_status !== 'pending_verification') {
      return errorResponse(res, 409, 'There is no proof of delivery waiting for your review on this trip.');
    }

    const updated = await applyPodRejected(trip, reason.trim(), req.user.id);
    const timeline = await TripModel.getTimeline(id);

    logger.info(`Client ${req.user.id} rejected POD for trip ${id}: ${reason.trim()}`);
    return successResponse(res, 200, 'Proof of delivery rejected', { trip: await projectTrip(updated, timeline) });
  } catch (err) {
    next(err);
  }
};

// Shared by collectPayment (manual tap — UPI/cash, self-reported), the Razorpay QR status poll,
// and the Razorpay webhook below — every path that can mark a trip's booking paid funnels
// through here so the booking update / notifications / audit log never drift between them.
// `collectedByUserId`/`collectedByRole` are null for the webhook path (Razorpay confirmed it,
// not a person in the app tapping anything).
const finalizeTripPayment = async ({ trip, mode, collectedByUserId, collectedByRole }) => {
  await BookingModel.update(trip.booking_id, {
    payment_status: 'paid',
    payment_mode: mode,
    amount_paid: trip.booking_amount,
    paid_at: new Date(),
  });

  const modeLabel = mode === 'upi' ? 'UPI' : mode === 'razorpay_qr' ? 'QR code' : mode === 'razorpay_payment_link' ? 'payment link' : 'cash';
  const collectorLabel = collectedByRole === 'broker' ? (trip.broker_name || 'the broker')
    : collectedByRole === 'driver' ? (trip.driver_name || 'the driver')
    : (trip.driver_name || 'the driver'); // webhook path — no human tapped anything, attribute to the driver who showed the QR
  if (trip.client_id) {
    await NotificationModel.create({
      userId: trip.client_id,
      title: 'Payment Received',
      message: `Your payment for ${trip.booking_number || 'your booking'} was collected by ${collectorLabel} via ${modeLabel}. Your receipt is ready to download.`,
      type: 'payment',
      meta: { trip_id: trip.id, booking_id: trip.booking_id, mode },
    });
  }
  if (trip.broker_id && trip.broker_id !== collectedByUserId) {
    await NotificationModel.create({
      userId: trip.broker_id,
      title: 'Payment Collected',
      message: `Driver ${trip.driver_name || ''} collected payment for ${trip.booking_number || 'a booking'} via ${modeLabel}.`,
      type: 'payment',
      meta: { trip_id: trip.id, booking_id: trip.booking_id, mode },
    });
  }
  if (trip.driver_id && trip.driver_id !== collectedByUserId) {
    await NotificationModel.create({
      userId: trip.driver_id,
      title: 'Payment Collected',
      message: collectedByRole === 'broker'
        ? `Your broker collected payment for ${trip.booking_number || 'a booking'} via ${modeLabel} on your behalf.`
        : `Payment for ${trip.booking_number || 'a booking'} was confirmed via ${modeLabel}.`,
      type: 'payment',
      meta: { trip_id: trip.id, booking_id: trip.booking_id, mode },
    });
  }

  await AuditLogModel.log({
    userId: collectedByUserId || null,
    action: 'TRIP_PAYMENT_COLLECTED',
    entity: 'bookings',
    entityId: trip.booking_id,
    meta: { trip_id: trip.id, mode },
    ipAddress: null,
  });

  logger.info(`Payment collected for trip ${trip.id} via ${mode}${collectedByUserId ? ` by ${collectedByRole} ${collectedByUserId}` : ' (razorpay webhook)'}`);
};

// ─── PATCH /api/trips/:id/collect-payment ─────────────────────────────────────
// Last step of the delivery-completion flow when the booking was paid_status='pending' (i.e.
// COD, not paid up front at booking time) — records how payment was actually collected (UPI
// via a saved QR, or cash). Normally the driver; also allowed for the trip's own broker, so
// they can close this out if the driver's logged out/unreachable after marking delivered. Only
// valid once, going pending -> paid; re-running it on an already-paid booking 409s rather than
// silently overwriting mode/paid_at.
const collectPayment = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { mode } = req.body;

    const trip = await TripModel.findById(id);
    if (!trip) return errorResponse(res, 404, 'Trip not found');
    if (trip.driver_id !== req.user.id && trip.broker_id !== req.user.id) {
      return errorResponse(res, 403, 'Not your trip');
    }
    // 'partial' means a 20% advance was already paid up front (see booking.controller.js's
    // payBooking) — this step is still needed to collect the remaining balance, only a fully
    // 'paid' booking has nothing left to collect.
    if (!['pending', 'partial'].includes(trip.booking_payment_status)) {
      return errorResponse(res, 409, 'Payment has already been recorded for this booking');
    }

    await finalizeTripPayment({
      trip, mode,
      collectedByUserId: req.user.id,
      collectedByRole: req.user.id === trip.broker_id ? 'broker' : 'driver',
    });

    if (trip.razorpay_qr_code_id && trip.razorpay_qr_status !== 'closed') {
      await new RazorpayPaymentProvider().closeQrCode(trip.razorpay_qr_code_id);
      await TripModel.setRazorpayQrCode(id, { qrCodeId: trip.razorpay_qr_code_id, imageUrl: trip.razorpay_qr_image_url, status: 'closed' });
    }

    return successResponse(res, 200, 'Payment recorded', { paymentStatus: 'paid', paymentMode: mode });
  } catch (err) {
    next(err);
  }
};

// ─── POST /api/trips/:id/collect-payment/qr ────────────────────────────────────
// Generates (or returns the still-open) Razorpay QR code for this trip's exact amount due —
// the verified alternative to the raw UPI-intent Personal/Company QR (see
// DeliveryCompletionFlow.jsx): Razorpay itself confirms payment (webhook + the status-poll
// endpoint below), instead of the driver self-reporting "I received it". Only meaningful with
// PAYMENT_PROVIDER=razorpay — the raw UPI QR remains available regardless as the free fallback.
const createPaymentQrCode = async (req, res, next) => {
  try {
    const { id } = req.params;
    const trip = await TripModel.findById(id);
    if (!trip) return errorResponse(res, 404, 'Trip not found');
    if (trip.driver_id !== req.user.id && trip.broker_id !== req.user.id) {
      return errorResponse(res, 403, 'Not your trip');
    }
    if (!['pending', 'partial'].includes(trip.booking_payment_status)) {
      return errorResponse(res, 409, 'Payment has already been recorded for this booking');
    }
    if (process.env.PAYMENT_PROVIDER !== 'razorpay') {
      return errorResponse(res, 409, 'Razorpay QR collection is not enabled — use the UPI QR or cash instead.');
    }

    // Reuse the existing QR if one's already open rather than generating a new one on every
    // screen visit — Razorpay's own amount/expiry are unchanged since the amount due doesn't
    // change mid-collection.
    if (trip.razorpay_qr_code_id && trip.razorpay_qr_status === 'active') {
      return successResponse(res, 200, 'QR code ready', { qrCodeId: trip.razorpay_qr_code_id, imageUrl: trip.razorpay_qr_image_url });
    }

    const amountDue = Number(trip.booking_amount) - Number(trip.booking_amount_paid || 0);
    const qr = await new RazorpayPaymentProvider().createQrCode({
      amount: amountDue,
      tripId: id,
      bookingNumber: trip.booking_number,
    });
    await TripModel.setRazorpayQrCode(id, { qrCodeId: qr.id, imageUrl: qr.imageUrl, status: qr.status });

    logger.info(`Razorpay QR code created for trip ${id}: ${qr.id}`);
    return successResponse(res, 200, 'QR code ready', { qrCodeId: qr.id, imageUrl: qr.imageUrl });
  } catch (err) {
    next(err);
  }
};

// ─── GET /api/trips/:id/collect-payment/qr/image ───────────────────────────────
// A same-origin proxy for Razorpay's own QR poster image (razorpay_qr_image_url, hosted on
// Razorpay's CDN). DeliveryCompletionFlow.jsx needs the raw pixel data client-side (via
// <canvas>) to auto-detect and crop out just the QR square from Razorpay's branded poster —
// reading pixel data off a cross-origin <img> taints the canvas and throws, regardless of
// what CSS crop is applied, so the frontend fetches the image through this route instead
// (with its own auth header, then as a blob) to get bytes canvas can actually read.
const getPaymentQrImage = async (req, res, next) => {
  try {
    const { id } = req.params;
    const trip = await TripModel.findById(id);
    if (!trip) return errorResponse(res, 404, 'Trip not found');
    if (!assertCanView(trip, req.user)) return errorResponse(res, 403, 'You do not have access to this trip');
    if (!trip.razorpay_qr_image_url) return errorResponse(res, 404, 'No QR image available for this trip');

    const upstream = await fetch(trip.razorpay_qr_image_url);
    if (!upstream.ok) return errorResponse(res, 502, 'Failed to fetch QR image');

    res.set('Content-Type', upstream.headers.get('content-type') || 'image/png');
    res.set('Cache-Control', 'private, max-age=300');
    const buffer = Buffer.from(await upstream.arrayBuffer());
    return res.send(buffer);
  } catch (err) {
    next(err);
  }
};

// ─── GET /api/trips/:id/collect-payment/qr/status ──────────────────────────────
// Polled by the driver's Payments screen for immediate feedback — complements the
// qr_code.credited webhook (razorpayWebhook below), which is the more reliable long-term
// signal but depends on the webhook actually being configured on the Razorpay dashboard and
// has its own delivery latency. Idempotent either way: finalizeTripPayment no-ops if the
// webhook already beat this poll to it (booking_payment_status is no longer pending/partial).
const getPaymentQrStatus = async (req, res, next) => {
  try {
    const { id } = req.params;
    const trip = await TripModel.findById(id);
    if (!trip) return errorResponse(res, 404, 'Trip not found');
    if (trip.driver_id !== req.user.id && trip.broker_id !== req.user.id) {
      return errorResponse(res, 403, 'Not your trip');
    }
    if (!['pending', 'partial'].includes(trip.booking_payment_status)) {
      return successResponse(res, 200, 'Already paid', { paid: true });
    }
    if (!trip.razorpay_qr_code_id) {
      return errorResponse(res, 404, 'No QR code has been generated for this trip yet');
    }

    const result = await new RazorpayPaymentProvider().fetchQrCodePayment(trip.razorpay_qr_code_id);
    if (result.paid) {
      await finalizeTripPayment({
        trip, mode: 'razorpay_qr',
        collectedByUserId: req.user.id,
        collectedByRole: req.user.id === trip.broker_id ? 'broker' : 'driver',
      });
      await TripModel.setRazorpayQrCode(id, { qrCodeId: trip.razorpay_qr_code_id, imageUrl: trip.razorpay_qr_image_url, status: 'closed' });
    }

    return successResponse(res, 200, result.paid ? 'Payment confirmed' : 'Still waiting for payment', { paid: !!result.paid });
  } catch (err) {
    next(err);
  }
};

// ─── GET /api/trips/pod/file/:id ──────────────────────────────────────────────
// Serves a file uploaded when STORAGE_PROVIDER=postgres (pod_files.data), mirroring
// kyc.controller.js's getKycFile. Visible to anyone who can view the trip itself
// (client/broker/driver/admin), not just the uploading driver.
const getPodFile = async (req, res, next) => {
  try {
    const { id } = req.params;

    const { rows } = await pool.query(
      `SELECT trip_id, filename, mime_type, data FROM pod_files WHERE id = $1`,
      [id]
    );
    const file = rows[0];
    if (!file) return errorResponse(res, 404, 'File not found');

    const trip = await TripModel.findById(file.trip_id);
    if (!trip || !assertCanViewIncidents(trip, req.user)) {
      return errorResponse(res, 403, 'You do not have access to this file');
    }

    res.set('Content-Type', file.mime_type);
    res.set('Content-Disposition', `inline; filename="${file.filename}"`);
    return res.send(file.data);
  } catch (err) {
    next(err);
  }
};

module.exports = {
  listTrips, getActiveTrip, getUpcomingTrip, getDriverDashboardSummary, getTrip, getTripByBooking, updateTripStatus, completeTripStop, declineTrip, updateTripLocation,
  toggleMaintenance,
  reportIssue, listIncidents, resolveIncident, updateMechanicRequest, uploadPod, verifyPod, rejectPod, collectPayment, getPodFile,
  createPaymentQrCode, getPaymentQrStatus, getPaymentQrImage, finalizeTripPayment,
  applyPodVerified, applyPodRejected,
};
