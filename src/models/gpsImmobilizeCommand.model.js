const pool = require('../config/db');

// See the migration comment in migrate.js — no vendor command/relay API is integrated, so
// every row this creates is status='failed' with an explanatory note, never a false 'sent'.
// The shape exists (and is exposed via GET .../immobilize/history) so the GPS owner app's
// already-built screen has something real to show, and so a genuine integration later only
// needs to change where status gets set, not the schema or the history endpoint.
class GpsImmobilizeCommandModel {
  static async create({ deviceImei, action, status, note, sentBy }) {
    const result = await pool.query(
      `INSERT INTO gps_immobilize_commands (device_imei, action, status, note, sent_by)
       VALUES ($1,$2,$3,$4,$5) RETURNING *`,
      [deviceImei, action, status, note || null, sentBy || null]
    );
    return result.rows[0];
  }

  // Device-list `immobilized: true|false` field — true only if the MOST RECENT command for this
  // device was an 'on' that actually got 'confirmed'. Since nothing ever sets 'confirmed' today
  // (no real vendor integration), this always correctly evaluates false — an honest reflection
  // of real-world state, not a placeholder lie.
  static async isImmobilized(imei) {
    const result = await pool.query(
      `SELECT action, status FROM gps_immobilize_commands WHERE device_imei = $1 ORDER BY sent_at DESC LIMIT 1`,
      [imei]
    );
    const latest = result.rows[0];
    return !!(latest && latest.action === 'on' && latest.status === 'confirmed');
  }

  static async findByImei(imei, { limit = 50 } = {}) {
    const result = await pool.query(
      `SELECT c.*, u.name AS sent_by_name FROM gps_immobilize_commands c
       LEFT JOIN users u ON u.id = c.sent_by
       WHERE c.device_imei = $1 ORDER BY c.sent_at DESC LIMIT $2`,
      [imei, limit]
    );
    return result.rows;
  }
}

module.exports = GpsImmobilizeCommandModel;
