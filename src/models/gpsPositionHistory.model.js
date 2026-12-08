const pool = require('../config/db');

// Time-series position log — the actual history store this app was missing entirely.
// tracking_last_known (trackingLastKnown.model.js) is a single overwritten row per device, kept
// unchanged for its own fallback purpose; this is append-only, written once per device per poll
// by src/cron/gpsPollSweep.js, and is what Trip Report/Playback/today_km are derived from.
class GpsPositionHistoryModel {
  static async insert({ deviceImei, recordedAt, latitude, longitude, speed, course, ignition, odometerKm, externalPower, batteryLevel }) {
    const result = await pool.query(
      `INSERT INTO gps_position_history
         (device_imei, recorded_at, latitude, longitude, speed, course, ignition, odometer_km, external_power, battery_level)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       RETURNING *`,
      [deviceImei, recordedAt, latitude ?? null, longitude ?? null, speed ?? null, course ?? null,
        ignition ?? null, odometerKm ?? null, externalPower ?? null, batteryLevel ?? null]
    );
    return result.rows[0];
  }

  // Ordered oldest-first — every caller (playback, trip derivation) walks the range forward.
  static async findByImeiInRange(imei, from, to) {
    const result = await pool.query(
      `SELECT * FROM gps_position_history WHERE device_imei = $1 AND recorded_at >= $2 AND recorded_at <= $3
       ORDER BY recorded_at ASC`,
      [imei, from, to]
    );
    return result.rows;
  }

  // today_km: first and last odometer reading since local-day start — two rows is enough, no
  // need to pull the whole day's point set just for this.
  static async findFirstAndLastOdometerSince(imei, since) {
    const result = await pool.query(
      `SELECT
         (SELECT odometer_km FROM gps_position_history WHERE device_imei = $1 AND recorded_at >= $2 AND odometer_km IS NOT NULL ORDER BY recorded_at ASC LIMIT 1) AS first_odometer,
         (SELECT odometer_km FROM gps_position_history WHERE device_imei = $1 AND recorded_at >= $2 AND odometer_km IS NOT NULL ORDER BY recorded_at DESC LIMIT 1) AS last_odometer`,
      [imei, since]
    );
    return result.rows[0];
  }
}

module.exports = GpsPositionHistoryModel;
