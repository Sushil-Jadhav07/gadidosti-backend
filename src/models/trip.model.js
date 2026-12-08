const pool = require('../config/db');

const SELECT_WITH_JOINS = `
  SELECT tr.*,
         broker.name  AS broker_name,  broker.phone  AS broker_phone,
         driver.name  AS driver_name,  driver.phone  AS driver_phone,
         client.id    AS client_id,    client.name  AS client_name, client.phone AS client_phone,
         b.truck_id, b.booking_number, b.source AS booking_source, t.registration AS truck_reg, b.eway_bill_number,
         b.payment_status AS booking_payment_status, b.amount AS booking_amount,
         b.amount_paid AS booking_amount_paid, b.transport_type, b.truck_category, b.is_express AS booking_is_express,
         dp.upi_id AS driver_upi_id,
         dp.qr_code_url AS driver_qr_code_url
  FROM trips tr
  JOIN bookings b       ON b.id = tr.booking_id
  JOIN users client     ON client.id = b.client_id
  LEFT JOIN users broker ON broker.id = tr.broker_id
  LEFT JOIN users driver ON driver.id = tr.driver_id
  LEFT JOIN trucks t     ON t.id = b.truck_id
  LEFT JOIN driver_profiles dp ON dp.user_id = tr.driver_id
`;

class TripModel {
  static async create({
    bookingId, driverId, brokerId, pickupContactPerson, pickupContactPhone, pickupAddress,
    pickupTime, pickupLat, pickupLng, dropContactPerson, dropContactPhone, dropAddress,
    dropTime, dropLat, dropLng, distance, estimatedTime, cargoMaterial, cargoWeight,
    cargoQuantity, cargoSpecialInstructions, cargoValue, earnings, stops, expectedDeliveryHours,
  }) {
    // 4-digit pickup verification code — generated once here (the single place every trip gets
    // created, direct client-pick or broker-assign) rather than per-caller, so there's exactly
    // one place this can ever get missed. See db/36trip_pickup_otp.sql for why it never expires
    // on its own.
    const pickupOtpCode = String(Math.floor(1000 + Math.random() * 9000));

    const result = await pool.query(
      `INSERT INTO trips (
         booking_id, driver_id, broker_id, pickup_contact_person, pickup_contact_phone, pickup_address,
         pickup_time, pickup_lat, pickup_lng, drop_contact_person, drop_contact_phone, drop_address,
         drop_time, drop_lat, drop_lng, distance, estimated_time, cargo_material, cargo_weight,
         cargo_quantity, cargo_special_instructions, cargo_value, earnings, stops, pickup_otp_code,
         expected_delivery_hours
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26)
       RETURNING *`,
      [
        bookingId, driverId || null, brokerId || null, pickupContactPerson || null, pickupContactPhone || null, pickupAddress || null,
        pickupTime || null, pickupLat || null, pickupLng || null, dropContactPerson || null, dropContactPhone || null, dropAddress || null,
        dropTime || null, dropLat || null, dropLng || null, distance || null, estimatedTime || null, cargoMaterial || null, cargoWeight || null,
        cargoQuantity || null, cargoSpecialInstructions || null, cargoValue || null, earnings || null, JSON.stringify(stops || []), pickupOtpCode,
        expectedDeliveryHours != null ? expectedDeliveryHours : null,
      ]
    );
    return result.rows[0];
  }

  static async findById(id) {
    const result = await pool.query(`${SELECT_WITH_JOINS} WHERE tr.id = $1`, [id]);
    return result.rows[0] || null;
  }

  // trips.booking_id is UNIQUE — a booking has at most one trip.
  static async findByBookingId(bookingId) {
    const result = await pool.query(`${SELECT_WITH_JOINS} WHERE tr.booking_id = $1`, [bookingId]);
    return result.rows[0] || null;
  }

  // Driver's current in-progress trip — anything not yet completed/cancelled. Deliberately
  // INCLUDES 'delivered': that status means "physically dropped off, but POD/payment not
  // closed out yet" — still the driver's responsibility, and MyTrip.jsx's resume-on-relogin
  // logic (loadTrip -> deliveryFlowActive) depends on this endpoint still returning the trip
  // so DeliveryCompletionFlow can pick back up where the driver left off. Excluding
  // 'delivered' here used to mean a driver who closed the app mid-completion (before POD/
  // payment) would come back to "no active trip" and have no way to finish it.
  static async findActiveByDriver(driverId) {
    const trips = await this.findActiveTripsByDriver(driverId);
    return trips[0] || null;
  }

  // List form of the above — a driver can now have more than one simultaneously-active trip
  // (part-load: a second booking sharing the same truck/driver after a Part Truck match, see
  // TruckModel.findPartTruckCandidates), so anything that needs to know ALL of a driver's
  // current trips (not just "the" one) — e.g. deciding whether it's safe to flip a truck/driver
  // back to 'available' — must use this, not the singular wrapper above.
  static async findActiveTripsByDriver(driverId) {
    const result = await pool.query(
      `${SELECT_WITH_JOINS} WHERE tr.driver_id = $1
       AND tr.status NOT IN ('completed', 'cancelled')
       ORDER BY tr.created_at DESC`,
      [driverId]
    );
    return result.rows;
  }

  // Whether this driver has an active trip OTHER than the one being closed out right now — the
  // guard every "revert driver/truck to available" call site needs before actually reverting
  // (part-load: a truck/driver freeing up from one booking may still be mid-delivery for
  // another). A plain SELECT 1 EXISTS, not a full findActiveTripsByDriver, since callers only
  // need the boolean.
  static async hasOtherActiveTrips(driverId, excludeTripId) {
    // excludeTripId is optional (null when there's no "this trip" to exclude, e.g. a booking
    // cancelled before any trip row existed for it) — `$2::uuid IS NULL OR id != $2` rather than
    // a bare `id != $2`, since the latter is NULL (never true) for every row when $2 itself is
    // NULL, which would wrongly report "no other active trips" even when some exist.
    const result = await pool.query(
      `SELECT 1 FROM trips WHERE driver_id = $1 AND ($2::uuid IS NULL OR id != $2) AND status NOT IN ('completed', 'cancelled') LIMIT 1`,
      [driverId, excludeTripId || null]
    );
    return result.rowCount > 0;
  }

  // The driver's next assigned-but-not-yet-started trip (status still 'confirmed').
  // Excludes activeTripId so the same trip never appears as both active and upcoming.
  static async findUpcomingByDriver(driverId, activeTripId) {
    const conditions = [`tr.driver_id = $1`, `tr.status = 'confirmed'`];
    const params = [driverId];
    let idx = 2;
    if (activeTripId) {
      conditions.push(`tr.id != $${idx++}`);
      params.push(activeTripId);
    }
    const result = await pool.query(
      `${SELECT_WITH_JOINS} WHERE ${conditions.join(' AND ')}
       ORDER BY tr.pickup_time ASC NULLS LAST, tr.created_at ASC LIMIT 1`,
      params
    );
    return result.rows[0] || null;
  }

  // Driver dashboard's "Total Trips / Total Distance / Total Earnings" stat cards, plus the
  // current-vs-previous-month totals needed for the trend % shown under each card — one
  // aggregate query so the dashboard doesn't have to pull every trip row to the app server just
  // to sum them client-side. Only counts delivered/completed trips: a trip still in_transit
  // hasn't been paid out yet, so it isn't "earnings" yet, mirroring the same completed-only
  // convention used elsewhere (TripCard's DELETABLE_STATUSES, JobHistory's STATUS_BADGE).
  static async dashboardSummaryByDriver(driverId) {
    const result = await pool.query(
      `SELECT
         COUNT(*) FILTER (WHERE status IN ('delivered', 'completed')) AS total_trips,
         COALESCE(SUM(distance) FILTER (WHERE status IN ('delivered', 'completed')), 0) AS total_distance,
         COALESCE(SUM(earnings) FILTER (WHERE status IN ('delivered', 'completed')), 0) AS total_earnings,
         COUNT(*) FILTER (WHERE status IN ('delivered', 'completed') AND created_at >= date_trunc('month', now())) AS current_trips,
         COALESCE(SUM(distance) FILTER (WHERE status IN ('delivered', 'completed') AND created_at >= date_trunc('month', now())), 0) AS current_distance,
         COALESCE(SUM(earnings) FILTER (WHERE status IN ('delivered', 'completed') AND created_at >= date_trunc('month', now())), 0) AS current_earnings,
         COUNT(*) FILTER (WHERE status IN ('delivered', 'completed') AND created_at >= date_trunc('month', now() - interval '1 month') AND created_at < date_trunc('month', now())) AS previous_trips,
         COALESCE(SUM(distance) FILTER (WHERE status IN ('delivered', 'completed') AND created_at >= date_trunc('month', now() - interval '1 month') AND created_at < date_trunc('month', now())), 0) AS previous_distance,
         COALESCE(SUM(earnings) FILTER (WHERE status IN ('delivered', 'completed') AND created_at >= date_trunc('month', now() - interval '1 month') AND created_at < date_trunc('month', now())), 0) AS previous_earnings
       FROM trips
       WHERE driver_id = $1`,
      [driverId]
    );
    return result.rows[0];
  }

  static async findAllByBroker(brokerId, { status, page = 1, limit = 10 } = {}) {
    const conditions = [`tr.broker_id = $1`];
    const params = [brokerId];
    let idx = 2;
    if (status) {
      conditions.push(`tr.status = $${idx++}`);
      params.push(status);
    }
    const where = `WHERE ${conditions.join(' AND ')}`;
    const offset = (page - 1) * limit;

    const countResult = await pool.query(`SELECT COUNT(*) FROM trips tr ${where}`, params);
    const total = parseInt(countResult.rows[0].count);

    const rows = await pool.query(
      `${SELECT_WITH_JOINS} ${where} ORDER BY tr.created_at DESC LIMIT $${idx} OFFSET $${idx + 1}`,
      [...params, limit, offset]
    );

    return {
      trips: rows.rows,
      total,
      page: parseInt(page),
      limit: parseInt(limit),
      total_pages: Math.ceil(total / limit) || 0,
    };
  }

  static async findAll({ role, userId, status, truckId, driverId, page = 1, limit = 10 } = {}) {
    const offset = (page - 1) * limit;
    const conditions = [];
    const params = [];
    let idx = 1;

    if (role === 'broker') {
      conditions.push(`tr.broker_id = $${idx++}`);
      params.push(userId);
    } else if (role === 'driver') {
      conditions.push(`tr.driver_id = $${idx++}`);
      params.push(userId);
    }

    const statuses = typeof status === 'string'
      ? status.split(',').map((value) => value.trim()).filter(Boolean)
      : [];
    if (statuses.length === 1) {
      conditions.push(`tr.status = $${idx++}`);
      params.push(statuses[0]);
    } else if (statuses.length > 1) {
      conditions.push(`tr.status = ANY($${idx++})`);
      params.push(statuses);
    }

    // Additive on top of the role-scoping above, not a replacement for it — a broker passing
    // truckId only narrows further within trips already restricted to tr.broker_id = them, so
    // this can't be used to see another broker's trips. truck_id lives on the joined booking,
    // not on trips itself (see SELECT_WITH_JOINS).
    if (truckId) {
      conditions.push(`b.truck_id = $${idx++}`);
      params.push(truckId);
    }
    if (driverId) {
      conditions.push(`tr.driver_id = $${idx++}`);
      params.push(driverId);
    }

    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    // Joins bookings too (not just "FROM trips tr") since the truckId filter above conditions
    // on b.truck_id — needed here regardless of whether that filter is active, so the count
    // query's FROM clause always matches what the WHERE clause can reference.
    const countResult = await pool.query(`SELECT COUNT(*) FROM trips tr JOIN bookings b ON b.id = tr.booking_id ${where}`, params);
    const total = parseInt(countResult.rows[0].count, 10);

    const rows = await pool.query(
      `${SELECT_WITH_JOINS} ${where} ORDER BY tr.created_at DESC LIMIT $${idx} OFFSET $${idx + 1}`,
      [...params, limit, offset]
    );

    return {
      trips: rows.rows,
      total,
      page: parseInt(page, 10),
      limit: parseInt(limit, 10),
      total_pages: Math.ceil(total / limit) || 0,
    };
  }

  static async updateStatus(id, status) {
    // $1 is cast explicitly in both spots — used once against the enum column (status =) and
    // once against plain string literals (NOT IN) in the same query, and without an explicit
    // cast Postgres can't unify a single placeholder to two different inferred types
    // ("inconsistent types deduced for parameter $1").
    // pickup_otp_verified_at: set the moment this transition actually lands on 'picked_up' —
    // by the time updateStatus runs, trip.controller.js's updateTripStatus has already checked
    // the driver-submitted code against pickup_otp_code, so reaching this UPDATE at all means
    // it matched. Left untouched on every other status (CASE guards it to fire exactly once,
    // same pattern as started_at/delivered_at below).
    const result = await pool.query(
      `UPDATE trips SET status = $1::booking_status,
              started_at = CASE WHEN started_at IS NULL AND $1::text NOT IN ('confirmed', 'pending') THEN NOW() ELSE started_at END,
              delivered_at = CASE WHEN delivered_at IS NULL AND $1::text = 'delivered' THEN NOW() ELSE delivered_at END,
              pickup_otp_verified_at = CASE WHEN pickup_otp_verified_at IS NULL AND $1::text = 'picked_up' THEN NOW() ELSE pickup_otp_verified_at END,
              updated_at = NOW()
       WHERE id = $2 RETURNING *`,
      [status, id]
    );
    return result.rows[0] || null;
  }

  // Persists the auto-computed inter-city halting overage (see trip.controller.js's
  // applyHaltingCharge, called once when a trip transitions into 'delivered'). hours/charge are
  // the *overage* past the distance-tiered free grace period, not the total halt duration.
  static async setHaltingCharge(id, { hours, charge }) {
    const result = await pool.query(
      `UPDATE trips SET halting_hours = $1, halting_charge = $2, updated_at = NOW() WHERE id = $3 RETURNING *`,
      [hours, charge, id]
    );
    return result.rows[0] || null;
  }

  // Distinct from halting above — the overage past the trip's whole-journey delivery SLA (see
  // trip.controller.js's applySlaOverageCharge), not time spent stopped mid-trip.
  static async setSlaOverageCharge(id, { hours, charge }) {
    const result = await pool.query(
      `UPDATE trips SET sla_overage_hours = $1, sla_overage_charge = $2, updated_at = NOW() WHERE id = $3 RETURNING *`,
      [hours, charge, id]
    );
    return result.rows[0] || null;
  }

  // Marks stops[index] done — read-modify-write in JS rather than a jsonb_set path expression,
  // since only the assigned driver ever calls this (no concurrent-writer race to worry about)
  // and a full-array rewrite is far simpler to reason about than dynamic JSONB path building.
  static async completeStop(id, index) {
    const trip = await this.findById(id);
    if (!trip) return null;
    const stops = Array.isArray(trip.stops) ? [...trip.stops] : [];
    if (!stops[index]) return null;
    stops[index] = { ...stops[index], status: 'done', completedAt: new Date().toISOString() };
    const result = await pool.query(
      `UPDATE trips SET stops = $1::jsonb, updated_at = NOW() WHERE id = $2 RETURNING *`,
      [JSON.stringify(stops), id]
    );
    return result.rows[0] || null;
  }

  // Atomic compare-and-swap for the one transition that triggers settlement/total_trips
  // side effects — only flips a trip to 'completed' if it isn't already, so two racing or
  // duplicate PATCH /status calls (e.g. the driver app firing delivered->completed twice)
  // can't both win and double up the payout.
  static async completeIfNotAlready(id) {
    const result = await pool.query(
      `UPDATE trips SET status = 'completed',
              started_at = CASE WHEN started_at IS NULL THEN NOW() ELSE started_at END,
              updated_at = NOW()
       WHERE id = $1 AND status != 'completed' RETURNING *`,
      [id]
    );
    return result.rows[0] || null;
  }

  // Swaps the driver on an already-created trip — used when a broker reassigns a different
  // driver mid-trip (e.g. after an incident), instead of creating a second trip row (which
  // would violate trips.booking_id's UNIQUE constraint).
  static async reassignDriver(id, driverId) {
    const result = await pool.query(
      `UPDATE trips SET driver_id = $1, updated_at = NOW() WHERE id = $2 RETURNING *`,
      [driverId, id]
    );
    return result.rows[0] || null;
  }

  static async updatePodUrl(id, podUrl) {
    const result = await pool.query(
      `UPDATE trips SET pod_url = $1, updated_at = NOW() WHERE id = $2 RETURNING *`,
      [podUrl, id]
    );
    return result.rows[0] || null;
  }

  // Moves POD through its review lifecycle. 'pending_verification' (a fresh upload met the
  // minimum count) always clears any prior rejection reason — a new submission shouldn't still
  // show the old complaint. 'verified'/'rejected' stamp who/when; verifiedBy is null for the
  // 'pending_verification' transition (nobody's reviewed it yet).
  static async setPodStatus(id, { status, rejectionReason = null, verifiedBy = null }) {
    const result = await pool.query(
      `UPDATE trips
       SET pod_status = $1,
           pod_rejection_reason = $2,
           pod_verified_at = CASE WHEN $1 IN ('verified', 'rejected') THEN NOW() ELSE pod_verified_at END,
           pod_verified_by = CASE WHEN $1 IN ('verified', 'rejected') THEN $3 ELSE pod_verified_by END,
           updated_at = NOW()
       WHERE id = $4
       RETURNING *`,
      [status, rejectionReason, verifiedBy, id]
    );
    return result.rows[0] || null;
  }

  // Razorpay QR payment collection — see RazorpayPaymentProvider.createQrCode. One active QR
  // per trip at a time; a fresh create call just overwrites whatever was here before.
  static async setRazorpayQrCode(id, { qrCodeId, imageUrl, status }) {
    const result = await pool.query(
      `UPDATE trips SET razorpay_qr_code_id = $1, razorpay_qr_image_url = $2, razorpay_qr_status = $3, updated_at = NOW()
       WHERE id = $4 RETURNING *`,
      [qrCodeId, imageUrl, status, id]
    );
    return result.rows[0] || null;
  }

  // Looked up by the Razorpay webhook, which only ever hands back the qr_code id, not a trip id.
  static async findByRazorpayQrCodeId(qrCodeId) {
    const result = await pool.query(`${SELECT_WITH_JOINS} WHERE tr.razorpay_qr_code_id = $1`, [qrCodeId]);
    return result.rows[0] || null;
  }

  // Razorpay Payment Link — how a WhatsApp-only customer (no app, no authenticated session) pays
  // remotely, as opposed to the in-person QR above. Same "one active link at a time, a fresh
  // create overwrites it" shape.
  static async setRazorpayPaymentLink(id, { linkId, url, status }) {
    const result = await pool.query(
      `UPDATE trips SET razorpay_payment_link_id = $1, razorpay_payment_link_url = $2, razorpay_payment_link_status = $3, updated_at = NOW()
       WHERE id = $4 RETURNING *`,
      [linkId, url, status, id]
    );
    return result.rows[0] || null;
  }

  // Looked up by the Razorpay webhook's payment_link.paid event, which only hands back the
  // payment_link id, not a trip id.
  static async findByRazorpayPaymentLinkId(linkId) {
    const result = await pool.query(`${SELECT_WITH_JOINS} WHERE tr.razorpay_payment_link_id = $1`, [linkId]);
    return result.rows[0] || null;
  }

  // The one trip (if any) waiting on THIS phone number to reply "Confirm"/"Reject" to a proof-
  // of-delivery message — used by whatsappBookingBot.js to route a plain-text reply to the right
  // trip, since a WhatsApp customer has no app screen to tap Approve/Reject on at all. Scoped to
  // source='whatsapp' bookings only — an app customer's POD approval stays app-only, unaffected.
  static async findPendingPodForPhone(phone) {
    const result = await pool.query(
      `${SELECT_WITH_JOINS} WHERE client.phone = $1 AND tr.pod_status = 'pending_verification' AND b.source = 'whatsapp'
       ORDER BY tr.created_at DESC LIMIT 1`,
      [phone]
    );
    return result.rows[0] || null;
  }

  static async updateLocation(id, { lat, lng }) {
    const result = await pool.query(
      `UPDATE trips SET current_lat = $1, current_lng = $2, updated_at = NOW() WHERE id = $3 RETURNING id, current_lat, current_lng`,
      [lat, lng, id]
    );
    return result.rows[0] || null;
  }

  // Toggling off clears maintenance_since too — there's nothing to "restore", the real status
  // column was never touched by this flag in the first place (see trip.controller.js's
  // toggleMaintenance).
  static async setMaintenance(id, underMaintenance) {
    const result = await pool.query(
      `UPDATE trips SET under_maintenance = $1, maintenance_since = CASE WHEN $1 THEN NOW() ELSE NULL END, updated_at = NOW()
       WHERE id = $2 RETURNING id, under_maintenance, maintenance_since`,
      [underMaintenance, id]
    );
    return result.rows[0] || null;
  }

  static async addTimelineStep(tripId, { step, done = true, occurredAt, position }) {
    const result = await pool.query(
      `INSERT INTO trip_timeline (trip_id, step, done, occurred_at, position)
       VALUES ($1, $2, $3, $4, $5) RETURNING id, trip_id, step, done, occurred_at, position`,
      [tripId, step, done, occurredAt || new Date(), position || 0]
    );
    return result.rows[0];
  }

  static async getTimeline(tripId) {
    const result = await pool.query(
      `SELECT id, step, done, occurred_at, position FROM trip_timeline
       WHERE trip_id = $1 ORDER BY position ASC, occurred_at ASC`,
      [tripId]
    );
    return result.rows;
  }

  // Used when a driver declines a not-yet-started trip — trip_timeline rows cascade-delete
  // with it (ON DELETE CASCADE), so the booking can be freshly reassigned to another driver
  // via the normal (non-reassignment) assignDriver path.
  static async remove(id) {
    await pool.query(`DELETE FROM trips WHERE id = $1`, [id]);
  }
}

module.exports = TripModel;
