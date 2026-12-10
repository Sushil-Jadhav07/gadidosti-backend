const pool = require('../config/db');

// Admin-set correction, applied on top of whatever the vendor currently reports (see
// tracking.controller.js's withLinkedTruck) — stored as an offset, not an absolute value, so it
// keeps working correctly as the vendor's own raw odometer keeps climbing day to day. Keyed by
// device_imei (not truck_id) for the same reason every other GPS table in this codebase is:
// a device isn't always linked to a truck yet when this gets set.
class GpsOdometerOverrideModel {
  static async findByImei(imei) {
    const result = await pool.query(`SELECT * FROM gps_odometer_overrides WHERE device_imei = $1`, [imei]);
    return result.rows[0] || null;
  }

  static async upsert(imei, offsetKm, setBy) {
    const result = await pool.query(
      `INSERT INTO gps_odometer_overrides (device_imei, offset_km, set_by, set_at)
       VALUES ($1, $2, $3, NOW())
       ON CONFLICT (device_imei) DO UPDATE SET offset_km = $2, set_by = $3, set_at = NOW()
       RETURNING *`,
      [imei, offsetKm, setBy || null]
    );
    return result.rows[0];
  }
}

module.exports = GpsOdometerOverrideModel;
