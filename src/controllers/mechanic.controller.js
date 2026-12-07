const { getPlacesProvider } = require('../providers/places');
const { successResponse, errorResponse } = require('../utils/response');
const { haversineKm } = require('../utils/geo');
const logger = require('../utils/logger');
const {
  MECHANIC_CATEGORIES, DEFAULT_MECHANIC_CATEGORY, MECHANIC_RADIUS_KM, MECHANIC_MAX_RESULTS, MECHANIC_DISCLAIMER,
} = require('../constants/mechanicCategories');

// One message for "switched off" and "Google failed" — the driver can't act on the
// difference; the log line says which it was.
const UNAVAILABLE_MESSAGE = 'Mechanic search is temporarily unavailable. Please try again.';

const nonEmptyString = (value) => (typeof value === 'string' && value.trim() ? value.trim() : null);
const finiteNumber = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null);

// Raw Google place -> the mechanic object in the API contract (distanceKm is added by
// selectNearbyMechanics). Anything Google didn't send stays null / [] — nothing is guessed,
// defaulted or invented, and no field outside the contract is passed through. Returns null
// for a place that can't be shown at all (no id, no name or no coordinates).
//
// Every nested property is read defensively: the inner shape of displayName, location, the
// opening-hours objects, googleMapsLinks and attributions is taken from Google's reference
// and has not been confirmed against a live response.
const mapPlaceToMechanic = (place) => {
  const placeId = nonEmptyString(place?.id);
  const name = nonEmptyString(place?.displayName?.text) || nonEmptyString(place?.displayName);
  const latitude = finiteNumber(place?.location?.latitude);
  const longitude = finiteNumber(place?.location?.longitude);
  if (!placeId || !name || latitude == null || longitude == null) return null;

  // `phone` is the one number to show/dial: the national format when Google has it, otherwise
  // the international one. Null only when Google has neither — never a made-up number.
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
    address: nonEmptyString(place.formattedAddress),
    latitude,
    longitude,
    phone,
    internationalPhone,
    phoneAvailable: !!phone,
    rating: finiteNumber(place.rating),
    reviewCount: finiteNumber(place.userRatingCount),
    businessStatus: nonEmptyString(place.businessStatus),
    openNow: typeof openNowRaw === 'boolean' ? openNowRaw : null,
    openingHours: openingHours.length ? openingHours : null,
    googlePrimaryType: nonEmptyString(place.primaryType),
    // Always false: neither a Google place type nor a text match proves a workshop takes
    // trucks, and the backend doesn't infer it from the business name.
    specializationVerified: false,
    mapsUrl: nonEmptyString(place.googleMapsUri),
    directionsUrl: nonEmptyString(place.googleMapsLinks?.directionsUri),
    thirdPartyAttributions,
  };
};

// Google is only given the rectangle that encloses the search circle, so the real radius is
// enforced here: straight-line distance from the supplied coordinates, anything beyond
// radiusKm dropped, permanently closed businesses dropped, nearest first.
const selectNearbyMechanics = (places, { latitude, longitude, radiusKm }) => (Array.isArray(places) ? places : [])
  .map(mapPlaceToMechanic)
  .filter(Boolean)
  .filter((m) => m.businessStatus !== 'CLOSED_PERMANENTLY')
  .map((m) => ({ mechanic: m, exactKm: haversineKm(latitude, longitude, m.latitude, m.longitude) }))
  .filter(({ exactKm }) => exactKm <= radiusKm)
  .sort((a, b) => a.exactKm - b.exactKm)
  .slice(0, MECHANIC_MAX_RESULTS)
  .map(({ mechanic, exactKm }) => {
    const { placeId, name, address, latitude: lat, longitude: lng, ...rest } = mechanic;
    return { placeId, name, address, latitude: lat, longitude: lng, distanceKm: Math.round(exactKm * 10) / 10, ...rest };
  });

// ─── GET /api/mechanics/nearby ───────────────────────────────────────────────
// Live lookup of repair businesses around the supplied coordinates. Nothing is read from or
// written to the database, and nothing from Google is stored or cached between requests.
// Unrelated to mechanic_requests / trip incidents (the broker's breakdown dispatch tracker in
// trip.controller.js) — this needs no trip and creates no record.
const listNearbyMechanics = async (req, res, next) => {
  try {
    const latitude = parseFloat(req.query.latitude);
    const longitude = parseFloat(req.query.longitude);
    const radiusKm = req.query.radius_km !== undefined ? parseFloat(req.query.radius_km) : MECHANIC_RADIUS_KM.default;
    const category = req.query.category || DEFAULT_MECHANIC_CATEGORY;

    const provider = getPlacesProvider();
    if (!provider) {
      logger.warn(`Mechanic search requested by ${req.user?.id} but place search is disabled (PLACES_PROVIDER)`);
      return errorResponse(res, 503, UNAVAILABLE_MESSAGE);
    }

    let places;
    try {
      // The query text always comes from the server-side category table — never from the client.
      places = await provider.searchByText({
        query: MECHANIC_CATEGORIES[category],
        latitude,
        longitude,
        radiusKm,
        maxResults: MECHANIC_MAX_RESULTS,
      });
    } catch (err) {
      logger.error(`Mechanic search failed for ${req.user?.id} [${category}, ${radiusKm}km]: ${err.message}`);
      return errorResponse(res, 503, UNAVAILABLE_MESSAGE);
    }

    const mechanics = selectNearbyMechanics(places, { latitude, longitude, radiusKm });

    logger.info(`Mechanic search by ${req.user?.id} [${category}, ${radiusKm}km]: ${mechanics.length} result(s)`);
    return successResponse(
      res, 200,
      mechanics.length ? 'Nearby mechanics fetched' : `No mechanics found within ${radiusKm} km`,
      {
        center: { latitude, longitude },
        radiusKm,
        category,
        count: mechanics.length,
        specializationVerified: false,
        disclaimer: MECHANIC_DISCLAIMER,
        // Google requires its attribution wherever these results are shown outside a Google
        // map — surfaced here so the apps don't have to hardcode it.
        attribution: { provider: 'Google Maps', required: true },
        mechanics,
      }
    );
  } catch (err) {
    next(err);
  }
};

module.exports = { listNearbyMechanics, mapPlaceToMechanic, selectNearbyMechanics, UNAVAILABLE_MESSAGE };
