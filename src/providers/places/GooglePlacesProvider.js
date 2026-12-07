const PlacesProvider = require('./PlacesProvider');
const logger = require('../../utils/logger');

// Places API (New) — Text Search. A different host, verb and auth scheme from the legacy
// Maps web services in ../location/GoogleMapsLocationProvider.js (GET + ?key=), which is why
// this is its own client rather than another method on that class.
const TEXT_SEARCH_URL = 'https://places.googleapis.com/v1/places:searchText';
const REQUEST_TIMEOUT_MS = 8000;
const MAX_PAGE_SIZE = 20;
// Deliberately on the low side of the real figure (~110.6-111.7 km per degree): it makes the
// rectangle a fraction larger than strictly needed, so a place right at the edge of the
// requested radius is never left out of what Google is asked for. The caller's distance
// filter trims the excess.
const KM_PER_DEGREE_LAT = 110.5;

// The field mask is mandatory (Google rejects a request without one) and decides the billing
// tier: phone, rating, review count and opening hours put this request on the "Text Search
// Enterprise" SKU. Adding a field can raise the tier — don't add any without checking the
// Places data-fields table first, and never use '*'.
const FIELD_MASK = [
  'places.id',
  'places.displayName',
  'places.formattedAddress',
  'places.location',
  'places.businessStatus',
  'places.primaryType',
  'places.types',
  'places.googleMapsUri',
  'places.googleMapsLinks',
  'places.nationalPhoneNumber',
  'places.internationalPhoneNumber',
  'places.rating',
  'places.userRatingCount',
  'places.currentOpeningHours',
  'places.regularOpeningHours',
  'places.attributions',
].join(',');

// Text Search only accepts a rectangle as a hard location restriction (a circle is a bias, and
// capped at 50km), so the requested circle is sent as the rectangle that encloses it. The
// caller still has to trim the corners with a real distance check.
const buildBoundingRectangle = ({ latitude, longitude, radiusKm }) => {
  const dLat = radiusKm / KM_PER_DEGREE_LAT;
  // Longitude degrees shrink towards the poles; the floor keeps the divisor away from zero.
  const cosLat = Math.max(Math.cos((latitude * Math.PI) / 180), 0.01);
  const dLng = radiusKm / (KM_PER_DEGREE_LAT * cosLat);
  return {
    low: {
      latitude: Math.max(latitude - dLat, -90),
      longitude: Math.max(longitude - dLng, -180),
    },
    high: {
      latitude: Math.min(latitude + dLat, 90),
      longitude: Math.min(longitude + dLng, 180),
    },
  };
};

const buildRequestBody = ({ query, latitude, longitude, radiusKm, maxResults }) => ({
  textQuery: query,
  pageSize: Math.min(Math.max(parseInt(maxResults, 10) || MAX_PAGE_SIZE, 1), MAX_PAGE_SIZE),
  rankPreference: 'DISTANCE',
  regionCode: 'IN',
  languageCode: 'en',
  locationRestriction: { rectangle: buildBoundingRectangle({ latitude, longitude, radiusKm }) },
});

const unavailable = (reason) => new Error(`Places search unavailable: ${reason}`);

class GooglePlacesProvider extends PlacesProvider {
  constructor({ apiKey, timeoutMs } = {}) {
    super();
    this.apiKey = apiKey || process.env.GOOGLE_PLACES_API_KEY;
    this.timeoutMs = timeoutMs || REQUEST_TIMEOUT_MS;
  }

  // One request, first page only — no pageToken follow-ups, no retries, no Place Details.
  // Each of those would be another billed call.
  async searchByText({ query, latitude, longitude, radiusKm, maxResults }) {
    if (!this.apiKey) throw unavailable('GOOGLE_PLACES_API_KEY is not configured');

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);
    let res;
    try {
      res = await fetch(TEXT_SEARCH_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Goog-Api-Key': this.apiKey,
          'X-Goog-FieldMask': FIELD_MASK,
        },
        body: JSON.stringify(buildRequestBody({ query, latitude, longitude, radiusKm, maxResults })),
        signal: controller.signal,
      });
    } catch (err) {
      const reason = err?.name === 'AbortError' ? `timed out after ${this.timeoutMs}ms` : (err?.message || 'network error');
      logger.error(`Places Text Search request failed: ${reason}`);
      throw unavailable(reason);
    } finally {
      clearTimeout(timeout);
    }

    // Success is judged by HTTP status. The error body's shape isn't relied on — it's only
    // logged (truncated) to help diagnose a bad key, a disabled API or an exhausted quota.
    if (!res.ok) {
      let detail = '';
      try { detail = String(await res.text()).slice(0, 300); } catch { /* body unreadable — status is enough */ }
      logger.warn(`Places Text Search returned HTTP ${res.status}${detail ? `: ${detail}` : ''}`);
      throw unavailable(`HTTP ${res.status}`);
    }

    let data;
    try {
      data = await res.json();
    } catch (err) {
      logger.error(`Places Text Search returned an unreadable body: ${err.message}`);
      throw unavailable('unreadable response');
    }

    // No matches comes back as a 2xx with no `places` key at all — an empty result, not an error.
    return Array.isArray(data?.places) ? data.places : [];
  }
}

module.exports = GooglePlacesProvider;
module.exports.TEXT_SEARCH_URL = TEXT_SEARCH_URL;
module.exports.FIELD_MASK = FIELD_MASK;
module.exports.REQUEST_TIMEOUT_MS = REQUEST_TIMEOUT_MS;
module.exports.buildBoundingRectangle = buildBoundingRectangle;
module.exports.buildRequestBody = buildRequestBody;
