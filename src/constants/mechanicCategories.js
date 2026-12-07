// Mechanic discovery (GET /api/mechanics/nearby) — the fixed set of categories a driver can
// search by, and the exact text each one sends to Google Places Text Search (New).
//
// Google has no place type for truck / heavy-vehicle repair (the closest is `car_repair`), so
// the search is a text query. The query ALWAYS comes from this table: nothing the client
// types is ever forwarded to Google, which keeps the endpoint from being used as a general
// (billable) Google search proxy.
const MECHANIC_CATEGORIES = {
  truck_repair: 'truck repair workshop',
  heavy_vehicle_repair: 'heavy vehicle mechanic',
  diesel_engine_repair: 'diesel engine repair',
  truck_tyre_repair: 'truck tyre repair',
  roadside_assistance: 'truck breakdown roadside assistance',
};

const MECHANIC_CATEGORY_KEYS = Object.keys(MECHANIC_CATEGORIES);
const DEFAULT_MECHANIC_CATEGORY = 'truck_repair';

// Search radius limits, in km. Out-of-range values are rejected with 422 (never clamped).
// The 100km maximum is the application's own limit — it is enforced by a bounding rectangle
// sent to Google plus a server-side haversine filter, not by Google's 50km circle limit.
const MECHANIC_RADIUS_KM = { min: 1, default: 50, max: 100 };

// Google returns at most 20 places per Text Search page; only the first page is requested.
const MECHANIC_MAX_RESULTS = 20;

// Shown with every result set — a text match on Google does not prove a workshop services
// heavy vehicles, so every mechanic is returned with specializationVerified: false.
const MECHANIC_DISCLAIMER = 'Results come from Google Maps and are not verified by GadiDost. Confirm that the workshop services your vehicle before travelling.';

module.exports = {
  MECHANIC_CATEGORIES,
  MECHANIC_CATEGORY_KEYS,
  DEFAULT_MECHANIC_CATEGORY,
  MECHANIC_RADIUS_KM,
  MECHANIC_MAX_RESULTS,
  MECHANIC_DISCLAIMER,
};
