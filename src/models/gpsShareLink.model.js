const crypto = require('crypto');
const pool = require('../config/db');

// Live-location share links for a GPS device's vehicle Share sheet — see
// tracking.controller.js's createDeviceShareLink/getPublicDeviceTracking. Unlike
// BookingModel.getOrCreateTrackingShareToken (one lazily-generated, reused token per booking),
// a fresh token is minted on every call here, each with its own independent expiry, since the
// whole point is a "share for the next N hours" action the vehicle's Share sheet repeats
// on demand, not a single permanent link.
class GpsShareLinkModel {
  static async create({ deviceImei, createdBy, expiresAt }) {
    const token = crypto.randomBytes(24).toString('hex');
    const result = await pool.query(
      `INSERT INTO gps_share_links (token, device_imei, created_by, expires_at)
       VALUES ($1, $2, $3, $4) RETURNING *`,
      [token, deviceImei, createdBy || null, expiresAt]
    );
    return result.rows[0];
  }

  // Only ever returns a link that hasn't expired yet — an expired row is treated identically to
  // a nonexistent one by the public endpoint (404 either way), so there's no need for a separate
  // cleanup job; stale rows are just inert dead weight until someone adds one.
  static async findValidByToken(token) {
    const result = await pool.query(
      `SELECT * FROM gps_share_links WHERE token = $1 AND expires_at > NOW()`,
      [token]
    );
    return result.rows[0] || null;
  }
}

module.exports = GpsShareLinkModel;
