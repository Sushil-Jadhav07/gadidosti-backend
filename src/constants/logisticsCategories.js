// Logistics discovery (GET /api/logistics/nearby) — the fixed categories a driver can search
// and the exact text each one sends to Google Places Text Search (New).
//
// As with mechanic discovery, the search text always comes from this table. The only client
// text that ever reaches Google is a validated city name (see normalizeCity / isValidCity),
// appended as "<query> in <city>".
const LOGISTICS_CATEGORIES = {
  goods_transport_broker: 'goods transport brokers',
  logistics_company: 'logistics companies',
};

const LOGISTICS_CATEGORY_KEYS = Object.keys(LOGISTICS_CATEGORIES);

// GPS searches only. Out-of-range values are rejected with 422, never clamped. A city search
// has no radius at all.
const LOGISTICS_RADIUS_KM = { min: 1, default: 50, max: 100 };

// Google returns at most 20 places per Text Search page; one page per category is requested.
const LOGISTICS_MAX_RESULTS_PER_CATEGORY = 20;

// The place fields this feature needs (bare names; the provider adds the "places." prefix).
// Phone, website, rating, review count and opening hours all sit in Google's "Text Search
// Enterprise" billing tier — the same tier mechanic search already uses, so websiteUri does not
// raise it. Don't add fields without checking the Places data-fields table first.
const LOGISTICS_PLACE_FIELDS = [
  'id',
  'displayName',
  'formattedAddress',
  'location',
  'businessStatus',
  'primaryType',
  'types',
  'googleMapsUri',
  'nationalPhoneNumber',
  'internationalPhoneNumber',
  'websiteUri',
  'rating',
  'userRatingCount',
  'currentOpeningHours',
  'regularOpeningHours',
  'attributions',
];

// Businesses that are clearly not goods transport / freight, judged by Google's own place
// types (all taken from Google's published Table A — none are made up, and business names are
// never used). Deliberately short and conservative:
//   - courier_service, post_office            -> parcel / document / postal outlets
//   - food_delivery, meal_delivery, pizza_delivery -> food delivery, never goods transport
// NOT excluded, because real freight businesses carry them: shipping_service,
// transportation_service, moving_company, storage, corporate_office.
const LOGISTICS_EXCLUDED_TYPES = ['courier_service', 'post_office', 'food_delivery', 'meal_delivery', 'pizza_delivery'];

// When Google gives no primary type, one of these among a place's types is taken as a sign of
// goods movement, and the place is kept even if an excluded type is also listed.
const LOGISTICS_FREIGHT_SIGNAL_TYPES = ['transportation_service', 'shipping_service', 'moving_company'];

const LOGISTICS_DISCLAIMER = 'Business categories and information are sourced from Google Places and have not been independently verified by GadiDost. Contact the business to confirm its transport services and availability.';

// City names: letters (any script) plus spaces, dots, commas, hyphens and apostrophes — enough
// for "Navi Mumbai", "Chhatrapati Sambhajinagar" or "Nagpur, Maharashtra", and nothing that
// could turn the Google query into something else (no digits, quotes, operators or symbols).
const CITY_MAX_LENGTH = 100;
const CITY_MIN_LENGTH = 2;
const CITY_PATTERN = /^[\p{L}\p{M}][\p{L}\p{M} .,'-]*$/u;

const normalizeCity = (value) => (typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : '');

// The pattern is checked against the value as sent (only trimmed), so a tab or line break
// inside it is rejected rather than quietly turned into a space by normalizeCity.
const isValidCity = (value) => {
  if (typeof value !== 'string') return false;
  const city = normalizeCity(value);
  return city.length >= CITY_MIN_LENGTH && city.length <= CITY_MAX_LENGTH && CITY_PATTERN.test(value.trim());
};

module.exports = {
  LOGISTICS_CATEGORIES,
  LOGISTICS_CATEGORY_KEYS,
  LOGISTICS_RADIUS_KM,
  LOGISTICS_MAX_RESULTS_PER_CATEGORY,
  LOGISTICS_PLACE_FIELDS,
  LOGISTICS_EXCLUDED_TYPES,
  LOGISTICS_FREIGHT_SIGNAL_TYPES,
  LOGISTICS_DISCLAIMER,
  CITY_MAX_LENGTH,
  CITY_MIN_LENGTH,
  normalizeCity,
  isValidCity,
};
