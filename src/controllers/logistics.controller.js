const { getPlacesProvider } = require('../providers/places');
const { successResponse, errorResponse } = require('../utils/response');
const { haversineKm } = require('../utils/geo');
const logger = require('../utils/logger');
const {
  LOGISTICS_CATEGORIES, LOGISTICS_CATEGORY_KEYS, LOGISTICS_RADIUS_KM, LOGISTICS_MAX_RESULTS_PER_CATEGORY,
  LOGISTICS_PLACE_FIELDS, LOGISTICS_EXCLUDED_TYPES, LOGISTICS_FREIGHT_SIGNAL_TYPES, LOGISTICS_DISCLAIMER, normalizeCity,
} = require('../constants/logisticsCategories');

// One message for "switched off" and "Google failed" — the driver can't act on the
// difference; the log line says which it was.
const UNAVAILABLE_MESSAGE = 'Logistics search is temporarily unavailable. Please try again.';

const nonEmptyString = (value) => (typeof value === 'string' && value.trim() ? value.trim() : null);
const finiteNumber = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null);

// True for a place Google itself classifies as a courier / postal / food-delivery business.
// Only Google's place types are used — never the business name — and the rule leans towards
// keeping a place whenever the picture is unclear:
//   - primary type is an excluded type                      -> excluded
//   - primary type is anything else                         -> kept (a freight company that
//     also lists courier_service among its secondary types is still a freight company)
//   - no primary type, an excluded type among `types` and no freight signal -> excluded
//   - no type information at all                            -> kept
// Limits: a courier outlet that Google has typed generically (e.g. corporate_office, or with
// no types) passes through, and so does any unrelated business Google's text search returns.
const isExcludedBusinessType = (place) => {
  const primaryType = nonEmptyString(place?.primaryType);
  if (primaryType) return LOGISTICS_EXCLUDED_TYPES.includes(primaryType);

  const types = Array.isArray(place?.types) ? place.types.filter((t) => typeof t === 'string') : [];
  if (!types.some((t) => LOGISTICS_EXCLUDED_TYPES.includes(t))) return false;
  return !types.some((t) => LOGISTICS_FREIGHT_SIGNAL_TYPES.includes(t));
};

// Raw Google place -> the business object in the API contract (distanceKm is filled in by
// selectLogisticsBusinesses). Anything Google didn't send stays null / [] — nothing is
// guessed or built, and no field outside the contract is passed through. `category` is the
// search the place was found by, not something Google confirmed about the business.
// Returns null for a place with no id or no name; coordinates may be null here, because a
// city search can still show such a place.
const mapPlaceToBusiness = (place, category) => {
  const placeId = nonEmptyString(place?.id);
  const name = nonEmptyString(place?.displayName?.text) || nonEmptyString(place?.displayName);
  if (!placeId || !name) return null;

  const lat = finiteNumber(place.location?.latitude);
  const lng = finiteNumber(place.location?.longitude);
  const hasCoordinates = lat != null && lng != null;

  // `phone` is the one number to show/dial: national format first, international as fallback.
  const internationalPhone = nonEmptyString(place.internationalPhoneNumber);
  const phone = nonEmptyString(place.nationalPhoneNumber) || internationalPhone;

  const openNowRaw = place.currentOpeningHours?.openNow ?? place.regularOpeningHours?.openNow;
  const hoursRaw = place.currentOpeningHours?.weekdayDescriptions ?? place.regularOpeningHours?.weekdayDescriptions;
  const openingHours = Array.isArray(hoursRaw) ? hoursRaw.filter((line) => typeof line === 'string') : [];

  const thirdPartyAttributions = Array.isArray(place.attributions)
    ? place.attributions
      .map((a) => ({ provider: nonEmptyString(a?.provider), providerUri: nonEmptyString(a?.providerUri) }))
      .filter((a) => a.provider)
    : [];

  return {
    placeId,
    name,
    category,
    matchedCategories: [category],
    // Always false: a Google text match is a suggestion, not proof that the business is a
    // goods broker / logistics company, and says nothing about available loads.
    categoryVerified: false,
    phone,
    phoneAvailable: !!phone,
    internationalPhone,
    address: nonEmptyString(place.formattedAddress),
    latitude: hasCoordinates ? lat : null,
    longitude: hasCoordinates ? lng : null,
    mapsUrl: nonEmptyString(place.googleMapsUri),
    websiteUrl: nonEmptyString(place.websiteUri),
    rating: finiteNumber(place.rating),
    reviewCount: finiteNumber(place.userRatingCount),
    businessStatus: nonEmptyString(place.businessStatus),
    openNow: typeof openNowRaw === 'boolean' ? openNowRaw : null,
    openingHours: openingHours.length ? openingHours : null,
    googlePrimaryType: nonEmptyString(place.primaryType),
    distanceKm: null,
    thirdPartyAttributions,
  };
};

// `resultsByCategory`: [{ category, places }] in the order the categories were searched.
// Common to both modes: map, drop courier/postal-type places (isExcludedBusinessType) and
// permanently closed businesses (temporarily closed ones are kept, with their status), and
// list each Google place id once. A business found by more than one category search keeps
// every one of them in `matchedCategories` (in search order); its single `category` is the
// search in which Google ranked it higher, the earlier-searched category winning a tie. Both
// describe which searches found the place — neither is a verified fact about the business.
//   - no `center` (city search): Google's relevance order is kept as returned, category by
//     category; no distance and no radius.
//   - with `center` (location search): places without coordinates can't be measured and are
//     skipped; the rest get a haversine distance, anything beyond radiusKm is dropped (Google
//     was only given the enclosing rectangle) and the list is sorted nearest first.
const selectLogisticsBusinesses = (resultsByCategory, { center, radiusKm } = {}) => {
  const byPlaceId = new Map(); // placeId -> { business, bestRank }
  for (const { category, places } of Array.isArray(resultsByCategory) ? resultsByCategory : []) {
    (Array.isArray(places) ? places : []).forEach((place, rank) => {
      if (isExcludedBusinessType(place)) return;
      const business = mapPlaceToBusiness(place, category);
      if (!business || business.businessStatus === 'CLOSED_PERMANENTLY') return;

      const existing = byPlaceId.get(business.placeId);
      if (!existing) {
        byPlaceId.set(business.placeId, { business, bestRank: rank });
        return;
      }
      if (!existing.business.matchedCategories.includes(category)) existing.business.matchedCategories.push(category);
      if (rank < existing.bestRank) {
        existing.bestRank = rank;
        existing.business.category = category;
      }
    });
  }
  // A Map keeps insertion order, so a place stays where it first appeared.
  const businesses = [...byPlaceId.values()].map(({ business }) => business);
  if (!center) return businesses;

  return businesses
    .filter((b) => b.latitude != null && b.longitude != null)
    .map((b) => ({ business: b, exactKm: haversineKm(center.latitude, center.longitude, b.latitude, b.longitude) }))
    .filter(({ exactKm }) => exactKm <= radiusKm)
    .sort((a, b) => a.exactKm - b.exactKm)
    .map(({ business, exactKm }) => ({ ...business, distanceKm: Math.round(exactKm * 10) / 10 }));
};

// ─── GET /api/logistics/nearby ───────────────────────────────────────────────
// Live lookup of goods transport brokers and logistics companies, either by city name or
// around the driver's coordinates. Nothing is read from or written to the database and
// nothing from Google is stored or cached. Unrelated to GadiDost's own broker accounts,
// bookings and dispatch — these are public Google listings, not platform brokers.
const listNearbyLogistics = async (req, res, next) => {
  try {
    // The validation chain guarantees exactly one mode: `city`, or latitude + longitude.
    const cityMode = req.query.city !== undefined;
    const city = cityMode ? normalizeCity(req.query.city) : null;
    const center = cityMode ? null : { latitude: parseFloat(req.query.latitude), longitude: parseFloat(req.query.longitude) };
    const radiusKm = cityMode ? null
      : (req.query.radius_km !== undefined ? parseFloat(req.query.radius_km) : LOGISTICS_RADIUS_KM.default);
    const categories = req.query.category ? [req.query.category] : LOGISTICS_CATEGORY_KEYS;
    const describe = cityMode ? `city "${city}"` : `${radiusKm}km`;

    const provider = getPlacesProvider();
    if (!provider) {
      logger.warn(`Logistics search requested by ${req.user?.id} but place search is disabled (PLACES_PROVIDER)`);
      return errorResponse(res, 503, UNAVAILABLE_MESSAGE);
    }

    let resultsByCategory;
    try {
      // One request per category, at most two per search. The query text is the category's
      // fixed text, plus the validated city name in city mode — nothing else from the client.
      resultsByCategory = await Promise.all(categories.map(async (category) => ({
        category,
        places: await provider.searchByText({
          query: cityMode ? `${LOGISTICS_CATEGORIES[category]} in ${city}` : LOGISTICS_CATEGORIES[category],
          ...(cityMode ? {} : { latitude: center.latitude, longitude: center.longitude, radiusKm }),
          maxResults: LOGISTICS_MAX_RESULTS_PER_CATEGORY,
          fields: LOGISTICS_PLACE_FIELDS,
        }),
      })));
    } catch (err) {
      // If either category's search fails the whole search fails, rather than presenting
      // half the answer as if it were complete.
      logger.error(`Logistics search failed for ${req.user?.id} [${categories.join('+')}, ${describe}]: ${err.message}`);
      return errorResponse(res, 503, UNAVAILABLE_MESSAGE);
    }

    const results = selectLogisticsBusinesses(resultsByCategory, cityMode ? {} : { center, radiusKm });

    logger.info(`Logistics search by ${req.user?.id} [${categories.join('+')}, ${describe}]: ${results.length} result(s)`);
    return successResponse(
      res, 200,
      results.length ? 'Logistics businesses retrieved successfully' : 'No logistics businesses found',
      {
        searchMode: cityMode ? 'city' : 'location',
        city,
        center,
        radiusKm,
        categories,
        total: results.length,
        categoryVerified: false,
        disclaimer: LOGISTICS_DISCLAIMER,
        // Google requires its attribution wherever these results are shown outside a Google map.
        attribution: { provider: 'Google Maps', required: true },
        results,
      }
    );
  } catch (err) {
    next(err);
  }
};

module.exports = {
  listNearbyLogistics, mapPlaceToBusiness, selectLogisticsBusinesses, isExcludedBusinessType, UNAVAILABLE_MESSAGE,
};
