const cron = require('node-cron');
const BoltTrackingProvider = require('../providers/tracking/BoltTrackingProvider');
const GpsPositionHistoryModel = require('../models/gpsPositionHistory.model');
const GpsAlertModel = require('../models/gpsAlert.model');
const GpsOwnerDeviceModel = require('../models/gpsOwnerDevice.model');
const TrackingLastKnownModel = require('../models/trackingLastKnown.model');
const NotificationModel = require('../models/notification.model');
const logger = require('../utils/logger');

// The vendor (Roadcast, via BoltTrackingProvider) is live-snapshot only — no history/trip/
// alert endpoint exists on their side for this app to call. This is the actual time-series
// store: poll every device on an interval, append a row per device per poll to
// gps_position_history (tracking_last_known is left untouched — still the single-row-per-
// device fallback cache it's always been), and diff each reading against the previous one to
// detect alert-worthy transitions. Powers Trip Report, Playback, today_km, and Alerts for the
// GPS owner app — none of which have any data source without this.
const INTERVAL_SEC = parseInt(process.env.GPS_POLL_INTERVAL_SEC || '20', 10);
const OVERSPEED_LIMIT_KMPH = parseInt(process.env.GPS_OVERSPEED_LIMIT_KMPH || '80', 10);
const LOW_BATTERY_THRESHOLD = parseInt(process.env.GPS_LOW_BATTERY_THRESHOLD || '20', 10);

const ALERT_LABELS = {
  ignition_on: 'Ignition turned on',
  ignition_off: 'Ignition turned off',
  overspeed: 'Overspeed detected',
  power_cut: 'External power lost',
  low_battery: 'Device battery low',
  sos: 'SOS / alarm triggered',
};

const provider = new BoltTrackingProvider();
// Process-local — resets on a restart/deploy, which just means at most one missed transition
// right after that moment (the next poll re-establishes a baseline). Not worth persisting
// separately for that rare, low-stakes edge case.
const lastSeen = new Map();

const toBool = (v) => v === true || v === 'true' || v === 1 || v === '1';
const toNumber = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
// external_power is NOT a plain boolean despite the name — confirmed via a live check against
// the real account: values seen were '0' (no power), 0 (no power), and 12.8 (a real voltage
// reading, present when external power IS connected). toBool() alone always evaluated a real
// voltage reading as false, so power_cut was effectively undetectable before this fix. "Powered"
// now means any positive numeric reading, falling back to toBool for the rare literal true/'1'.
const externalPowerIsOn = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n > 0 : toBool(v);
};
const parseFixTime = (raw) => {
  const d = raw ? new Date(raw) : null;
  return d && !Number.isNaN(d.getTime()) ? d : new Date();
};

const fireAlert = async (imei, deviceName, type, value, latitude, longitude) => {
  try {
    await GpsAlertModel.insert({ deviceImei: imei, type, occurredAt: new Date(), latitude, longitude, value });
    const ownerIds = await GpsOwnerDeviceModel.findOwnersForImei(imei);
    await Promise.all(ownerIds.map((ownerId) => NotificationModel.create({
      userId: ownerId,
      title: `GPS Alert: ${deviceName || imei}`,
      message: `${ALERT_LABELS[type] || type}${value ? ` (${value})` : ''}`,
      type: 'gps_alert',
      meta: { device_imei: imei, alert_type: type },
    })));
  } catch (err) {
    logger.error(`gpsPollSweep: failed to record/notify alert ${type} for ${imei}: ${err.message}`);
  }
};

const pollOnce = async () => {
  let devices;
  try {
    devices = await provider.getAllDevices();
  } catch (err) {
    logger.error(`gpsPollSweep: vendor fetch failed: ${err.message}`);
    return;
  }
  if (!devices) return; // vendor call failed — provider already logged why

  for (const device of devices) {
    const imei = device.deviceImei;
    if (!imei) continue;

    const latitude = toNumber(device.latitude);
    const longitude = toNumber(device.longitude);
    const speed = toNumber(device.speed) || 0;
    const course = toNumber(device.course);
    const ignition = toBool(device.ignition);
    const externalPower = externalPowerIsOn(device.external_power);
    const batteryLevel = toNumber(device.batteryLevel);
    // totalDistance is in meters, not km — confirmed against Roadcast's own Dec 2026 pull-API
    // guide, whose worked example for this same vendor account/IMEI gives odometer (km) and
    // today_km figures that match our raw totalDistance/daily_distance divided by 1000.
    const totalDistanceM = toNumber(device.totalDistance);
    const odometerKm = totalDistanceM != null ? totalDistanceM / 1000 : null;
    const alarmRaw = device.alarm;
    const alarm = alarmRaw && alarmRaw !== 'null' ? String(alarmRaw) : null;

    try {
      await GpsPositionHistoryModel.insert({
        deviceImei: imei,
        recordedAt: parseFixTime(device.deviceFixTime || device.lastUpdate),
        latitude, longitude, speed, course, ignition, odometerKm, externalPower, batteryLevel,
      });
      // Unchanged — same cache every authenticated GET /api/tracking/devices* call has always
      // upserted; this just means the cache now also gets kept warm by the poller itself.
      await TrackingLastKnownModel.upsert({
        deviceImei: imei, deviceName: device.name, latitude, longitude, speed, course, ignition, raw: device,
      });
    } catch (err) {
      logger.error(`gpsPollSweep: failed to store position for ${imei}: ${err.message}`);
      continue;
    }

    const prev = lastSeen.get(imei);
    if (prev) {
      if (!prev.ignition && ignition) await fireAlert(imei, device.name, 'ignition_on', null, latitude, longitude);
      if (prev.ignition && !ignition) await fireAlert(imei, device.name, 'ignition_off', null, latitude, longitude);
      if (prev.speed <= OVERSPEED_LIMIT_KMPH && speed > OVERSPEED_LIMIT_KMPH) {
        await fireAlert(imei, device.name, 'overspeed', `${Math.round(speed)} km/h`, latitude, longitude);
      }
      if (prev.externalPower && !externalPower) await fireAlert(imei, device.name, 'power_cut', null, latitude, longitude);
      if (prev.batteryLevel != null && batteryLevel != null && prev.batteryLevel > LOW_BATTERY_THRESHOLD && batteryLevel <= LOW_BATTERY_THRESHOLD) {
        await fireAlert(imei, device.name, 'low_battery', `${batteryLevel}%`, latitude, longitude);
      }
      if (!prev.alarm && alarm) await fireAlert(imei, device.name, 'sos', alarm, latitude, longitude);
    }
    lastSeen.set(imei, { ignition, speed, externalPower, batteryLevel, alarm });
  }
};

const startGpsPollSweep = () => {
  cron.schedule(`*/${INTERVAL_SEC} * * * * *`, () => {
    pollOnce().catch((err) => logger.error(`gpsPollSweep: unhandled error: ${err.message}`));
  });
  logger.info(`🔔 GPS poll sweep scheduled (every ${INTERVAL_SEC}s)`);
};

module.exports = { startGpsPollSweep, pollOnce };
