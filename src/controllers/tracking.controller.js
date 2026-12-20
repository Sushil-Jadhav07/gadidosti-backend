const BoltTrackingProvider = require('../providers/tracking/BoltTrackingProvider');
const TrackingLastKnownModel = require('../models/trackingLastKnown.model');
const TruckModel = require('../models/truck.model');
const GpsOwnerDeviceModel = require('../models/gpsOwnerDevice.model');
const GpsPositionHistoryModel = require('../models/gpsPositionHistory.model');
const GpsAlertModel = require('../models/gpsAlert.model');
const GpsImmobilizeCommandModel = require('../models/gpsImmobilizeCommand.model');
const GpsOdometerOverrideModel = require('../models/gpsOdometerOverride.model');
const GpsDeviceOverrideModel = require('../models/gpsDeviceOverride.model');
const GpsShareLinkModel = require('../models/gpsShareLink.model');
const AuditLogModel = require('../models/auditLog.model');
const { getCachedAddress } = require('../services/addressCache');
const { deriveTripsAndStops, aggregatePositions, derivePortEvents } = require('../services/gpsTripDerivation');
const { successResponse, errorResponse } = require('../utils/response');
const logger = require('../utils/logger');

const provider = new BoltTrackingProvider();

// IST midnight for "today" — same UTC+5:30 offset-arithmetic convention already used elsewhere
// in this app (e.g. pricing.model.js's isNightTime), avoiding any dependency on the server's
// own configured timezone.
const istDayStart = (at = new Date()) => {
  const ist = new Date(at.getTime() + 5.5 * 60 * 60 * 1000);
  const istMidnightUtc = Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate(), 0, 0, 0);
  return new Date(istMidnightUtc - 5.5 * 60 * 60 * 1000);
};

const MAX_RANGE_DAYS = 31;
// Shared from/to parsing for every report endpoint — spec: defaults to today 00:00 IST to now,
// capped at 31 days, ISO-8601 with timezone.
const parseDateRange = (req) => {
  const now = new Date();
  let from = req.query.from ? new Date(req.query.from) : istDayStart(now);
  let to = req.query.to ? new Date(req.query.to) : now;
  if (Number.isNaN(from.getTime())) from = istDayStart(now);
  if (Number.isNaN(to.getTime())) to = now;
  const maxMs = MAX_RANGE_DAYS * 24 * 3600 * 1000;
  if (to.getTime() - from.getTime() > maxMs) from = new Date(to.getTime() - maxMs);
  return { from, to };
};

// null (unscoped) for admin/staff — they see every device, same as always. For a gps_owner, the
// set of device IMEIs an admin has explicitly granted (see Users.jsx's Device Access editor /
// GpsOwnerDeviceModel) — granted directly against the vendor's own device list, with no
// dependency on whether that device has been linked to one of our truck records.
const getAllowedImeis = async (req) => {
  if (req.user.role !== 'gps_owner') return null;
  const imeis = await GpsOwnerDeviceModel.findGrantedImeis(req.user.id);
  return new Set(imeis);
};

const IDLE_SPEED_KMPH_FOR_CURRENT_STOP = 5; // matches gpsTripDerivation's own IDLE_SPEED_KMPH

// Where/since-when a device has been sitting still, for the single-device detail view only —
// deliberately NOT computed for the fleet list (see withLinkedTruck's includeCurrentStop param),
// since it means an extra position-history query per device, too expensive to do for all ~25+
// devices on every 15s list poll.
//
// Deliberately NOT built on findStops (the Trip Report/Playback derivation) — confirmed live
// against a real parked device: once ignition is off, the vendor can keep reporting the exact
// same deviceFixTime across many consecutive polls (the GPS module sleeps rather than taking a
// fresh fix), so several of our own gps_position_history rows end up with an IDENTICAL
// recorded_at. findStops's duration math is a delta between the first and last row of a run —
// against frozen, non-advancing timestamps that collapses to ~0, which falls under its 2-minute
// minimum-stop-length cutoff and the whole stop gets silently dropped. This instead just walks
// backward from the latest reading while speed stays idle and reports the EARLIEST timestamp
// seen in that run as "since" — no minimum-duration cutoff, so a device that only just stopped
// still shows something, and frozen vendor timestamps only ever make the reported duration an
// underestimate, never a dropped result entirely.
const getCurrentStopInfo = async (device) => {
  const speed = Number(device.speed) || 0;
  if (speed > IDLE_SPEED_KMPH_FOR_CURRENT_STOP) return null;
  try {
    const positions = await GpsPositionHistoryModel.findByImeiInRange(
      device.deviceImei, new Date(Date.now() - 24 * 3600 * 1000), new Date()
    );
    if (!positions.length) return null;

    let i = positions.length - 1;
    while (i > 0 && (Number(positions[i - 1].speed) || 0) <= IDLE_SPEED_KMPH_FOR_CURRENT_STOP) i--;
    const since = positions[i].recorded_at;
    const last = positions[positions.length - 1];
    const durationSec = Math.max(0, Math.round((new Date(last.recorded_at) - new Date(since)) / 1000));
    const address = await getCachedAddress(last.latitude, last.longitude);
    return {
      address,
      lat: last.latitude != null ? Number(last.latitude) : null,
      lng: last.longitude != null ? Number(last.longitude) : null,
      since, durationSec,
    };
  } catch (err) {
    logger.warn(`getCurrentStopInfo: failed for ${device.deviceImei}: ${err.message}`);
    return null;
  }
};

// Merges "which of our trucks (if any) this device is linked to" onto a raw device reading —
// the Bolt vendor has no concept of our trucks at all, so this is the only place that join ever
// happens. Also where the 6 extra GPS-app device fields (odometer, today_km, fuel_pct, address,
// driver) get added — all additive, the original raw Bolt fields are kept as-is. Best-effort: a
// lookup failure just leaves the device without this extra info rather than failing the whole
// request over it. `includeCurrentStop` is opt-in (see getCurrentStopInfo's own comment) — only
// the single-device detail endpoints pass it.
const withLinkedTruck = async (device, { includeCurrentStop = false } = {}) => {
  if (!device?.deviceImei) return device;
  try {
    const truck = await TruckModel.findByGpsImei(device.deviceImei);
    const [address, odometerRange, immobilized, odometerOverride, deviceOverride, currentStop] = await Promise.all([
      getCachedAddress(device.latitude, device.longitude),
      GpsPositionHistoryModel.findFirstAndLastOdometerSince(device.deviceImei, istDayStart()),
      GpsImmobilizeCommandModel.isImmobilized(device.deviceImei),
      GpsOdometerOverrideModel.findByImei(device.deviceImei),
      GpsDeviceOverrideModel.findByImei(device.deviceImei),
      includeCurrentStop ? getCurrentStopInfo(device) : Promise.resolve(null),
    ]);
    const todayKm = (odometerRange?.first_odometer != null && odometerRange?.last_odometer != null)
      ? Math.max(0, Math.round((Number(odometerRange.last_odometer) - Number(odometerRange.first_odometer)) * 10) / 10)
      : 0;
    // The vendor sends fuel/soc as empty strings when no fuel sensor is fitted (confirmed live
    // against the real account — every device returned '' for both) — only surface a real number.
    const fuelRaw = device.fuel !== '' && device.fuel != null ? device.fuel : device.soc;
    const fuelPct = fuelRaw !== '' && fuelRaw != null && Number.isFinite(Number(fuelRaw)) ? Math.round(Number(fuelRaw)) : null;
    // totalDistance is in meters, not km — see gpsPollSweep.js for how this was confirmed.
    // Admin-set offset (gps_odometer_overrides) is added on top when present — a correction for
    // when the vendor's own reading is wrong (e.g. after a device swap), not a replacement value,
    // so it keeps being right as the vendor's raw reading keeps climbing day to day. today_km is
    // a same-day delta (see odometerRange above) and is deliberately NOT offset — a constant
    // addition to both ends of a delta cancels out on its own.
    const rawOdometer = Number.isFinite(Number(device.totalDistance)) ? Number(device.totalDistance) / 1000 : null;
    const odometer = rawOdometer != null
      ? Math.round((rawOdometer + Number(odometerOverride?.offset_km || 0)) * 10) / 10
      : null;
    // external_power is not a plain boolean despite the name — a real numeric reading (e.g.
    // 12.8) is the vehicle's actual voltage when external power is connected; see
    // gpsPollSweep.js's externalPowerIsOn for how this was confirmed against the live account.
    const voltageRaw = Number(device.external_power);
    const voltage = Number.isFinite(voltageRaw) && voltageRaw > 0 ? voltageRaw : null;

    return {
      ...device,
      // Admin-set display name/phone (gps_device_overrides) replace the vendor's own raw
      // name/phone outright — unlike odometer, these are plain text corrections, not an offset
      // on top of a number, so there's nothing to add; the override value just wins.
      name: deviceOverride?.display_name || device.name,
      phone: deviceOverride?.display_phone || device.phone,
      nameOverridden: !!deviceOverride?.display_name,
      phoneOverridden: !!deviceOverride?.display_phone,
      truckId: truck?.id || null,
      truckRegistration: truck?.registration || null,
      odometer,
      odometerOverridden: !!odometerOverride,
      todayKm,
      fuelPct,
      voltage,
      address,
      immobilized,
      currentStop,
      driver: truck?.driver_id ? { name: truck.driver_name || null, phone: truck.driver_phone || null } : null,
    };
  } catch (err) {
    logger.warn(`withLinkedTruck: extra-field lookup failed for ${device.deviceImei}: ${err.message}`);
    return { ...device, truckId: null, truckRegistration: null };
  }
};

// Best-effort cache warm — never blocks/fails the response over this, same "fire and forget"
// pattern NotificationModel.sendPush already uses for push delivery.
const cacheDevice = (device) => {
  if (!device?.deviceImei) return;
  TrackingLastKnownModel.upsert({
    deviceImei: device.deviceImei,
    deviceName: device.name,
    latitude: device.latitude,
    longitude: device.longitude,
    speed: device.speed,
    course: device.course,
    ignition: device.ignition,
    raw: device,
  }).catch((err) => logger.warn(`tracking_last_known upsert failed: ${err.message}`));
};

// Reshapes a cached row back into the same field names the live Bolt response uses, so the
// frontend (Tracking.jsx/TrackingDetail.jsx) doesn't need to branch on where the data came
// from — just check `source`/`lastSeenAt` to show the "last seen" fallback banner.
const projectCached = (row) => ({
  deviceImei: row.device_imei,
  name: row.device_name,
  latitude: row.latitude,
  longitude: row.longitude,
  speed: row.speed,
  course: row.course,
  ignition: row.ignition,
  status: 'offline',
  lastUpdate: row.recorded_at,
  ...(row.raw || {}),
  source: 'cached',
  lastSeenAt: row.recorded_at,
});

// ─── GET /api/tracking/devices ────────────────────────────────────────────────
// Admin/staff: the full device list, fleet-wide, unchanged. gps_owner: filtered down to only
// the devices linked to trucks an admin has explicitly granted them (see getAllowedImeis) — a
// gps_owner account sees nothing outside that set, not the whole fleet.
const listDevices = async (req, res, next) => {
  try {
    const allowedImeis = await getAllowedImeis(req);
    const devices = await provider.getAllDevices();
    if (devices === null) {
      // Vendor call failed — fall back to whatever positions we've cached from earlier
      // successful polls, rather than showing nothing at all.
      const cached = await TrackingLastKnownModel.findAll();
      if (!cached.length) return errorResponse(res, 502, 'Failed to fetch devices from the tracking provider');
      let withTrucks = await Promise.all(cached.map(projectCached).map(withLinkedTruck));
      if (allowedImeis) withTrucks = withTrucks.filter((d) => allowedImeis.has(d.deviceImei));
      return successResponse(res, 200, 'Devices fetched (cached — live tracking unavailable)', { devices: withTrucks, source: 'cached' });
    }
    devices.forEach(cacheDevice);
    let withTrucks = await Promise.all(devices.map(withLinkedTruck));
    if (allowedImeis) withTrucks = withTrucks.filter((d) => allowedImeis.has(d.deviceImei));
    return successResponse(res, 200, 'Devices fetched', { devices: withTrucks });
  } catch (err) {
    next(err);
  }
};

// A gps_owner guessing/typing a URL for an IMEI outside their granted set gets exactly the same
// 404 as a genuinely nonexistent device — never a 403, so this never confirms a device DOES
// exist on the fleet, just that it isn't reachable here.
const assertAllowed = async (req, device) => {
  if (!device) return device;
  const allowedImeis = await getAllowedImeis(req);
  if (allowedImeis && !allowedImeis.has(device.deviceImei)) return null;
  return device;
};

// ─── GET /api/tracking/devices/name/:name ─────────────────────────────────────
const getDeviceByName = async (req, res, next) => {
  try {
    const device = await provider.getDeviceByName(req.params.name);
    if (!device) {
      const cached = await TrackingLastKnownModel.findByName(req.params.name);
      if (!cached) return errorResponse(res, 404, 'Device not found');
      const withTruck = await assertAllowed(req, await withLinkedTruck(projectCached(cached), { includeCurrentStop: true }));
      if (!withTruck) return errorResponse(res, 404, 'Device not found');
      return successResponse(res, 200, 'Device fetched (cached — live tracking unavailable)', { device: withTruck });
    }
    cacheDevice(device);
    const withTruck = await assertAllowed(req, await withLinkedTruck(device, { includeCurrentStop: true }));
    if (!withTruck) return errorResponse(res, 404, 'Device not found');
    return successResponse(res, 200, 'Device fetched', { device: withTruck });
  } catch (err) {
    next(err);
  }
};

// ─── GET /api/tracking/devices/imei/:imei ─────────────────────────────────────
const getDeviceByImei = async (req, res, next) => {
  try {
    const device = await provider.getDeviceByImei(req.params.imei);
    if (!device) {
      const cached = await TrackingLastKnownModel.findByImei(req.params.imei);
      if (!cached) return errorResponse(res, 404, 'Device not found');
      const withTruck = await assertAllowed(req, await withLinkedTruck(projectCached(cached), { includeCurrentStop: true }));
      if (!withTruck) return errorResponse(res, 404, 'Device not found');
      return successResponse(res, 200, 'Device fetched (cached — live tracking unavailable)', { device: withTruck });
    }
    cacheDevice(device);
    const withTruck = await assertAllowed(req, await withLinkedTruck(device, { includeCurrentStop: true }));
    if (!withTruck) return errorResponse(res, 404, 'Device not found');
    return successResponse(res, 200, 'Device fetched', { device: withTruck });
  } catch (err) {
    next(err);
  }
};

const MIN_SHARE_MINUTES = 1;
const MAX_SHARE_MINUTES = 4320; // 3 days — the longest option the app's Share sheet offers

// ─── POST /api/tracking/devices/:imei/share-link ───────────────────────────────
// Same access as GET /api/tracking/devices/imei/:imei (live+cache fallback, gps_owner scoped to
// their granted set) — a share link can only ever be created for a device the caller could
// already view, so this never leaks the existence of a device outside that. A fresh token is
// minted every call (see GpsShareLinkModel's own comment for why, unlike the booking tracking
// link's lazy-reuse) — the caller is expected to send whichever one comes back, not cache it.
const createDeviceShareLink = async (req, res, next) => {
  try {
    const { imei } = req.params;
    const validMinutes = Number(req.body?.valid_minutes);
    if (!Number.isFinite(validMinutes) || validMinutes < MIN_SHARE_MINUTES || validMinutes > MAX_SHARE_MINUTES) {
      return errorResponse(res, 422, `valid_minutes must be between ${MIN_SHARE_MINUTES} and ${MAX_SHARE_MINUTES}`);
    }

    const device = await provider.getDeviceByImei(imei);
    if (!device) {
      const cached = await TrackingLastKnownModel.findByImei(imei);
      if (!cached || !(await assertAllowed(req, projectCached(cached)))) return errorResponse(res, 404, 'Device not found');
    } else if (!(await assertAllowed(req, device))) {
      return errorResponse(res, 404, 'Device not found');
    }

    const expiresAt = new Date(Date.now() + validMinutes * 60 * 1000);
    const link = await GpsShareLinkModel.create({ deviceImei: imei, createdBy: req.user.id, expiresAt });
    const baseUrl = (process.env.CLIENT_WEB_BASE_URL || 'https://client.gadidost.com').replace(/\/+$/, '');

    return successResponse(res, 200, 'Tracking link created', {
      token: link.token, shareUrl: `${baseUrl}/v/${link.token}`, expiresAt: link.expires_at,
    });
  } catch (err) {
    next(err);
  }
};

// ─── GET /api/track/device/:token ──────────────────────────────────────────────
// Public, unauthenticated — the landing endpoint the share link above points at (via
// gadidosti-client's /v/:token page), same "anyone holding the link can see it" reasoning as
// GET /api/track/:token's booking counterpart. Deliberately narrow: only what the vehicle Share
// sheet actually needs to show a live map, never the IMEI, SIM/phone, driver, or any history —
// an expired or unknown token gets exactly the same 404, never confirming which it was.
const getPublicDeviceTracking = async (req, res, next) => {
  try {
    const link = await GpsShareLinkModel.findValidByToken(req.params.token);
    if (!link) return errorResponse(res, 404, 'Tracking link not found or expired');

    let device = await provider.getDeviceByImei(link.device_imei);
    if (!device) {
      const cached = await TrackingLastKnownModel.findByImei(link.device_imei);
      if (!cached) return errorResponse(res, 404, 'Tracking link not found or expired');
      device = projectCached(cached);
    }

    const [truck, address] = await Promise.all([
      TruckModel.findByGpsImei(link.device_imei),
      getCachedAddress(device.latitude, device.longitude),
    ]);

    return successResponse(res, 200, 'Location fetched', {
      registration: truck?.registration || device.name || null,
      latitude: device.latitude != null ? Number(device.latitude) : null,
      longitude: device.longitude != null ? Number(device.longitude) : null,
      speed: device.speed != null ? Number(device.speed) : null,
      course: device.course != null ? Number(device.course) : null,
      status: device.status || null,
      address,
      lastUpdate: device.lastUpdate || null,
      expiresAt: link.expires_at,
    });
  } catch (err) {
    next(err);
  }
};

// ─── PATCH /api/tracking/devices/:imei/link-truck ─────────────────────────────
// admin/staff only (see tracking.routes.js) — which physical device belongs to which truck is a
// fleet-management concern, entirely separate from which devices a given gps_owner is allowed to
// SEE (that's GpsOwnerDeviceModel/Users.jsx's Device Access editor, granted straight by IMEI, no
// dependency on this link at all). A gps_owner that could freely relink devices would undermine
// its own visibility scoping anyway, which is why this stays admin/staff only regardless.
// Links (or, with registration omitted/blank, unlinks) a GPS tracker IMEI to one of our own
// trucks by registration number — a plain text lookup rather than a full truck picker, since
// there's no separate truck-browsing page this flow needs to duplicate. The IMEI itself comes
// from the URL (the device the admin is already looking at), never hand-typed twice.
const linkDeviceToTruck = async (req, res, next) => {
  try {
    const { imei } = req.params;
    const { registration } = req.body;

    if (!registration || !String(registration).trim()) {
      const existing = await TruckModel.findByGpsImei(imei);
      if (!existing) return successResponse(res, 200, 'No truck was linked to this device', { truck: null });
      const truck = await TruckModel.setGpsDevice(existing.id, { imei: null, name: null });
      await AuditLogModel.log({
        userId: req.user.id, action: 'GPS_DEVICE_UNLINKED', entity: 'trucks', entityId: truck.id,
        meta: { imei }, ipAddress: req.ip,
      });
      return successResponse(res, 200, 'Device unlinked', { truck: null });
    }

    const truck = await TruckModel.findByRegistration(String(registration).trim());
    if (!truck) return errorResponse(res, 404, 'No truck found with this registration number');

    // A device can only ever be linked to one truck — if it's currently claimed by a different
    // one, that link is cleared first so the unique index never has to reject this outright with
    // an opaque DB error; the caller just sees the device move instead.
    const previousOwner = await TruckModel.findByGpsImei(imei);
    if (previousOwner && previousOwner.id !== truck.id) {
      await TruckModel.setGpsDevice(previousOwner.id, { imei: null, name: null });
    }

    const device = await provider.getDeviceByImei(imei);
    const updated = await TruckModel.setGpsDevice(truck.id, { imei, name: device?.name || null });

    await AuditLogModel.log({
      userId: req.user.id, action: 'GPS_DEVICE_LINKED', entity: 'trucks', entityId: truck.id,
      meta: { imei, registration: truck.registration }, ipAddress: req.ip,
    });

    return successResponse(res, 200, 'Device linked to truck', {
      truck: { id: updated.id, registration: updated.registration },
    });
  } catch (err) {
    if (err.code === '23505') return errorResponse(res, 409, 'This device is already linked to another truck');
    next(err);
  }
};

// Every allowed device's own imei list — admin/staff get the live vendor list (or, if that
// call fails, whatever's cached); gps_owner is restricted to their granted set regardless.
const listAllowedImeis = async (req) => {
  const allowedImeis = await getAllowedImeis(req);
  if (allowedImeis) return [...allowedImeis];
  const devices = await provider.getAllDevices();
  if (devices) return devices.map((d) => d.deviceImei).filter(Boolean);
  const cached = await TrackingLastKnownModel.findAll();
  return cached.map((r) => r.device_imei);
};

// ─── GET /api/tracking/reports/trips ──────────────────────────────────────────
// One summary row per allowed vehicle for the range — trips/stops derived from
// gps_position_history via gpsTripDerivation.js (no vendor trip API exists to call instead).
const getTripReportSummary = async (req, res, next) => {
  try {
    const { from, to } = parseDateRange(req);
    const imeis = await listAllowedImeis(req);

    const report = await Promise.all(imeis.map(async (imei) => {
      const [positions, alerts, truck] = await Promise.all([
        GpsPositionHistoryModel.findByImeiInRange(imei, from, to),
        GpsAlertModel.findByImeiInRange(imei, from, to),
        TruckModel.findByGpsImei(imei),
      ]);
      const { trips } = deriveTripsAndStops(positions, alerts);
      return {
        imei,
        truckRegistration: truck?.registration || null,
        driver: truck?.driver_name || null,
        trips: trips.length,
        km: Math.round(trips.reduce((s, t) => s + t.km, 0) * 10) / 10,
        running_sec: trips.reduce((s, t) => s + t.runningSec, 0),
        idle_sec: trips.reduce((s, t) => s + t.idleSec, 0),
        avg_speed: trips.length ? Math.round(trips.reduce((s, t) => s + t.avgSpeed, 0) / trips.length) : 0,
        max_speed: trips.reduce((m, t) => Math.max(m, t.maxSpeed), 0),
        overspeed_count: trips.reduce((s, t) => s + t.overspeedCount, 0),
        alerts: trips.reduce((s, t) => s + t.alertsCount, 0),
      };
    }));
    return successResponse(res, 200, 'Trip report fetched', { report });
  } catch (err) {
    next(err);
  }
};

// ─── GET /api/tracking/reports/trips/:imei ────────────────────────────────────
// One entry per actual derived trip for this one vehicle.
const getTripReportForDevice = async (req, res, next) => {
  try {
    const { imei } = req.params;
    const allowedImeis = await getAllowedImeis(req);
    if (allowedImeis && !allowedImeis.has(imei)) return errorResponse(res, 404, 'Device not found');

    const { from, to } = parseDateRange(req);
    const [positions, alerts, truck] = await Promise.all([
      GpsPositionHistoryModel.findByImeiInRange(imei, from, to),
      GpsAlertModel.findByImeiInRange(imei, from, to),
      TruckModel.findByGpsImei(imei),
    ]);
    const { trips } = deriveTripsAndStops(positions, alerts);

    const withLocations = await Promise.all(trips.map(async (t) => ({
      no: t.no,
      driver: truck?.driver_name || null,
      start_time: t.startTime,
      end_time: t.endTime,
      start_odometer: t.startOdometerKm,
      end_odometer: t.endOdometerKm,
      start_location: { address: await getCachedAddress(t.startLatitude, t.startLongitude), lat: t.startLatitude, lng: t.startLongitude },
      end_location: { address: await getCachedAddress(t.endLatitude, t.endLongitude), lat: t.endLatitude, lng: t.endLongitude },
      running_sec: t.runningSec,
      // No separate "ignition off but not yet a trip-break" concept exists in the derivation —
      // idle_sec and stop_sec both reflect the same "stationary within this trip" time.
      idle_sec: t.idleSec,
      stop_sec: t.idleSec,
      km: t.km,
      avg_speed: t.avgSpeed,
      max_speed: t.maxSpeed,
      alerts: t.alertsCount,
      overspeed_count: t.overspeedCount,
    })));
    return successResponse(res, 200, 'Trip list fetched', { trips: withLocations });
  } catch (err) {
    next(err);
  }
};

// Alert types our own poll-diffing in gpsPollSweep.js can never produce (no vendor history for
// them on the old endpoint) — only ever sourced from Roadcast's native v2 /alerts endpoint. See
// mergeVendorAlerts below.
const VENDOR_ONLY_ALERT_TYPES = new Set([
  'geofence_in', 'geofence_out', 'harsh_braking', 'tamper', 'power_off', 'power_restored',
  'harsh_acceleration', 'harsh_cornering', 'crash', 'fatigue', 'door', 'parking', 'vibration',
]);

// Live read-through merge of vendor-native alert types alongside our own derived ones — not
// persisted into gps_alerts (that table has no vendor-alert-id column and no unique constraint,
// so storing these would need new dedup machinery this doesn't need; this is a report-style,
// not-frequently-polled endpoint, same as the rest of this merge). No-op (returns `ours`
// unchanged) when ROADCAST_V2_BASE_URL isn't configured.
const mergeVendorAlerts = async (ours, imeis, dateStr) => {
  if (!BoltTrackingProvider.v2Configured()) return ours;
  const vendorRows = await provider.getAlerts({ deviceImeis: imeis, date: dateStr });
  if (!vendorRows) return ours;

  const extra = await Promise.all(
    vendorRows
      .filter((r) => VENDOR_ONLY_ALERT_TYPES.has(r.type))
      .map(async (r) => {
        const truck = await TruckModel.findByGpsImei(r.imei);
        return {
          imei: r.imei,
          truckRegistration: truck?.registration || null,
          type: r.type,
          time: r.time,
          location: { address: r.location?.address ?? null, lat: r.location?.lat ?? null, lng: r.location?.lng ?? null },
          value: r.value ?? null,
        };
      })
  );
  return [...ours, ...extra].sort((a, b) => new Date(b.time) - new Date(a.time));
};

// ─── GET /api/tracking/alerts?date=YYYY-MM-DD ─────────────────────────────────
const getAlerts = async (req, res, next) => {
  try {
    const dateStr = req.query.date || istDateStr(istDayStart());
    const dayStart = new Date(`${dateStr}T00:00:00+05:30`);
    if (Number.isNaN(dayStart.getTime())) return errorResponse(res, 422, 'Invalid date — expected YYYY-MM-DD');
    const dayEnd = new Date(dayStart.getTime() + 24 * 3600 * 1000 - 1);

    const imeis = await listAllowedImeis(req);
    const rows = await GpsAlertModel.findForImeisOnDate(imeis, dayStart, dayEnd);
    const ours = await Promise.all(rows.map(async (a) => {
      const truck = await TruckModel.findByGpsImei(a.device_imei);
      return {
        imei: a.device_imei,
        truckRegistration: truck?.registration || null,
        type: a.type,
        time: a.occurred_at,
        location: {
          address: await getCachedAddress(a.latitude, a.longitude),
          lat: a.latitude != null ? Number(a.latitude) : null,
          lng: a.longitude != null ? Number(a.longitude) : null,
        },
        value: a.value,
      };
    }));
    const alerts = await mergeVendorAlerts(ours, imeis, dateStr);
    return successResponse(res, 200, 'Alerts fetched', { alerts });
  } catch (err) {
    next(err);
  }
};

// ─── GET /api/tracking/devices/:imei/history?from=&to=&interval_sec= ─────────────────────────
// Playback — raw points (optionally thinned to interval_sec apart) plus stops/trips/km/alerts
// totals for the range, all from gps_position_history/gps_alerts via the same derivation trip
// report uses, so the two screens can never disagree about what counts as a trip/stop.
const getDeviceHistory = async (req, res, next) => {
  try {
    const { imei } = req.params;
    const allowedImeis = await getAllowedImeis(req);
    if (allowedImeis && !allowedImeis.has(imei)) return errorResponse(res, 404, 'Device not found');

    const { from, to } = parseDateRange(req);
    const intervalSec = req.query.interval_sec ? Math.max(1, parseInt(req.query.interval_sec, 10)) : null;

    const [positions, alerts] = await Promise.all([
      GpsPositionHistoryModel.findByImeiInRange(imei, from, to),
      GpsAlertModel.findByImeiInRange(imei, from, to),
    ]);
    const { trips, stops } = deriveTripsAndStops(positions, alerts);

    let points = positions;
    if (intervalSec) {
      points = [];
      let lastT = null;
      for (const p of positions) {
        const t = new Date(p.recorded_at).getTime();
        if (lastT == null || (t - lastT) / 1000 >= intervalSec) {
          points.push(p);
          lastT = t;
        }
      }
    }

    return successResponse(res, 200, 'History fetched', {
      points: points.map((p) => ({
        lat: p.latitude != null ? Number(p.latitude) : null,
        lng: p.longitude != null ? Number(p.longitude) : null,
        time: p.recorded_at,
        speed: p.speed != null ? Number(p.speed) : null,
        course: p.course != null ? Number(p.course) : null,
        ignition: p.ignition,
      })),
      stops: stops.map((s) => ({ lat: s.latitude, lng: s.longitude, arrival: s.arrival, duration_sec: s.durationSec })),
      trips: trips.length,
      km: Math.round(trips.reduce((s, t) => s + t.km, 0) * 10) / 10,
      alerts: alerts.length,
    });
  } catch (err) {
    next(err);
  }
};

// Splits [from, to) into IST calendar-day buckets — Travel Summary/Distance Report's per-day
// breakdown both walk these.
const istDateStr = (d) => new Date(d.getTime() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
const istDayRanges = (from, to) => {
  const ranges = [];
  let cursor = istDayStart(from);
  while (cursor < to) {
    const next = new Date(cursor.getTime() + 24 * 3600 * 1000);
    const end = next < to ? next : to;
    ranges.push({ date: istDateStr(cursor), start: cursor < from ? from : cursor, end });
    cursor = next;
  }
  return ranges;
};

const buildTravelRow = async (imei, from, to) => {
  const [positions, truck, alerts] = await Promise.all([
    GpsPositionHistoryModel.findByImeiInRange(imei, from, to),
    TruckModel.findByGpsImei(imei),
    GpsAlertModel.findByImeiInRange(imei, from, to),
  ]);
  const agg = aggregatePositions(positions, from, to);
  const [startAddr, endAddr] = await Promise.all([
    getCachedAddress(agg.startLatitude, agg.startLongitude),
    getCachedAddress(agg.endLatitude, agg.endLongitude),
  ]);
  return {
    imei,
    truckRegistration: truck?.registration || null,
    company: truck?.company_name || null,
    km: agg.km,
    running_sec: agg.runningSec, idle_sec: agg.idleSec, stop_sec: agg.stopSec, inactive_sec: agg.inactiveSec,
    start_odometer: agg.startOdometerKm, end_odometer: agg.endOdometerKm,
    start_location: { address: startAddr, lat: agg.startLatitude, lng: agg.startLongitude },
    end_location: { address: endAddr, lat: agg.endLatitude, lng: agg.endLongitude },
    avg_speed: agg.avgSpeed, max_speed: agg.maxSpeed,
    alerts: alerts.length,
  };
};

// ─── GET /api/tracking/reports/travel ─────────────────────────────────────────
const getTravelSummary = async (req, res, next) => {
  try {
    const { from, to } = parseDateRange(req);
    const imeis = await listAllowedImeis(req);
    const report = await Promise.all(imeis.map((imei) => buildTravelRow(imei, from, to)));
    return successResponse(res, 200, 'Travel summary fetched', { report });
  } catch (err) {
    next(err);
  }
};

// ─── GET /api/tracking/reports/travel/:imei/days ──────────────────────────────
const getTravelSummaryDays = async (req, res, next) => {
  try {
    const { imei } = req.params;
    const allowedImeis = await getAllowedImeis(req);
    if (allowedImeis && !allowedImeis.has(imei)) return errorResponse(res, 404, 'Device not found');
    const { from, to } = parseDateRange(req);
    const days = await Promise.all(istDayRanges(from, to).map(async (r) => ({
      date: r.date, ...(await buildTravelRow(imei, r.start, r.end)),
    })));
    return successResponse(res, 200, 'Travel summary fetched', { days });
  } catch (err) {
    next(err);
  }
};

// ─── GET /api/tracking/reports/stoppage ───────────────────────────────────────
const getStoppageSummary = async (req, res, next) => {
  try {
    const { from, to } = parseDateRange(req);
    const imeis = await listAllowedImeis(req);
    const report = await Promise.all(imeis.map(async (imei) => {
      const [positions, truck] = await Promise.all([
        GpsPositionHistoryModel.findByImeiInRange(imei, from, to),
        TruckModel.findByGpsImei(imei),
      ]);
      const { stops } = deriveTripsAndStops(positions, []);
      const agg = aggregatePositions(positions, from, to);
      return {
        imei, truckRegistration: truck?.registration || null, company: truck?.company_name || null,
        total_stops: stops.length,
        stop_sec: stops.reduce((s, st) => s + st.durationSec, 0),
        running_sec: agg.runningSec, idle_sec: agg.idleSec,
        km: agg.km, avg_speed: agg.avgSpeed, max_speed: agg.maxSpeed,
      };
    }));
    return successResponse(res, 200, 'Stoppage report fetched', { report });
  } catch (err) {
    next(err);
  }
};

// ─── GET /api/tracking/reports/stoppage/:imei ─────────────────────────────────
// Index 0 is the range's own starting point (per the spec), 1 onward are the actual numbered
// stops from gpsTripDerivation's findStops (reused — same definition Playback uses).
const getStoppageForDevice = async (req, res, next) => {
  try {
    const { imei } = req.params;
    const allowedImeis = await getAllowedImeis(req);
    if (allowedImeis && !allowedImeis.has(imei)) return errorResponse(res, 404, 'Device not found');
    const { from, to } = parseDateRange(req);
    const positions = await GpsPositionHistoryModel.findByImeiInRange(imei, from, to);
    const { stops } = deriveTripsAndStops(positions, []);

    const withLocations = await Promise.all(stops.map(async (s) => ({
      index: s.index,
      location: { address: await getCachedAddress(s.latitude, s.longitude), lat: s.latitude, lng: s.longitude },
      arrival: s.arrival, departure: s.departure,
      duration_sec: s.durationSec, km: s.km, running_sec: s.runningSec,
      alerts: 0,
    })));

    const startRow = positions[0];
    const startEntry = startRow ? {
      index: 0,
      location: { address: await getCachedAddress(startRow.latitude, startRow.longitude), lat: startRow.latitude != null ? Number(startRow.latitude) : null, lng: startRow.longitude != null ? Number(startRow.longitude) : null },
      arrival: startRow.recorded_at, departure: startRow.recorded_at, duration_sec: 0, km: 0, running_sec: 0, alerts: 0,
    } : null;

    return successResponse(res, 200, 'Stops fetched', { stops: startEntry ? [startEntry, ...withLocations] : withLocations });
  } catch (err) {
    next(err);
  }
};

// ─── GET /api/tracking/reports/distance ───────────────────────────────────────
const getDistanceReport = async (req, res, next) => {
  try {
    const { from, to } = parseDateRange(req);
    const imeis = await listAllowedImeis(req);
    const report = await Promise.all(imeis.map(async (imei) => {
      const [truck, days] = await Promise.all([
        TruckModel.findByGpsImei(imei),
        Promise.all(istDayRanges(from, to).map(async (r) => {
          const positions = await GpsPositionHistoryModel.findByImeiInRange(imei, r.start, r.end);
          const agg = aggregatePositions(positions, r.start, r.end);
          return { date: r.date, km: agg.km };
        })),
      ]);
      return { imei, truckRegistration: truck?.registration || null, km: Math.round(days.reduce((s, d) => s + d.km, 0) * 10) / 10, days };
    }));
    return successResponse(res, 200, 'Distance report fetched', { report });
  } catch (err) {
    next(err);
  }
};

// IGN -> ignition, Power -> external_power — the only two ports gps_position_history actually
// captures (see derivePortEvents in gpsTripDerivation.js for why AC/Door/Seatbelt/GPS aren't
// here — known gap, not fabricated).
const PORT_FIELDS = { IGN: 'ignition', Power: 'external_power' };

// ─── GET /api/tracking/reports/ports ──────────────────────────────────────────
const getPortReport = async (req, res, next) => {
  try {
    const dateStr = req.query.date;
    const dayStart = dateStr ? new Date(`${dateStr}T00:00:00+05:30`) : istDayStart();
    if (Number.isNaN(dayStart.getTime())) return errorResponse(res, 422, 'Invalid date — expected YYYY-MM-DD');
    const dayEnd = new Date(dayStart.getTime() + 24 * 3600 * 1000);

    const imeis = await listAllowedImeis(req);
    const report = await Promise.all(imeis.map(async (imei) => {
      const [positions, truck] = await Promise.all([
        GpsPositionHistoryModel.findByImeiInRange(imei, dayStart, dayEnd),
        TruckModel.findByGpsImei(imei),
      ]);
      const ports = Object.entries(PORT_FIELDS).map(([portName, field]) => {
        const events = derivePortEvents(positions, field);
        const on = events.filter((e) => e.on);
        const off = events.filter((e) => !e.on);
        return {
          port: portName,
          on_count: on.length, on_sec: on.reduce((s, e) => s + e.durationSec, 0),
          off_count: off.length, off_sec: off.reduce((s, e) => s + e.durationSec, 0),
        };
      });
      return { imei, truckRegistration: truck?.registration || null, ports };
    }));
    return successResponse(res, 200, 'Port report fetched', { report });
  } catch (err) {
    next(err);
  }
};

// ─── GET /api/tracking/reports/ports/:imei?date=&port= ────────────────────────
const getPortEventsForDevice = async (req, res, next) => {
  try {
    const { imei } = req.params;
    const allowedImeis = await getAllowedImeis(req);
    if (allowedImeis && !allowedImeis.has(imei)) return errorResponse(res, 404, 'Device not found');

    const port = req.query.port;
    const field = PORT_FIELDS[port];
    if (!field) return errorResponse(res, 422, `port must be one of: ${Object.keys(PORT_FIELDS).join(', ')} (AC/Door/Seatbelt/GPS aren't reported by the vendor on this account)`);

    const dateStr = req.query.date;
    const dayStart = dateStr ? new Date(`${dateStr}T00:00:00+05:30`) : istDayStart();
    if (Number.isNaN(dayStart.getTime())) return errorResponse(res, 422, 'Invalid date — expected YYYY-MM-DD');
    const dayEnd = new Date(dayStart.getTime() + 24 * 3600 * 1000);

    const positions = await GpsPositionHistoryModel.findByImeiInRange(imei, dayStart, dayEnd);
    const events = derivePortEvents(positions, field);
    const withLocations = await Promise.all(events.map(async (e) => ({
      on: e.on, from: e.from, to: e.to, duration_sec: e.durationSec,
      from_location: { address: await getCachedAddress(e.fromLatitude, e.fromLongitude), lat: e.fromLatitude, lng: e.fromLongitude },
      to_location: { address: await getCachedAddress(e.toLatitude, e.toLongitude), lat: e.toLatitude, lng: e.toLongitude },
    })));
    return successResponse(res, 200, 'Port events fetched', { events: withLocations });
  } catch (err) {
    next(err);
  }
};

// ─── GET /api/tracking/expiry ──────────────────────────────────────────────────
const getExpiry = async (req, res, next) => {
  try {
    const imeis = await listAllowedImeis(req);
    const expiry = await Promise.all(imeis.map(async (imei) => {
      const truck = await TruckModel.findByGpsImei(imei);
      const expiresAt = truck?.gps_expiry_date || null;
      let status = 'inactive'; // no expiry date on file at all
      if (expiresAt) {
        const daysLeft = (new Date(expiresAt).getTime() - Date.now()) / (24 * 3600 * 1000);
        status = daysLeft < 0 ? 'expired' : daysLeft <= 30 ? 'soon_expired' : 'active';
      }
      return { imei, truckRegistration: truck?.registration || null, expires_at: expiresAt, status };
    }));
    return successResponse(res, 200, 'Expiry fetched', { expiry });
  } catch (err) {
    next(err);
  }
};

// ─── PATCH /api/admin/tracking/devices/:imei/expiry ───────────────────────────
// Admin-only — no vendor/subscription table exists for this (confirmed, entirely new), so
// there's nothing to default it from; admin sets it by hand per device.
const setDeviceExpiry = async (req, res, next) => {
  try {
    const { imei } = req.params;
    const { expires_at } = req.body;
    if (!expires_at || Number.isNaN(new Date(expires_at).getTime())) return errorResponse(res, 422, 'expires_at must be a valid date');

    const truck = await TruckModel.findByGpsImei(imei);
    if (!truck) return errorResponse(res, 404, 'No truck is linked to this device');
    const updated = await TruckModel.setGpsExpiry(truck.id, expires_at);

    await AuditLogModel.log({ userId: req.user.id, action: 'GPS_EXPIRY_SET', entity: 'trucks', entityId: truck.id, meta: { imei, expires_at }, ipAddress: req.ip });
    return successResponse(res, 200, 'Expiry updated', { imei, truckRegistration: updated.registration, expires_at: updated.gps_expiry_date });
  } catch (err) {
    next(err);
  }
};

// ─── PATCH /api/tracking/devices/:imei/odometer ───────────────────────────────
// Admin only (not staff, not gps_owner — see tracking.routes.js) — a correction for when the
// vendor's own odometer reading is wrong (e.g. after a device swap/reset), stored as an offset
// (not an absolute value) so it keeps being correct as the vendor's raw reading keeps climbing —
// see GpsOdometerOverrideModel and withLinkedTruck's own comment for how the offset gets applied
// on every read.
const setDeviceOdometer = async (req, res, next) => {
  try {
    const { imei } = req.params;
    const { odometer_km: odometerKm } = req.body;
    if (odometerKm == null || !Number.isFinite(Number(odometerKm)) || Number(odometerKm) < 0) {
      return errorResponse(res, 422, 'odometer_km must be a non-negative number');
    }

    let rawTotalDistanceM = (await provider.getDeviceByImei(imei))?.totalDistance;
    if (!Number.isFinite(Number(rawTotalDistanceM))) {
      const cached = await TrackingLastKnownModel.findByImei(imei);
      rawTotalDistanceM = cached?.raw?.totalDistance;
    }
    if (!Number.isFinite(Number(rawTotalDistanceM))) {
      return errorResponse(res, 502, "Could not read this device's current odometer from the GPS vendor — try again shortly.");
    }

    const rawOdometerKm = Number(rawTotalDistanceM) / 1000;
    const offsetKm = Math.round((Number(odometerKm) - rawOdometerKm) * 100) / 100;
    await GpsOdometerOverrideModel.upsert(imei, offsetKm, req.user.id);

    await AuditLogModel.log({
      userId: req.user.id, action: 'GPS_ODOMETER_OVERRIDDEN', entity: 'gps_odometer_overrides', entityId: null,
      meta: { imei, odometer_km: Number(odometerKm), raw_odometer_km: Math.round(rawOdometerKm * 10) / 10, offset_km: offsetKm },
      ipAddress: req.ip,
    });

    return successResponse(res, 200, 'Odometer updated', { imei, odometer_km: Math.round(Number(odometerKm) * 10) / 10 });
  } catch (err) {
    next(err);
  }
};

// ─── PATCH /api/tracking/devices/:imei/override ───────────────────────────────
// Admin/staff only — corrects the tracker's display name/phone when the vendor's own value is
// wrong or unhelpful (e.g. inconsistent formatting like "HR 63D 0385" vs "HR63D2758"). Either
// field can be sent alone — see GpsDeviceOverrideModel.upsert's own COALESCE for why the other
// one is left untouched rather than cleared.
const setDeviceOverride = async (req, res, next) => {
  try {
    const { imei } = req.params;
    const { display_name: displayName, display_phone: displayPhone } = req.body;
    if (!displayName?.trim() && !displayPhone?.trim()) {
      return errorResponse(res, 422, 'Provide display_name and/or display_phone');
    }

    const updated = await GpsDeviceOverrideModel.upsert(
      imei, { displayName: displayName?.trim(), displayPhone: displayPhone?.trim() }, req.user.id
    );

    await AuditLogModel.log({
      userId: req.user.id, action: 'GPS_DEVICE_OVERRIDDEN', entity: 'gps_device_overrides', entityId: null,
      meta: { imei, display_name: updated.display_name, display_phone: updated.display_phone },
      ipAddress: req.ip,
    });

    return successResponse(res, 200, 'Device updated', {
      imei, display_name: updated.display_name, display_phone: updated.display_phone,
    });
  } catch (err) {
    next(err);
  }
};

// ─── POST /api/tracking/devices/:imei/immobilize ──────────────────────────────
// Admin/staff only (safety-critical, and the only roles with the full fleet in view).
// Deliberately gated separately from ROADCAST_V2_BASE_URL/v2Configured() (which Alerts alone
// relies on) — this is a real engine-cut command, not a read, so GPS_IMMOBILIZE_ENABLED must
// ALSO be explicitly set to 'true'. Flipping on v2 for Alerts must never silently arm this
// button before Roadcast has confirmed immobilize is actually enabled for this account.
const requestImmobilize = async (req, res, next) => {
  try {
    const { imei } = req.params;
    const { action } = req.body;
    if (!['on', 'off'].includes(action)) return errorResponse(res, 422, 'action must be "on" or "off"');

    if (!BoltTrackingProvider.v2Configured() || process.env.GPS_IMMOBILIZE_ENABLED !== 'true') {
      const command = await GpsImmobilizeCommandModel.create({
        deviceImei: imei, action, status: 'failed',
        note: 'Vendor command/relay API is not yet integrated — this request was not sent to the device.',
        sentBy: req.user.id,
      });
      await AuditLogModel.log({ userId: req.user.id, action: 'GPS_IMMOBILIZE_REQUESTED', entity: 'gps_immobilize_commands', entityId: command.id, meta: { imei, requested_action: action }, ipAddress: req.ip });
      logger.warn(`Immobilize requested for ${imei} (${action}) by ${req.user.id} — NOT sent, no vendor command API integrated yet`);
      return errorResponse(res, 501, "Immobilize isn't connected to the GPS vendor yet — this truck's engine was NOT affected.", {
        command_id: command.id, status: 'failed', sent_at: command.sent_at,
      });
    }

    const result = await provider.immobilize(imei, action);
    const command = await GpsImmobilizeCommandModel.create({
      deviceImei: imei, action, status: result.ok ? 'sent' : 'failed',
      note: result.ok ? null : result.message,
      sentBy: req.user.id,
      vendorCommandId: result.ok ? result.commandId : null,
    });
    await AuditLogModel.log({ userId: req.user.id, action: 'GPS_IMMOBILIZE_REQUESTED', entity: 'gps_immobilize_commands', entityId: command.id, meta: { imei, requested_action: action, vendor_ok: result.ok }, ipAddress: req.ip });

    if (!result.ok) {
      logger.warn(`Immobilize requested for ${imei} (${action}) by ${req.user.id} — vendor rejected: ${result.message}`);
      return errorResponse(res, result.httpStatus || 502, result.message, { command_id: command.id, status: 'failed' });
    }
    logger.warn(`Immobilize ${action} SENT for ${imei} by ${req.user.id} (command ${command.id})`);
    return successResponse(res, 200, 'Immobilize command sent', {
      command_id: command.id, status: 'sent', immobilized: result.immobilized ?? null,
    });
  } catch (err) {
    next(err);
  }
};

// ─── GET /api/tracking/devices/:imei/immobilize/history ───────────────────────
const getImmobilizeHistory = async (req, res, next) => {
  try {
    const { imei } = req.params;
    const allowedImeis = await getAllowedImeis(req);
    if (allowedImeis && !allowedImeis.has(imei)) return errorResponse(res, 404, 'Device not found');

    let rows = await GpsImmobilizeCommandModel.findByImei(imei);
    // Lazy, request-time reconciliation: if the most recent command is still 'sent' (pending)
    // and the vendor API is configured, ask it once for the real outcome before responding —
    // not a cron, since immobilize is a rare, deliberate action, not a hot path.
    const latest = rows[0];
    if (latest?.status === 'sent' && latest?.vendor_command_id && BoltTrackingProvider.v2Configured()) {
      const vendorHistory = await provider.getImmobilizeHistory(imei);
      const match = vendorHistory?.find((h) => String(h.command_id) === String(latest.vendor_command_id));
      if (match && match.status !== 'sent') {
        await GpsImmobilizeCommandModel.updateStatus(latest.id, { status: match.status, confirmedAt: match.confirmed_at });
        rows = await GpsImmobilizeCommandModel.findByImei(imei);
      }
    }

    return successResponse(res, 200, 'Immobilize history fetched', {
      history: rows.map((r) => ({
        command_id: r.id, action: r.action, status: r.status, by: r.sent_by_name || null,
        sent_at: r.sent_at, confirmed_at: r.confirmed_at, note: r.note,
      })),
    });
  } catch (err) {
    next(err);
  }
};

module.exports = {
  listDevices, getDeviceByName, getDeviceByImei, linkDeviceToTruck,
  getTripReportSummary, getTripReportForDevice, getAlerts, getDeviceHistory,
  getTravelSummary, getTravelSummaryDays, getStoppageSummary, getStoppageForDevice, getDistanceReport,
  getPortReport, getPortEventsForDevice, getExpiry, setDeviceExpiry,
  requestImmobilize, getImmobilizeHistory, setDeviceOdometer, setDeviceOverride,
  createDeviceShareLink, getPublicDeviceTracking,
};
