const pool = require('../config/db');

// Admin-set display name/phone for a tracker device — replaces whatever the vendor sends for
// `name`/`phone` on every read (see tracking.controller.js's withLinkedTruck). Unlike
// gps_odometer_overrides, this is a plain text replacement, not an offset — there's nothing
// numeric to add on top of. Keyed by device_imei, same reasoning as every other GPS override
// table in this codebase: a device isn't always linked to a truck yet when this gets set.
class GpsDeviceOverrideModel {
  static async findByImei(imei) {
    const result = await pool.query(`SELECT * FROM gps_device_overrides WHERE device_imei = $1`, [imei]);
    return result.rows[0] || null;
  }

  // Partial update — either field can be omitted/null to leave the other one's existing value
  // untouched, so correcting just the name doesn't blow away a phone override set earlier.
  static async upsert(imei, { displayName, displayPhone }, setBy) {
    const result = await pool.query(
      `INSERT INTO gps_device_overrides (device_imei, display_name, display_phone, set_by, set_at)
       VALUES ($1, $2, $3, $4, NOW())
       ON CONFLICT (device_imei) DO UPDATE SET
         display_name = COALESCE($2, gps_device_overrides.display_name),
         display_phone = COALESCE($3, gps_device_overrides.display_phone),
         set_by = $4, set_at = NOW()
       RETURNING *`,
      [imei, displayName || null, displayPhone || null, setBy || null]
    );
    return result.rows[0];
  }
}

module.exports = GpsDeviceOverrideModel;
