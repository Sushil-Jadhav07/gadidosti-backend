const FakePlacesProvider = require('./FakePlacesProvider');
const GooglePlacesProvider = require('./GooglePlacesProvider');
const logger = require('../../utils/logger');

// PLACES_PROVIDER selects the place-search backend behind GET /api/mechanics/nearby and
// GET /api/logistics/nearby:
//
//   unset / "disabled" / anything unrecognised -> null (feature off — the endpoint answers 503)
//   "fake"                                     -> FakePlacesProvider (sample data, dev/test only)
//   "google" + GOOGLE_PLACES_API_KEY           -> GooglePlacesProvider (billable)
//   "google" without a key                     -> null, with a configuration warning
//
// Unlike the other providers in this codebase, the default is OFF rather than fake: a forgotten
// env var must never put made-up workshops and phone numbers in front of a stranded driver.
//
// Independent of ../location on purpose — this never reads LOCATION_PROVIDER or
// GOOGLE_MAPS_API_KEY, so enabling place search cannot change booking distance or pricing.
//
// The environment is read on every call (callers don't hold a module-level instance), so the
// selection always reflects the current configuration.
let warnedMissingKey = false;

const getPlacesProvider = () => {
  const selected = String(process.env.PLACES_PROVIDER || '').trim().toLowerCase();

  if (selected === 'fake') return new FakePlacesProvider();

  if (selected === 'google') {
    const apiKey = String(process.env.GOOGLE_PLACES_API_KEY || '').trim();
    if (apiKey) return new GooglePlacesProvider({ apiKey });
    if (!warnedMissingKey) {
      logger.warn('PLACES_PROVIDER=google but GOOGLE_PLACES_API_KEY is not set — place search is disabled');
      warnedMissingKey = true;
    }
    return null;
  }

  return null;
};

module.exports = { getPlacesProvider };
