const pool = require('../config/db');
const { getLocationProvider } = require('../providers/location');
const logger = require('../utils/logger');

// Reverse geocoding already exists (GoogleMapsLocationProvider.reverseGeocode) but was never
// called anywhere — every live position shown in the GPS tracking screens still needs an
// address, and re-billing Google for the same truck sitting at the same spot every poll would
// be wasteful. Cached by rounding to 3 decimal places (~111m grid, per the GPS API spec's own
// suggestion) in the geocode_cache table.
const round3 = (n) => Math.round(Number(n) * 1000) / 1000;

const getCachedAddress = async (lat, lng) => {
  if (lat == null || lng == null) return null;
  const latR = round3(lat);
  const lngR = round3(lng);

  const cached = await pool.query(
    `SELECT address FROM geocode_cache WHERE lat_rounded = $1 AND lng_rounded = $2`,
    [latR, lngR]
  );
  if (cached.rows[0]) return cached.rows[0].address;

  try {
    const result = await getLocationProvider().reverseGeocode({ lat, lng });
    const address = result?.address || null;
    if (address) {
      await pool.query(
        `INSERT INTO geocode_cache (lat_rounded, lng_rounded, address) VALUES ($1,$2,$3)
         ON CONFLICT (lat_rounded, lng_rounded) DO UPDATE SET address = EXCLUDED.address, updated_at = NOW()`,
        [latR, lngR, address]
      );
    }
    return address;
  } catch (err) {
    logger.error(`addressCache: reverse geocode failed for ${lat},${lng}: ${err.message}`);
    return null;
  }
};

module.exports = { getCachedAddress };
