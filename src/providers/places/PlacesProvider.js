/**
 * Business/place search — deliberately separate from ../location (LocationProvider), which
 * backs booking distance and pricing. Nothing here reads LOCATION_PROVIDER or
 * GOOGLE_MAPS_API_KEY, so turning place search on or off can never change a booking quote.
 *
 * @typedef {Object} PlaceSearchParams
 * @property {string} query      - fixed server-side search text (see constants/mechanicCategories.js)
 * @property {number} [latitude]  - search centre
 * @property {number} [longitude] - search centre
 * @property {number} [radiusKm]  - search radius around the centre. Centre and radius go
 *   together: without all three the search is not limited to an area (a city-name query).
 * @property {number} [maxResults]
 * @property {string[]} [fields]  - place fields to request; the mechanic set when omitted
 */
class PlacesProvider {
  /**
   * @param {PlaceSearchParams} params
   * @returns {Promise<Object[]>} raw place objects in Google Places API (New) shape — an empty
   *   array when nothing matched. Throws when the search itself could not be performed.
   */
  async searchByText(params) {
    throw new Error('PlacesProvider.searchByText not implemented');
  }
}

module.exports = PlacesProvider;
