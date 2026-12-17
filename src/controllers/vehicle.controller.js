const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const TruckModel = require('../models/truck.model');
const DriverProfileModel = require('../models/driverProfile.model');
const TripModel = require('../models/trip.model');
const PricingModel = require('../models/pricing.model');
const UserModel = require('../models/user.model');
const RefreshTokenModel = require('../models/refreshToken.model');
const AuditLogModel = require('../models/auditLog.model');
const NotificationModel = require('../models/notification.model');
const { successResponse, errorResponse } = require('../utils/response');
const logger = require('../utils/logger');
const { getStorageProvider } = require('../providers/storage');
const { toAbsoluteUrl } = require('../utils/fileUrl');
const { getIO } = require('../realtime/socket');

const storageProvider = getStorageProvider();

const projectTruck = (row) => ({
  id: row.id,
  brokerId: row.broker_id,
  driverId: row.driver_id,
  driver: row.driver_name || null,
  registration: row.registration,
  type: row.type,
  category: row.category,
  capacity: row.capacity,
  bodyType: row.body_type,
  capacityTons: row.capacity_tons != null ? Number(row.capacity_tons) : null,
  // Full Truck / Part Truck toggle (see TruckModel.findPartTruckCandidates) — partTruckMode is
  // the driver's own opt-in to sharing spare capacity; acceptingLoads only matters while that's
  // true, a separate pause on NEW requests that doesn't affect anything already assigned.
  partTruckMode: !!row.part_truck_mode,
  acceptingLoads: row.accepting_loads !== false,
  make: row.make,
  year: row.year,
  insuranceExpiry: row.insurance_expiry,
  status: row.status,
  lastTrip: row.last_trip || null,
  // The assigned driver's own live position (a truck has no GPS of its own) — powers the
  // broker's Trucks page fleet map. Null whenever there's no driver linked, or that driver has
  // never reported a location yet.
  currentLat: row.driver_current_lat != null ? Number(row.driver_current_lat) : null,
  currentLng: row.driver_current_lng != null ? Number(row.driver_current_lng) : null,
  // Which way the driver's device was last pointed — feeds the truck marker's rotation
  // (buildTruckIcon) so it visibly faces the direction of travel, same as the driver's own
  // route map. Null whenever the device never reported one (e.g. stationary).
  heading: row.driver_heading != null ? Number(row.driver_heading) : null,
  lastLocationAt: row.driver_last_location_at || null,
  // Null on most trucks (not every truck has a physical tracker yet) — see tracking.controller.js
  // / TruckModel.setGpsDevice. Exposed here so the admin dashboard's gps_owner Truck Access
  // picker (Users.jsx) can show/filter to only trucks that actually have a device linked;
  // granting a gps_owner a truck with no device here would be a no-op with nothing to see.
  gpsDeviceImei: row.gps_device_imei || null,
  gpsDeviceName: row.gps_device_name || null,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

const projectActiveDriver = (row) => ({
  id: row.user_id,
  name: row.name,
  phone: row.phone,
  brokerId: row.broker_id,
  brokerName: row.broker_name || null,
  status: row.driver_status,
  totalTrips: row.total_trips,
  avatar: row.avatar,
  kycStatus: row.kyc_status,
  currentLat: row.current_lat != null ? Number(row.current_lat) : null,
  currentLng: row.current_lng != null ? Number(row.current_lng) : null,
  lastLocationAt: row.last_location_at || null,
  truck: row.truck_id ? {
    id: row.truck_id,
    registration: row.truck_registration,
    type: row.truck_type,
    category: row.truck_category,
    capacity: row.truck_capacity,
    bodyType: row.truck_body_type,
    make: row.truck_make,
    year: row.truck_year,
    insuranceExpiry: row.truck_insurance_expiry,
    status: row.truck_status,
  } : null,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

const projectDriver = (row) => ({
  id: row.user_id,
  name: row.name,
  phone: row.phone,
  brokerId: row.broker_id,
  broker: row.broker_name || undefined,
  licenseNo: row.license_no,
  licenseExpiry: row.license_expiry,
  aadhaar: row.aadhaar,
  truckId: row.truck_id,
  truckReg: row.truck_reg || null,
  totalTrips: row.total_trips,
  avatar: row.avatar,
  status: row.status,
  kycStatus: row.kyc_status,
  currentLat: row.current_lat != null ? Number(row.current_lat) : null,
  currentLng: row.current_lng != null ? Number(row.current_lng) : null,
  lastLocationAt: row.last_location_at || null,
  distanceKm: row.distance_km != null ? Number(row.distance_km) : undefined,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

// ─── TRUCKS ───────────────────────────────────────────────────────────────────

// Resolves which broker a truck/driver being created belongs to — a broker can only ever
// add to their own fleet, but trucks.broker_id / driver_profiles.broker_id are NOT NULL, so
// an admin must explicitly pick a broker to assign the new record to.
const resolveBrokerId = async (req) => {
  if (req.user.role !== 'admin') return { brokerId: req.user.id };

  const brokerId = req.body.broker_id;
  if (!brokerId) return { error: 'broker_id is required when an admin creates this on behalf of a broker' };

  const brokerUser = await UserModel.findById(brokerId);
  if (!brokerUser || brokerUser.role !== 'broker') return { error: 'Broker not found' };

  return { brokerId };
};

// POST /api/vehicles/trucks
const createTruck = async (req, res, next) => {
  try {
    const { driver_id, registration, type, category, capacity, make, year, insurance_expiry, body_type, capacity_tons } = req.body;

    const { brokerId, error } = await resolveBrokerId(req);
    if (error) return errorResponse(res, error === 'Broker not found' ? 404 : 422, error);

    const existing = await TruckModel.findByRegistration(registration);
    if (existing) return errorResponse(res, 409, 'A truck with this registration already exists');

    const truck = await TruckModel.create({
      brokerId,
      driverId: driver_id,
      registration,
      type,
      category,
      capacity,
      make,
      year,
      insuranceExpiry: insurance_expiry,
      bodyType: body_type,
      capacityTons: capacity_tons,
    });

    await AuditLogModel.log({
      userId: req.user.id,
      action: 'TRUCK_CREATED',
      entity: 'trucks',
      entityId: truck.id,
      meta: { registration },
      ipAddress: req.ip,
    });

    const full = await TruckModel.findById(truck.id);
    return successResponse(res, 201, 'Truck added', { truck: projectTruck(full) });
  } catch (err) {
    next(err);
  }
};

const projectNearbyTruck = (row) => ({
  id: row.id,
  registration: row.registration,
  type: row.type,
  category: row.category,
  capacity: row.capacity,
  bodyType: row.body_type,
  make: row.make,
  year: row.year,
  status: row.status,
  distanceKm: row.distance_km != null ? Number(row.distance_km) : null,
  currentLat: row.current_lat != null ? Number(row.current_lat) : null,
  currentLng: row.current_lng != null ? Number(row.current_lng) : null,
  heading: row.current_heading != null ? Number(row.current_heading) : null,
  lastLocationAt: row.last_location_at || null,
});

// GET /api/vehicles/trucks/nearby
// Powers the Truck-selection step of booking creation — available trucks (with their
// driver's live GPS position) near the client's pickup point, before any broker/driver is
// assigned to this booking. No driver name/phone here since nobody's been assigned to this
// client yet (see GET /api/vehicles/drivers/active for the fleet-browsing endpoint that does
// include it). "Movement" isn't pushed live — no socket channel carries location updates
// (PATCH /vehicles/drivers/me/location is DB-only) — the frontend should re-poll this every
// few seconds while the user is on this step and animate trucks between positions.
const listNearbyTrucks = async (req, res, next) => {
  try {
    const { pickup_lat, pickup_lng, truck_category, capacity, body_type, radius_km, page = 1, limit = 20 } = req.query;

    const result = await TruckModel.findNearby({
      lat: parseFloat(pickup_lat),
      lng: parseFloat(pickup_lng),
      category: truck_category,
      capacity,
      bodyType: body_type,
      radiusKm: radius_km !== undefined ? parseFloat(radius_km) : undefined,
      page: parseInt(page),
      limit: Math.min(parseInt(limit), 100),
    });

    return successResponse(res, 200, 'Nearby trucks fetched', { ...result, trucks: result.trucks.map(projectNearbyTruck) });
  } catch (err) {
    next(err);
  }
};

// GET /api/vehicles/trucks
const listTrucks = async (req, res, next) => {
  try {
    const { status, page = 1, limit = 10 } = req.query;

    const result = await TruckModel.findAll({
      role: req.user.role,
      brokerId: req.user.id,
      status,
      page: parseInt(page),
      limit: Math.min(parseInt(limit), 100),
    });

    return successResponse(res, 200, 'Trucks fetched', { ...result, trucks: result.trucks.map(projectTruck) });
  } catch (err) {
    next(err);
  }
};

// GET /api/vehicles/trucks/:id
const getTruck = async (req, res, next) => {
  try {
    const truck = await TruckModel.findById(req.params.id);
    if (!truck) return errorResponse(res, 404, 'Truck not found');
    if (req.user.role === 'broker' && truck.broker_id !== req.user.id) return errorResponse(res, 403, 'Not your truck');

    return successResponse(res, 200, 'Truck fetched', { truck: projectTruck(truck) });
  } catch (err) {
    next(err);
  }
};

// PATCH /api/vehicles/trucks/:id
const updateTruck = async (req, res, next) => {
  try {
    const truck = await TruckModel.findById(req.params.id);
    if (!truck) return errorResponse(res, 404, 'Truck not found');
    if (req.user.role === 'broker' && truck.broker_id !== req.user.id) return errorResponse(res, 403, 'Not your truck');

    const { driver_id, type, category, capacity, make, year, insurance_expiry, status, body_type, capacity_tons, registration } = req.body;

    if (registration && registration.trim() !== truck.registration) {
      const existing = await TruckModel.findByRegistration(registration.trim());
      if (existing && existing.id !== truck.id) return errorResponse(res, 409, 'A truck with this registration already exists');
    }

    const updated = await TruckModel.update(req.params.id, {
      driverId: driver_id, type, category, capacity, make, year, insuranceExpiry: insurance_expiry, status, bodyType: body_type, capacityTons: capacity_tons,
      registration: registration?.trim(),
    });

    await AuditLogModel.log({
      userId: req.user.id,
      action: 'TRUCK_UPDATED',
      entity: 'trucks',
      entityId: req.params.id,
      meta: { fields: Object.keys(req.body) },
      ipAddress: req.ip,
    });

    const full = await TruckModel.findById(updated.id);
    return successResponse(res, 200, 'Truck updated', { truck: projectTruck(full) });
  } catch (err) {
    // Belt-and-braces alongside the findByRegistration pre-check above — a DB-level UNIQUE
    // constraint backs this too, in case two edits race each other.
    if (err.code === '23505') return errorResponse(res, 409, 'A truck with this registration already exists');
    next(err);
  }
};

// POST /api/vehicles/trucks/:id/assign-driver
// Dedicated link step for the common "truck exists, no driver on it yet" case — unlike
// PATCH /api/vehicles/trucks/:id (which only ever set trucks.driver_id), this also keeps
// driver_profiles.truck_id in sync, and auto-unassigns either side's previous link so a
// driver/truck can never end up double-assigned.
const assignDriverToTruck = async (req, res, next) => {
  try {
    const { driver_id } = req.body;

    const truck = await TruckModel.findById(req.params.id);
    if (!truck) return errorResponse(res, 404, 'Truck not found');
    if (req.user.role === 'broker' && truck.broker_id !== req.user.id) return errorResponse(res, 403, 'Not your truck');

    const driver = await DriverProfileModel.findById(driver_id);
    if (!driver) return errorResponse(res, 404, 'Driver not found');
    if (driver.broker_id !== truck.broker_id) return errorResponse(res, 422, 'Driver and truck must belong to the same broker');

    // Both sides of the link must already agree to skip the write — a truck whose driver_id
    // is null (or points elsewhere) still needs TruckModel.assignDriver() to run even when
    // driver.truck_id already matches, otherwise an inconsistent link (one side set, one not)
    // can never self-heal through this endpoint.
    if (driver.truck_id === truck.id && truck.driver_id === driver_id) {
      return successResponse(res, 200, 'Driver already assigned to this truck', { truck: projectTruck(truck) });
    }

    const updated = await TruckModel.assignDriver(truck.id, driver_id);

    await AuditLogModel.log({
      userId: req.user.id,
      action: 'TRUCK_DRIVER_ASSIGNED',
      entity: 'trucks',
      entityId: truck.id,
      meta: { driverId: driver_id },
      ipAddress: req.ip,
    });

    await NotificationModel.create({
      userId: driver_id,
      title: 'Truck Assigned',
      message: `You have been assigned to truck ${truck.registration}.`,
      type: 'general',
    });

    return successResponse(res, 200, 'Driver assigned to truck', { truck: projectTruck(updated) });
  } catch (err) {
    next(err);
  }
};

// DELETE /api/vehicles/trucks/:id
// Hard delete — only allowed when no booking has ever referenced this truck,
// since booking history must stay intact for audit/earnings purposes.
const deleteTruck = async (req, res, next) => {
  try {
    const truck = await TruckModel.findById(req.params.id);
    if (!truck) return errorResponse(res, 404, 'Truck not found');
    if (req.user.role === 'broker' && truck.broker_id !== req.user.id) return errorResponse(res, 403, 'Not your truck');

    const referenced = await TruckModel.isReferencedByBookings(req.params.id);
    if (referenced) return errorResponse(res, 400, 'Cannot delete a truck with booking history — set its status instead');

    await TruckModel.remove(req.params.id);

    await AuditLogModel.log({
      userId: req.user.id,
      action: 'TRUCK_DELETED',
      entity: 'trucks',
      entityId: req.params.id,
      ipAddress: req.ip,
    });

    return successResponse(res, 200, 'Truck deleted');
  } catch (err) {
    next(err);
  }
};

// ─── DRIVERS ──────────────────────────────────────────────────────────────────

// GET /api/vehicles/drivers/lookup?phone=...
// Lets a broker find a driver's account by phone instead of needing their raw user ID
// before linking them via POST /api/vehicles/drivers.
const lookupDriverByPhone = async (req, res, next) => {
  try {
    const phone = String(req.query.phone || '').replace(/\D/g, '').slice(-10);
    if (phone.length !== 10) return errorResponse(res, 422, 'Enter a valid 10-digit phone number');

    const targetUser = await UserModel.findByPhonePublic(phone);
    if (!targetUser || targetUser.role !== 'driver') {
      return errorResponse(res, 404, 'No driver account found with this phone number');
    }

    if (await DriverProfileModel.exists(targetUser.id)) {
      return errorResponse(res, 409, 'This driver is already linked to a broker');
    }

    return successResponse(res, 200, 'Driver found', {
      driver: { id: targetUser.id, name: targetUser.name, phone: targetUser.phone, kycStatus: targetUser.kyc_status },
    });
  } catch (err) {
    next(err);
  }
};

// POST /api/vehicles/drivers
const createDriver = async (req, res, next) => {
  try {
    const { user_id, license_no, license_expiry, aadhaar, truck_id, avatar } = req.body;

    const { brokerId, error } = await resolveBrokerId(req);
    if (error) return errorResponse(res, error === 'Broker not found' ? 404 : 422, error);

    const targetUser = await UserModel.findById(user_id);
    if (!targetUser) return errorResponse(res, 404, 'User not found');
    if (targetUser.role !== 'driver') return errorResponse(res, 400, 'Target user must have the driver role');

    if (await DriverProfileModel.exists(user_id)) {
      return errorResponse(res, 409, 'This driver already has a profile');
    }

    if (truck_id) {
      const truck = await TruckModel.findById(truck_id);
      if (!truck) return errorResponse(res, 404, 'Truck not found');
      if (truck.broker_id !== brokerId) return errorResponse(res, 422, 'Driver and truck must belong to the same broker');
    }

    let profile = await DriverProfileModel.create({
      userId: user_id,
      brokerId,
      licenseNo: license_no,
      licenseExpiry: license_expiry,
      aadhaar,
      avatar,
    });

    // Truck linking goes through TruckModel.assignDriver so both trucks.driver_id and
    // driver_profiles.truck_id stay in sync — writing truck_id straight into driver_profiles
    // here would leave trucks.driver_id null, which silently drops the truck out of
    // TruckModel.findNearby's results (it requires the link to hold on both sides).
    if (truck_id) {
      await TruckModel.assignDriver(truck_id, user_id);
      profile = await DriverProfileModel.findById(user_id);
    }

    await AuditLogModel.log({
      userId: req.user.id,
      action: 'DRIVER_PROFILE_CREATED',
      entity: 'driver_profiles',
      entityId: user_id,
      ipAddress: req.ip,
    });

    await NotificationModel.create({
      userId: user_id,
      title: 'Driver Profile Created',
      message: `You have been added as a driver by ${req.user.name}.`,
      type: 'general',
    });

    return successResponse(res, 201, 'Driver profile created', { driver: projectDriver(profile) });
  } catch (err) {
    next(err);
  }
};

// POST /api/vehicles/drivers/register
// The other real-world onboarding path — most drivers don't have their own account yet,
// so this creates a brand-new users row (role: driver) and links it to this broker's
// fleet in one step, instead of requiring the driver to self-register first and the
// broker to then find them via POST /api/vehicles/drivers/lookup + POST /api/vehicles/drivers.
// Login here (see SSK broker-driver/app/src/pages/Login.jsx) is email + password, so a
// temporary password is generated and returned once — the broker is expected to relay it
// to the driver, who can change it via PATCH /api/users/change-password afterward.
const registerDriver = async (req, res, next) => {
  try {
    const { name, phone, email, license_no, license_expiry, aadhaar, truck_id, avatar } = req.body;

    const { brokerId, error } = await resolveBrokerId(req);
    if (error) return errorResponse(res, error === 'Broker not found' ? 404 : 422, error);

    if (truck_id) {
      const truck = await TruckModel.findById(truck_id);
      if (!truck) return errorResponse(res, 404, 'Truck not found');
      if (truck.broker_id !== brokerId) return errorResponse(res, 422, 'Driver and truck must belong to the same broker');
    }

    const existingPhone = await UserModel.findByPhone(phone);
    if (existingPhone) return errorResponse(res, 409, 'A user with this phone number already exists — use "Link Existing Driver" instead');

    const existingEmail = await UserModel.findByEmail(email);
    if (existingEmail) return errorResponse(res, 409, 'A user with this email already exists');

    const tempPassword = crypto.randomBytes(9).toString('base64url');
    const passwordHash = await bcrypt.hash(tempPassword, 12);
    const user = await UserModel.create({ name, phone, email, passwordHash, role: 'driver' });

    let profile = await DriverProfileModel.create({
      userId: user.id,
      brokerId,
      licenseNo: license_no,
      licenseExpiry: license_expiry,
      aadhaar,
      avatar,
    });

    // See createDriver — truck linking must go through TruckModel.assignDriver to keep
    // trucks.driver_id and driver_profiles.truck_id in sync on both sides.
    if (truck_id) {
      await TruckModel.assignDriver(truck_id, user.id);
      profile = await DriverProfileModel.findById(user.id);
    }

    await AuditLogModel.log({
      userId: req.user.id,
      action: 'DRIVER_REGISTERED',
      entity: 'driver_profiles',
      entityId: user.id,
      meta: { phone, email },
      ipAddress: req.ip,
    });

    await NotificationModel.create({
      userId: user.id,
      title: 'Driver Account Created',
      message: `An account has been created for you by ${req.user.name}. Log in with your email and the temporary password shared with you, then change it from your profile.`,
      type: 'general',
    });

    logger.info(`Driver registered by broker ${req.user.id}: ${user.id}`);
    return successResponse(res, 201, 'Driver registered and added to your fleet', {
      driver: projectDriver(profile),
      tempPassword,
    });
  } catch (err) {
    next(err);
  }
};

// GET /api/vehicles/drivers
const listDrivers = async (req, res, next) => {
  try {
    const { status, page = 1, limit = 10, near_lat, near_lng, truck_type } = req.query;

    const result = await DriverProfileModel.findAll({
      role: req.user.role,
      brokerId: req.user.id,
      status,
      page: parseInt(page),
      limit: Math.min(parseInt(limit), 100),
      nearLat: near_lat !== undefined ? parseFloat(near_lat) : undefined,
      nearLng: near_lng !== undefined ? parseFloat(near_lng) : undefined,
      truckType: truck_type,
    });

    return successResponse(res, 200, 'Drivers fetched', { ...result, drivers: result.drivers.map(projectDriver) });
  } catch (err) {
    next(err);
  }
};

// GET /api/vehicles/drivers/active
// Platform-wide (not scoped to the caller's own fleet like GET /api/vehicles/drivers) —
// open to every role, returning every non-offline driver with their truck's full details.
// Built for driver-picker style UIs (e.g. client/booking flows) that need to browse the
// whole active fleet rather than just one broker's.
const listActiveDrivers = async (req, res, next) => {
  try {
    const { page = 1, limit = 10 } = req.query;

    const result = await DriverProfileModel.findAllActiveWithTruck({
      page: parseInt(page),
      limit: Math.min(parseInt(limit), 100),
    });

    return successResponse(res, 200, 'Active drivers fetched', { ...result, drivers: result.drivers.map(projectActiveDriver) });
  } catch (err) {
    next(err);
  }
};

// GET /api/vehicles/drivers/:id
const getDriver = async (req, res, next) => {
  try {
    const driver = await DriverProfileModel.findById(req.params.id);
    if (!driver) return errorResponse(res, 404, 'Driver profile not found');
    if (req.user.role === 'broker' && driver.broker_id !== req.user.id) return errorResponse(res, 403, 'Not your driver');

    return successResponse(res, 200, 'Driver fetched', { driver: projectDriver(driver) });
  } catch (err) {
    next(err);
  }
};

// PATCH /api/vehicles/drivers/:id
const updateDriver = async (req, res, next) => {
  try {
    const driver = await DriverProfileModel.findById(req.params.id);
    if (!driver) return errorResponse(res, 404, 'Driver profile not found');
    if (req.user.role === 'broker' && driver.broker_id !== req.user.id) return errorResponse(res, 403, 'Not your driver');

    const { license_no, license_expiry, aadhaar, truck_id, avatar, status } = req.body;

    // A driver mid-delivery shouldn't be marked offline — that's the one state a client/broker
    // tracking screen actively relies on the driver being reachable for. Only 'offline' is
    // blocked; 'available' is still allowed (e.g. correcting a stuck status once a trip is
    // truly wrapped up but this field lags).
    if (status === 'offline' && driver.status === 'on_trip') {
      return errorResponse(res, 409, 'This driver has an active trip — cannot be marked offline until it ends.');
    }

    if (truck_id) {
      const truck = await TruckModel.findById(truck_id);
      if (!truck) return errorResponse(res, 404, 'Truck not found');
      if (truck.broker_id !== driver.broker_id) return errorResponse(res, 422, 'Driver and truck must belong to the same broker');
    }

    let updated = await DriverProfileModel.update(req.params.id, {
      licenseNo: license_no, licenseExpiry: license_expiry, aadhaar, avatar, status,
    });

    // See createDriver — truck linking must go through TruckModel.assignDriver to keep
    // trucks.driver_id and driver_profiles.truck_id in sync on both sides.
    if (truck_id) {
      await TruckModel.assignDriver(truck_id, req.params.id);
      updated = await DriverProfileModel.findById(req.params.id);
    }

    await AuditLogModel.log({
      userId: req.user.id,
      action: 'DRIVER_PROFILE_UPDATED',
      entity: 'driver_profiles',
      entityId: req.params.id,
      meta: { fields: Object.keys(req.body) },
      ipAddress: req.ip,
    });

    return successResponse(res, 200, 'Driver updated', { driver: projectDriver(updated) });
  } catch (err) {
    next(err);
  }
};

// DELETE /api/vehicles/drivers/:id
// Unlinks the driver from the broker's fleet (deletes the driver_profiles row only —
// the driver's user account is untouched). Blocked if the driver has booking history,
// same rule as truck deletion, to keep audit/earnings records intact.
const deleteDriver = async (req, res, next) => {
  try {
    const driver = await DriverProfileModel.findById(req.params.id);
    if (!driver) return errorResponse(res, 404, 'Driver profile not found');
    if (req.user.role === 'broker' && driver.broker_id !== req.user.id) return errorResponse(res, 403, 'Not your driver');

    const referenced = await DriverProfileModel.isReferencedByBookings(req.params.id);
    if (referenced) return errorResponse(res, 400, 'Cannot remove a driver with booking history — set its status instead');

    await DriverProfileModel.remove(req.params.id);

    await AuditLogModel.log({
      userId: req.user.id,
      action: 'DRIVER_PROFILE_DELETED',
      entity: 'driver_profiles',
      entityId: req.params.id,
      ipAddress: req.ip,
    });

    return successResponse(res, 200, 'Driver removed');
  } catch (err) {
    next(err);
  }
};

// POST /api/vehicles/drivers/:id/force-logout
// A broker-reachable counterpart to admin's POST /api/admin/users/:id/force-logout (user.
// controller.js) — that one is admin-only and scoped to any user, which a broker can't call for
// their own driver. Same underlying fix it exists for: auth.controller.js's
// hasBlockingDriverSession only allows one active session per driver, so a driver whose app was
// killed/lost connectivity without logging out stays "logged in" (blocking a fresh login on a
// new device) for up to the refresh token's 30-day expiry — this revokes every refresh token for
// them so they can log in again immediately, without needing an admin.
const forceLogoutDriver = async (req, res, next) => {
  try {
    const driver = await DriverProfileModel.findById(req.params.id);
    if (!driver) return errorResponse(res, 404, 'Driver profile not found');
    if (req.user.role === 'broker' && driver.broker_id !== req.user.id) return errorResponse(res, 403, 'Not your driver');

    // Revoking refresh tokens alone doesn't end an already-open session immediately — the
    // access token it's still using stays valid for up to 7 days (JWT_EXPIRES_IN). See
    // user.controller.js's forceLogoutUser for the full explanation of markSessionsReset,
    // which auth.middleware.js checks on every request to force this out right now instead.
    await RefreshTokenModel.revokeAllForUser(req.params.id);
    await UserModel.markSessionsReset(req.params.id);

    // A driver being kicked out of their session is not the same thing as findNearbyForBroadcast
    // knowing to stop matching them — that only ever looks at driver_profiles.status, which a
    // force-logout previously left untouched. Without this, a driver who'd just been force-
    // logged-out still showed 'available' everywhere (admin/broker driver lists, Find Truck
    // broadcast eligibility) and could keep getting matched to new job requests they have no way
    // to respond to, since they're logged out. Left alone if they're mid-trip ('on_trip') — the
    // session ending doesn't end the trip itself, that's a separate action.
    if (driver.status !== 'on_trip') {
      await DriverProfileModel.update(req.params.id, { status: 'offline' });
    }

    await AuditLogModel.log({
      userId: req.user.id,
      action: 'DRIVER_FORCE_LOGOUT',
      entity: 'driver_profiles',
      entityId: req.params.id,
      ipAddress: req.ip,
    });

    logger.info(`${req.user.role} ${req.user.id} force-logged-out driver ${req.params.id}`);
    return successResponse(res, 200, "All sessions for this driver have been ended — they can log in again now.");
  } catch (err) {
    next(err);
  }
};

// GET /api/vehicles/drivers/me/truck
// The driver's own current truck assignment — powers the driver dashboard's "your truck"
// display. Single object (or null), since driver_profiles.truck_id is a single FK — a driver
// is assigned to at most one truck at a time, never a list.
const myAssignedTruck = async (req, res, next) => {
  try {
    const driver = await DriverProfileModel.findById(req.user.id);
    if (!driver) return errorResponse(res, 404, 'Driver profile not found');

    if (!driver.truck_id) {
      return successResponse(res, 200, 'No truck assigned', { truck: null });
    }

    const truck = await TruckModel.findById(driver.truck_id);
    return successResponse(res, 200, 'Assigned truck fetched', { truck: truck ? projectTruck(truck) : null });
  } catch (err) {
    next(err);
  }
};

// PATCH /api/vehicles/drivers/me/status
// Lets a driver directly set their own available/offline status. Until now, the "Online" toggle
// in useDriverLocationTracking.js never told the server anything directly: switching it ON only
// ever became true in driver_profiles.status as a side effect of the driver's FIRST location
// ping landing (see DriverProfileModel.updateLocation's `status = CASE WHEN status = 'offline'
// THEN 'available'...` self-heal) — and switching it OFF had NO server-side effect at all, since
// the toggle was purely local React state. driver_profiles.status would stay 'available' until
// the 5-minute staleDriverLocationSweep cron eventually caught up, so every other screen reading
// this driver's status (admin/broker driver lists, and Find Truck broadcast eligibility) could
// keep showing them as available for minutes after they'd actually gone offline in their own
// app. 'on_trip' is deliberately not settable here — that's system-managed by the trip flow
// (finalizeDriverRequest/declineTrip/updateTripStatus), not something the driver toggles.
const updateMyStatus = async (req, res, next) => {
  try {
    const { status } = req.body;
    if (!['available', 'offline'].includes(status)) {
      return errorResponse(res, 422, "status must be 'available' or 'offline'");
    }
    const activeTrip = await TripModel.findActiveByDriver(req.user.id);
    if (activeTrip) {
      return errorResponse(res, 409, 'You have an active trip — your status is managed automatically until it ends.');
    }
    const updated = await DriverProfileModel.update(req.user.id, { status });
    if (!updated) return errorResponse(res, 404, 'Driver profile not found');
    return successResponse(res, 200, `Status updated to ${status}`, { status: updated.status });
  } catch (err) {
    next(err);
  }
};

// PATCH /api/vehicles/drivers/me/truck-mode
// The driver's own Full Truck / Part Truck toggle (see TruckModel.findPartTruckCandidates for
// what turning it on actually does). Can be flipped either way at any time, including mid-trip —
// turning it ON while already on_trip is exactly the "share my spare capacity" case; turning it
// OFF never touches a part-load booking already assigned, it only stops NEW ones from matching.
const updateMyTruckMode = async (req, res, next) => {
  try {
    const { part_truck_mode } = req.body;
    if (typeof part_truck_mode !== 'boolean') {
      return errorResponse(res, 422, 'part_truck_mode must be true or false');
    }
    const driver = await DriverProfileModel.findById(req.user.id);
    if (!driver) return errorResponse(res, 404, 'Driver profile not found');
    if (!driver.truck_id) return errorResponse(res, 409, 'No truck assigned to toggle');

    const updated = await TruckModel.setPartTruckMode(driver.truck_id, part_truck_mode);
    if (!updated) return errorResponse(res, 404, 'Truck not found');

    return successResponse(
      res, 200,
      part_truck_mode ? 'Part Truck mode is on' : 'Switched to Full Truck',
      {
        truck: projectTruck(await TruckModel.findById(updated.id)),
        // A truck can still toggle on without this set — it'll just only ever match while idle
        // (status='available'), never while already on_trip, until a broker/admin sets it.
        capacityTonsSet: updated.capacity_tons != null,
      }
    );
  } catch (err) {
    next(err);
  }
};

// PATCH /api/vehicles/drivers/me/accepting-loads
// Separate from the mode toggle above — only meaningful while part_truck_mode is true. Lets a
// driver pause new part-load requests (e.g. physically full right now) without fully exiting
// Part Truck mode, and without affecting a booking already assigned to them.
const updateMyAcceptingLoads = async (req, res, next) => {
  try {
    const { accepting_loads } = req.body;
    if (typeof accepting_loads !== 'boolean') {
      return errorResponse(res, 422, 'accepting_loads must be true or false');
    }
    const driver = await DriverProfileModel.findById(req.user.id);
    if (!driver) return errorResponse(res, 404, 'Driver profile not found');
    if (!driver.truck_id) return errorResponse(res, 409, 'No truck assigned to toggle');

    const updated = await TruckModel.setAcceptingLoads(driver.truck_id, accepting_loads);
    if (!updated) return errorResponse(res, 404, 'Truck not found');

    return successResponse(
      res, 200,
      accepting_loads ? 'Accepting new loads' : 'Paused — no new loads until you turn this back on',
      { truck: projectTruck(await TruckModel.findById(updated.id)) }
    );
  } catch (err) {
    next(err);
  }
};

// PATCH /api/vehicles/drivers/me/location
// Pinged periodically by the driver's own app while online, even before a trip starts.
const updateDriverLocation = async (req, res, next) => {
  try {
    const { lat, lng, heading } = req.body;
    // Distinct from `heading === undefined` — an omitted field vs. an explicit `heading: null`
    // must be told apart here, before either collapses to the same SQL NULL parameter and
    // becomes indistinguishable to the model's COALESCE (see updateLocation).
    const headingProvided = Object.prototype.hasOwnProperty.call(req.body, 'heading');

    const updated = await DriverProfileModel.updateLocation(req.user.id, { lat, lng, heading, headingProvided });
    if (!updated) return errorResponse(res, 404, 'Driver profile not found');

    const headingNum = updated.current_heading == null ? null : Number(updated.current_heading);

    // Pushes to anyone watching this truck via socket join-truck-tracking (e.g. a client on
    // the booking Truck step) — no-op if nobody's joined that room, or if this driver has no
    // truck assigned yet.
    if (updated.truck_id) {
      getIO()?.to(`truck:${updated.truck_id}`).emit('truck-location', {
        truckId: updated.truck_id,
        lat: Number(updated.current_lat),
        lng: Number(updated.current_lng),
        heading: headingNum,
        lastLocationAt: updated.last_location_at,
      });
    }

    return successResponse(res, 200, 'Location updated', {
      location: {
        lat: Number(updated.current_lat),
        lng: Number(updated.current_lng),
        heading: headingNum,
        lastLocationAt: updated.last_location_at,
      },
    });
  } catch (err) {
    next(err);
  }
};

// A UPI VPA is "<handle>@<bank/psp>" — lenient on purpose (real-world VPAs vary a lot in
// allowed characters across banks/PSPs), this just catches obviously-malformed input before it
// ends up baked into a QR code nobody can actually pay.
const UPI_ID_PATTERN = /^[\w.\-]{2,256}@[a-zA-Z]{2,64}$/;

// GET /api/vehicles/drivers/me/upi-id — lets the Payments-step QR generator (and the driver's
// own profile page, to prefill the field) know whether one's already saved.
const getMyUpiId = async (req, res, next) => {
  try {
    const upiId = await DriverProfileModel.getUpiId(req.user.id);
    return successResponse(res, 200, 'UPI ID fetched', { upiId });
  } catch (err) {
    next(err);
  }
};

// PATCH /api/vehicles/drivers/me/upi-id — saved once, reused on every trip's Payments step to
// generate a fresh UPI-intent QR with that trip's exact amount baked in (see
// trip.controller.js's driverUpiId field and gadidosti-broker-driver's PaymentsStep).
const updateMyUpiId = async (req, res, next) => {
  try {
    const upiId = String(req.body.upi_id || '').trim();
    if (!UPI_ID_PATTERN.test(upiId)) {
      return errorResponse(res, 422, 'Enter a valid UPI ID, e.g. yourname@okhdfcbank');
    }

    const updated = await DriverProfileModel.updateUpiId(req.user.id, upiId);
    if (!updated) return errorResponse(res, 404, 'Driver profile not found');

    await AuditLogModel.log({
      userId: req.user.id, action: 'DRIVER_UPI_ID_UPDATED', entity: 'driver_profiles',
      entityId: req.user.id, ipAddress: req.ip,
    });

    logger.info(`UPI ID updated for driver ${req.user.id}`);
    return successResponse(res, 200, 'UPI ID saved', { upiId: updated.upi_id });
  } catch (err) {
    next(err);
  }
};

// GET /api/vehicles/drivers/me/qr-code — mirrors getMyUpiId above; lets the Payments-step QR
// picker (and the driver's own profile page) know whether one's already uploaded.
const getMyQrCode = async (req, res, next) => {
  try {
    const qrCodeUrl = await DriverProfileModel.getQrCode(req.user.id);
    return successResponse(res, 200, 'QR code fetched', { qrCodeUrl });
  } catch (err) {
    next(err);
  }
};

// POST /api/vehicles/drivers/me/qr-code — a driver's own bank/UPI app QR, as an alternative to
// the generated UPI-intent QR (see gadidosti-broker-driver's PaymentsStep). Reuses the same
// storage-provider + KYC-file-serving path as KYC document uploads (resource defaults to 'kyc'
// in storageProvider.upload — see PostgresStorageProvider.js) purely so this works identically
// under STORAGE_PROVIDER=postgres too, without a second dedicated file-serving route; the file
// itself has nothing to do with KYC review, it's just piggybacking on the same generic
// authenticated-file-storage mechanism.
const uploadMyQrCode = async (req, res, next) => {
  try {
    if (!req.file) return errorResponse(res, 422, 'No file uploaded — attach it as multipart form field "file"');

    const { url } = await storageProvider.upload({
      buffer: req.file.buffer,
      filename: req.file.originalname,
      mimeType: req.file.mimetype,
      documentKey: 'payment_qr_code',
      folder: `qr-codes/${req.user.id}`,
    });
    const absoluteUrl = toAbsoluteUrl(req, url);

    const updated = await DriverProfileModel.updateQrCode(req.user.id, absoluteUrl);
    if (!updated) return errorResponse(res, 404, 'Driver profile not found');

    await AuditLogModel.log({
      userId: req.user.id, action: 'DRIVER_QR_CODE_UPLOADED', entity: 'driver_profiles',
      entityId: req.user.id, ipAddress: req.ip,
    });

    logger.info(`Payment QR code uploaded for driver ${req.user.id}`);
    return successResponse(res, 200, 'QR code uploaded', { qrCodeUrl: updated.qr_code_url });
  } catch (err) {
    next(err);
  }
};

// DELETE /api/vehicles/drivers/me/qr-code — removes the uploaded QR, falling back to the
// generated UPI-intent QR (if a UPI ID is saved) or the other available sources.
const deleteMyQrCode = async (req, res, next) => {
  try {
    await DriverProfileModel.updateQrCode(req.user.id, null);
    logger.info(`Payment QR code removed for driver ${req.user.id}`);
    return successResponse(res, 200, 'QR code removed');
  } catch (err) {
    next(err);
  }
};

module.exports = {
  createTruck, listTrucks, listNearbyTrucks, getTruck, updateTruck, assignDriverToTruck, deleteTruck,
  lookupDriverByPhone, createDriver, registerDriver, listDrivers, listActiveDrivers, getDriver, updateDriver, deleteDriver,
  forceLogoutDriver, myAssignedTruck, updateMyStatus, updateMyTruckMode, updateMyAcceptingLoads, updateDriverLocation, getMyUpiId, updateMyUpiId,
  getMyQrCode, uploadMyQrCode, deleteMyQrCode,
};
