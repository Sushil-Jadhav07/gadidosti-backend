const pool = require('../config/db');

// GPS device alerts (overspeed/ignition/power/battery/sos) — detected and inserted by
// src/cron/gpsPollSweep.js as it diffs each poll against the previous one. See gpsTripDerivation.js
// for how these feed into a trip's overspeed_count/alerts totals.
class GpsAlertModel {
  static async insert({ deviceImei, type, occurredAt, latitude, longitude, value }) {
    const result = await pool.query(
      `INSERT INTO gps_alerts (device_imei, type, occurred_at, latitude, longitude, value)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
      [deviceImei, type, occurredAt, latitude ?? null, longitude ?? null, value ?? null]
    );
    return result.rows[0];
  }

  static async findByImeiInRange(imei, from, to) {
    const result = await pool.query(
      `SELECT * FROM gps_alerts WHERE device_imei = $1 AND occurred_at >= $2 AND occurred_at <= $3 ORDER BY occurred_at ASC`,
      [imei, from, to]
    );
    return result.rows;
  }

  // GET /api/tracking/alerts — every allowed device, one IST calendar day, newest first.
  static async findForImeisOnDate(imeis, dayStart, dayEnd) {
    if (!imeis || !imeis.length) return [];
    const result = await pool.query(
      `SELECT * FROM gps_alerts WHERE device_imei = ANY($1) AND occurred_at >= $2 AND occurred_at <= $3 ORDER BY occurred_at DESC`,
      [imeis, dayStart, dayEnd]
    );
    return result.rows;
  }
}

module.exports = GpsAlertModel;
