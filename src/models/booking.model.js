const crypto = require('crypto');
const pool = require('../config/db');
const logger = require('../utils/logger');

// The DB's booking_status enum, kept by hand in sync with the migration that defines it — used
// to sanitize the ?status=a,b,c filter below. A single unrecognized value in that list (a stale
// app build asking for a status that was renamed/removed, or just a typo) used to fail the WHOLE
// query: `status = ANY($1)` has Postgres validate every element against the enum type before
// comparing any of them, so one bad value 500'd a request that also asked for several perfectly
// valid ones. Filtering to known values here means an unrecognized one is just ignored, same as
// if it had never been in the list, instead of taking down the whole list.
const VALID_BOOKING_STATUSES = new Set([
  'pending', 'confirmed', 'assigned', 'en_route_pickup', 'picked_up',
  'in_transit', 'delivered', 'completed', 'cancelled', 'no_broker_available',
]);

// Shared join so every read gets the denormalized display fields the UI needs
// (broker/client/driver names, driver phone, truck reg, POD) without duplicating columns.
// pod_url lives on trips, not bookings — joined in here so both the admin and client
// booking detail views can show it without needing a separate GET /api/trips/:id call
// (which clients can't make anyway — that route is broker/driver/admin only).
const SELECT_WITH_JOINS = `
  SELECT b.*,
         broker.name  AS broker_name,
         broker.phone AS broker_phone,
         client.name  AS client_name,
         client.phone AS client_phone,
         client.email AS client_email,
         -- Client's verified GSTIN (if on file) — used only to print on the invoice and to
         -- decide CGST+SGST vs IGST on the platform fee's GST breakdown (invoicePdf.js /
         -- gstCalculator.js). NULL for an unregistered/unverified client, not an error.
         client_kyc.verification_results->'gst'->'details'->>'gstin' AS client_gstin,
         driver.name  AS driver_name,
         driver.phone AS driver_phone,
         t.registration AS truck_reg,
         trip.pod_url AS pod_url,
         -- pod_url above is only ever the FIRST uploaded photo (trip.controller.js's uploadPod
         -- sets it once and never overwrites it) — kept for old callers, but a driver can
         -- upload up to MAX_PHOTOS_PER_TRIP photos/videos per trip (trip_pod_photos, one row
         -- each), and nothing here ever surfaced the rest to the booking-detail views (client/
         -- admin/broker all read from this projection, not GET /api/trips/:id). Aggregated as
         -- JSON here rather than a second round-trip query per booking.
         (SELECT COALESCE(json_agg(json_build_object('url', tpp.url, 'type', tpp.media_type) ORDER BY tpp.uploaded_at), '[]'::json)
            FROM trip_pod_photos tpp WHERE tpp.trip_id = trip.id) AS pod_media,
         trip.id AS trip_id,
         trip.pod_status AS trip_pod_status,
         trip.pod_rejection_reason AS trip_pod_rejection_reason,
         trip.started_at AS trip_started_at,
         trip.delivered_at AS trip_delivered_at,
         trip.current_lat AS trip_current_lat,
         trip.current_lng AS trip_current_lng,
         trip.stops AS trip_stops,
         trip.pickup_otp_code AS trip_pickup_otp_code,
         trip.pickup_otp_verified_at AS trip_pickup_otp_verified_at,
         trip.halting_hours AS trip_halting_hours,
         trip.halting_charge AS trip_halting_charge,
         trip.expected_delivery_hours AS trip_expected_delivery_hours,
         trip.sla_overage_hours AS trip_sla_overage_hours,
         trip.sla_overage_charge AS trip_sla_overage_charge,
         trip.under_maintenance AS trip_under_maintenance,
         trip.maintenance_since AS trip_maintenance_since
  FROM bookings b
  LEFT JOIN users broker ON broker.id = b.broker_id
  LEFT JOIN users client ON client.id = b.client_id
  LEFT JOIN kyc_submissions client_kyc ON client_kyc.user_id = b.client_id
  LEFT JOIN users driver ON driver.id = b.driver_id
  LEFT JOIN trucks t     ON t.id = b.truck_id
  LEFT JOIN trips trip   ON trip.booking_id = b.id
`;

class BookingModel {
  // Short human-readable reference shown in the UI instead of the raw UUID, e.g. "BKG-202412-001".
  // Sequence resets each calendar month; a short retry loop handles the rare concurrent-insert collision.
  static async generateBookingNumber() {
    const prefix = `BKG-${new Date().toISOString().slice(0, 7).replace('-', '')}`;
    const countResult = await pool.query(`SELECT COUNT(*) FROM bookings WHERE booking_number LIKE $1`, [`${prefix}-%`]);
    const startSeq = parseInt(countResult.rows[0].count, 10) + 1;

    for (let attempt = 0; attempt < 5; attempt++) {
      const candidate = `${prefix}-${String(startSeq + attempt).padStart(3, '0')}`;
      const exists = await pool.query(`SELECT 1 FROM bookings WHERE booking_number = $1`, [candidate]);
      if (!exists.rows.length) return candidate;
    }
    return `${prefix}-${Date.now().toString().slice(-6)}`;
  }

  static async create({
    clientId, brokerId, driverId, truckId, pickupLocation, pickupLat, pickupLng, pickupPincode,
    dropLocation, dropLat, dropLng, dropPincode, truckType, truckCategory, truckBodyType, weight, weightUnit,
    quantity, material, transportType, scheduledDate, amount, currentStep,
    pricingBreakdown, distance, platformFee, paymentStatus, notes, city,
    loadingLocations, unloadingLocations,
    isScheduled, broadcastAt, searchMode, searchRadiusKm, selectedBrokerId, isExpress,
    partTruckSizeCategory,
    // Who's liable for the freight's GST (RCM) — 'self' (the client, default) or 'receiver', a
    // named third party identified by billingPartyName/billingPartyGstin (see
    // booking.controller.js's createBooking and invoicePdf.js, which uses these instead of the
    // client's own name/GSTIN on the invoice when billedTo is 'receiver'). ewayBillNumber is
    // mandatory for every booking (see booking.validation.js), unrelated to billedTo.
    billedTo, billingPartyName, billingPartyGstin, ewayBillNumber,
    // How this booking was created — 'app' (every normal path, the default) or 'whatsapp' (the
    // geofence-unserviceable fallback, see whatsappBookingBot.js). Purely informational; nothing
    // in this function's own behavior branches on it.
    source,
  }) {
    const bookingNumber = await this.generateBookingNumber();
    const result = await pool.query(
      `INSERT INTO bookings (
         booking_number, client_id, broker_id, driver_id, truck_id, pickup_location, pickup_lat, pickup_lng,
         drop_location, drop_lat, drop_lng, truck_type, truck_category, truck_body_type, weight, weight_unit,
         quantity, material, transport_type, scheduled_date, amount, current_step,
         pricing_breakdown, distance, platform_fee, payment_status, notes, city,
         loading_locations, unloading_locations,
         is_scheduled, broadcast_at, search_mode, search_radius_km, selected_broker_id, is_express,
         part_truck_size_category, pickup_pincode, drop_pincode,
         billed_to, billing_party_name, billing_party_gstin, eway_bill_number, source
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31,$32,$33,$34,$35,$36,$37,$38,$39,$40,$41,$42,$43,$44)
       RETURNING *`,
      [
        bookingNumber, clientId, brokerId || null, driverId || null, truckId || null, pickupLocation || null, pickupLat || null, pickupLng || null,
        dropLocation || null, dropLat || null, dropLng || null, truckType || null, truckCategory || null, truckBodyType || null, weight || null, weightUnit || 'tons',
        quantity || null, material || null, transportType, scheduledDate || null, amount != null ? amount : null, currentStep || 0,
        pricingBreakdown ? JSON.stringify(pricingBreakdown) : null, distance != null ? distance : null, platformFee != null ? platformFee : null,
        paymentStatus || 'pending', notes || null, city || null,
        JSON.stringify(loadingLocations || []), JSON.stringify(unloadingLocations || []),
        !!isScheduled, broadcastAt || null, searchMode || null, searchRadiusKm != null ? searchRadiusKm : null, selectedBrokerId || null, !!isExpress,
        partTruckSizeCategory || null, pickupPincode || null, dropPincode || null,
        billedTo || 'self', billingPartyName || null, billingPartyGstin || null, ewayBillNumber || null, source || 'app',
      ]
    );
    return result.rows[0];
  }

  // Sweep target: scheduled bookings whose deferred broadcast is due (Book Later) — never
  // broadcast yet (broadcast_triggered_at IS NULL is the idempotency guard), still 'pending'
  // (a client could cancel a scheduled booking before its broadcast time).
  static async findDueForScheduledBroadcast() {
    const result = await pool.query(
      `SELECT * FROM bookings
       WHERE is_scheduled = TRUE AND broadcast_triggered_at IS NULL AND status = 'pending'
         AND broadcast_at IS NOT NULL AND broadcast_at <= NOW()`
    );
    return result.rows;
  }

  static async markBroadcastTriggered(id) {
    await pool.query(`UPDATE bookings SET broadcast_triggered_at = NOW() WHERE id = $1`, [id]);
  }

  // Idempotent — a booking gets exactly one share token for its whole lifetime, generated the
  // first time anyone asks (see createTrackingShareLink), reused on every later call rather than
  // minting a new one (and orphaning the old link) every time someone re-shares it.
  static async getOrCreateTrackingShareToken(id) {
    const existing = await pool.query(`SELECT tracking_share_token FROM bookings WHERE id = $1`, [id]);
    if (existing.rows[0]?.tracking_share_token) return existing.rows[0].tracking_share_token;

    const token = crypto.randomBytes(24).toString('hex');
    await pool.query(`UPDATE bookings SET tracking_share_token = $1 WHERE id = $2`, [token, id]);
    return token;
  }

  // Same lazy-generate-once-then-reuse shape as getOrCreateTrackingShareToken above, but a
  // readable sequential reference (mirrors generateBookingNumber's own monthly-counter style)
  // rather than a random token — this is a document number a client/consignee would actually
  // read and quote, not a URL secret. Generated the first time a Bilty is downloaded/emailed for
  // this booking (see biltyPdf.js / bilty.controller.js), never regenerated after that.
  static async getOrCreateBiltyNumber(id) {
    const existing = await pool.query(`SELECT bilty_number FROM bookings WHERE id = $1`, [id]);
    if (existing.rows[0]?.bilty_number) return existing.rows[0].bilty_number;

    const prefix = `LR-${new Date().toISOString().slice(0, 7).replace('-', '')}`;
    const countResult = await pool.query(`SELECT COUNT(*) FROM bookings WHERE bilty_number LIKE $1`, [`${prefix}-%`]);
    const startSeq = parseInt(countResult.rows[0].count, 10) + 1;

    let biltyNumber = `${prefix}-${Date.now().toString().slice(-6)}`;
    for (let attempt = 0; attempt < 5; attempt++) {
      const candidate = `${prefix}-${String(startSeq + attempt).padStart(3, '0')}`;
      const exists = await pool.query(`SELECT 1 FROM bookings WHERE bilty_number = $1`, [candidate]);
      if (!exists.rows.length) { biltyNumber = candidate; break; }
    }

    await pool.query(`UPDATE bookings SET bilty_number = $1 WHERE id = $2`, [biltyNumber, id]);
    return biltyNumber;
  }

  // Public lookup for GET /api/track/:token — deliberately the plain SELECT_WITH_JOINS shape
  // (same as findById), not a trimmed-down query, since buildTrackingPayload (the caller) is
  // itself responsible for deciding what a public viewer may see.
  static async findByTrackingShareToken(token) {
    const result = await pool.query(`${SELECT_WITH_JOINS} WHERE b.tracking_share_token = $1`, [token]);
    return result.rows[0] || null;
  }

  static async addTimelineStep(bookingId, { step, done = true, occurredAt, position }) {
    const result = await pool.query(
      `INSERT INTO booking_timeline (booking_id, step, done, occurred_at, position)
       VALUES ($1, $2, $3, $4, $5) RETURNING id, booking_id, step, done, occurred_at, position`,
      [bookingId, step, done, occurredAt || new Date(), position || 0]
    );
    return result.rows[0];
  }

  static async getTimeline(bookingId) {
    const result = await pool.query(
      `SELECT id, step, done, occurred_at, position FROM booking_timeline
       WHERE booking_id = $1 ORDER BY position ASC, occurred_at ASC`,
      [bookingId]
    );
    return result.rows;
  }

  // Accepts either the raw UUID or the human-readable booking_number (e.g. "BKG-202412-001") —
  // callers (search boxes, support lookups) shouldn't need to know which one they have.
  static async findById(idOrBookingNumber) {
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(idOrBookingNumber || '');
    const column = isUuid ? 'b.id' : 'b.booking_number';
    const result = await pool.query(`${SELECT_WITH_JOINS} WHERE ${column} = $1`, [idOrBookingNumber]);
    return result.rows[0] || null;
  }

  // Role-scoped list: client -> own bookings, broker -> assigned to them, admin -> all with filters
  static async findAll({ role, userId, status, sort = 'desc', page = 1, limit = 10 } = {}) {
    const offset = (page - 1) * limit;
    const conditions = [];
    const params = [];
    let idx = 1;

    if (role === 'client') {
      conditions.push(`b.client_id = $${idx++}`);
      params.push(userId);
    } else if (role === 'broker') {
      conditions.push(`b.broker_id = $${idx++}`);
      params.push(userId);
      // Bookings the broker (or a self-registered driver, who is their own broker_id) has
      // soft-deleted stay hidden from their own list — but never from admin, see below.
      conditions.push(`b.deleted_at IS NULL`);
    } else if (role === 'driver') {
      conditions.push(`b.driver_id = $${idx++}`);
      params.push(userId);
      conditions.push(`b.deleted_at IS NULL`);
    }
    // admin: no scoping condition, and deliberately no deleted_at filter either — a
    // broker/driver soft-delete stays fully visible to admin until an admin hard-deletes it.

    const requestedStatuses = typeof status === 'string'
      ? status.split(',').map((value) => value.trim()).filter(Boolean)
      : [];
    const statuses = requestedStatuses.filter((value) => VALID_BOOKING_STATUSES.has(value));
    if (statuses.length !== requestedStatuses.length) {
      logger.warn(`BookingModel.findAll: dropped unrecognized status value(s) from "${status}" — kept [${statuses.join(', ')}]`);
    }
    if (statuses.length === 1) {
      conditions.push(`b.status = $${idx++}`);
      params.push(statuses[0]);
    } else if (statuses.length > 1) {
      conditions.push(`b.status = ANY($${idx++})`);
      params.push(statuses);
    }

    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

    const countResult = await pool.query(`SELECT COUNT(*) FROM bookings b ${where}`, params);
    const total = parseInt(countResult.rows[0].count);

    const order = String(sort).toLowerCase() === 'asc' ? 'ASC' : 'DESC';

    const rows = await pool.query(
      `${SELECT_WITH_JOINS} ${where} ORDER BY b.created_at ${order} LIMIT $${idx} OFFSET $${idx + 1}`,
      [...params, limit, offset]
    );

    return {
      bookings: rows.rows,
      total,
      page: parseInt(page),
      limit: parseInt(limit),
      total_pages: Math.ceil(total / limit) || 0,
    };
  }

  static async advanceStatus(id, { status, currentStep, brokerId, driverId, truckId }) {
    const result = await pool.query(
      `UPDATE bookings
       SET status = $1,
           current_step = COALESCE($2, current_step),
           broker_id = COALESCE($3, broker_id),
           driver_id = COALESCE($4, driver_id),
           truck_id = COALESCE($5, truck_id),
           updated_at = NOW()
       WHERE id = $6
       RETURNING *`,
      [status, currentStep, brokerId || null, driverId || null, truckId || null, id]
    );
    return result.rows[0] || null;
  }

  // Same as advanceStatus, but only commits if the booking is still in fromStatus — the
  // compare-and-swap that stops two brokers racing to accept the same broadcast booking.
  // fromStatus may be a single status or an array of acceptable current statuses (e.g. a
  // broker-assign-origin driver_requests accept needs to match from 'confirmed', while the
  // direct client-pick origin matches from 'pending' — see driverRequest.controller.js).
  static async advanceStatusIfCurrent(id, fromStatus, { status, currentStep, brokerId, driverId, truckId }) {
    const fromStatuses = Array.isArray(fromStatus) ? fromStatus : [fromStatus];
    const result = await pool.query(
      `UPDATE bookings
       SET status = $1,
           current_step = COALESCE($2, current_step),
           broker_id = COALESCE($3, broker_id),
           driver_id = COALESCE($4, driver_id),
           truck_id = COALESCE($5, truck_id),
           updated_at = NOW()
       WHERE id = $6 AND status = ANY($7::booking_status[])
       RETURNING *`,
      [status, currentStep, brokerId || null, driverId || null, truckId || null, id, fromStatuses]
    );
    return result.rows[0] || null;
  }

  static async update(id, fields) {
    const keys = Object.keys(fields).filter((key) => fields[key] !== undefined);
    if (!keys.length) return this.findById(id);

    const assignments = keys.map((key, index) => `${key} = $${index + 1}`);
    const values = keys.map((key) => fields[key]);
    const result = await pool.query(
      `UPDATE bookings
       SET ${assignments.join(', ')}, updated_at = NOW()
       WHERE id = $${keys.length + 1}
       RETURNING *`,
      [...values, id]
    );
    return result.rows[0] || null;
  }

  // Hides a booking from its owning broker's (or self-registered driver's) own list —
  // doesn't touch the row otherwise, and never affects admin visibility (findAll ignores
  // deleted_at for role='admin').
  static async softDelete(id, deletedByUserId) {
    const result = await pool.query(
      `UPDATE bookings SET deleted_at = NOW(), deleted_by = $1 WHERE id = $2 RETURNING *`,
      [deletedByUserId, id]
    );
    return result.rows[0] || null;
  }

  // Admin-only, real DELETE FROM — cascades to booking_timeline, job_requests, driver_requests,
  // trips, chat threads, and payment/dispute/settlement rows referencing this booking (all
  // ON DELETE CASCADE). Irreversible; enforced in booking.controller.js's deleteBooking.
  static async hardDelete(id) {
    await pool.query(`DELETE FROM bookings WHERE id = $1`, [id]);
  }

  // Bookings the client has confirmed a broker for (status='confirmed') but that still have
  // no driver assigned, at least `timeoutMinutes` after the confirm — read off
  // booking_timeline's 'confirmed' step (its occurred_at), not bookings.updated_at, since that
  // column can be touched by unrelated writes and wouldn't reliably mark the confirm moment.
  // driver_timeout_notified_at IS NULL keeps this idempotent across sweep runs (see
  // src/cron/driverAssignmentTimeoutSweep.js) — a booking is only ever surfaced here once.
  static async findConfirmedAwaitingDriver(timeoutMinutes) {
    const result = await pool.query(
      `SELECT b.id, b.booking_number, b.broker_id, bt.occurred_at AS confirmed_at
       FROM bookings b
       JOIN booking_timeline bt ON bt.booking_id = b.id AND bt.step = 'confirmed'
       WHERE b.status = 'confirmed'
         AND b.driver_id IS NULL
         AND b.driver_timeout_notified_at IS NULL
         AND bt.occurred_at <= NOW() - ($1 || ' minutes')::INTERVAL
       ORDER BY bt.occurred_at ASC`,
      [timeoutMinutes]
    );
    return result.rows;
  }

  static async markDriverTimeoutNotified(id) {
    await pool.query(`UPDATE bookings SET driver_timeout_notified_at = NOW() WHERE id = $1`, [id]);
  }

  // Any booking still 'pending' this long after creation with nobody having responded yet —
  // regardless of search_mode, since a stuck client-pick, broker-broadcast, or legacy fallback
  // are all equally a "lead nobody has acted on" from admin's point of view. See
  // cron/bookingSearchStuckSweep.js.
  static async findStuckPending(timeoutMinutes) {
    const result = await pool.query(
      `SELECT id, booking_number, search_mode, search_radius_km, pickup_lat, pickup_lng,
              truck_category, truck_body_type, weight, weight_unit, part_truck_size_category,
              pickup_location, drop_location, amount
       FROM bookings
       WHERE status = 'pending'
         AND search_timeout_notified_at IS NULL
         AND created_at <= NOW() - ($1 || ' minutes')::INTERVAL
       ORDER BY created_at ASC`,
      [timeoutMinutes]
    );
    return result.rows;
  }

  static async markSearchTimeoutNotified(id) {
    await pool.query(`UPDATE bookings SET search_timeout_notified_at = NOW() WHERE id = $1`, [id]);
  }
}

module.exports = BookingModel;
