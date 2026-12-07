const PlacesProvider = require('./PlacesProvider');

// Development/test stand-in for GooglePlacesProvider — only ever selected by an explicit
// PLACES_PROVIDER=fake (see ./index.js; the default is "disabled", not fake, so these made-up
// workshops and unreachable phone numbers can never be served to a real driver by accident).
//
// Places are generated at fixed offsets from wherever the search is centred, in the same raw
// shape Google returns, so the controller's mapping/filtering/sorting is exercised the same
// way: one has no phone, one has no rating or hours, one is temporarily closed, one is
// permanently closed (dropped by the controller) and one sits far outside any allowed radius.
const KM_PER_DEGREE_LAT = 111.32;

const SAMPLES = [
  { id: 'fake-place-1', name: 'Sample Truck Repair Workshop', northKm: 2, phone: true, rating: 4.4, reviews: 128, hours: true, status: 'OPERATIONAL', type: 'car_repair' },
  { id: 'fake-place-2', name: 'Sample Highway Diesel Garage', northKm: 9, phone: false, rating: 4.0, reviews: 37, hours: true, status: 'OPERATIONAL', type: 'car_repair' },
  { id: 'fake-place-3', name: 'Sample Tyre and Puncture Point', northKm: 24, phone: true, rating: null, reviews: null, hours: false, status: 'OPERATIONAL', type: 'tire_shop' },
  { id: 'fake-place-4', name: 'Sample Heavy Vehicle Mechanic', northKm: 46, phone: true, rating: 3.8, reviews: 12, hours: true, status: 'CLOSED_TEMPORARILY', type: 'car_repair' },
  { id: 'fake-place-5', name: 'Sample Closed-Down Workshop', northKm: 5, phone: true, rating: 4.1, reviews: 9, hours: false, status: 'CLOSED_PERMANENTLY', type: 'car_repair' },
  { id: 'fake-place-6', name: 'Sample Distant Breakdown Service', northKm: 140, phone: true, rating: 4.6, reviews: 211, hours: true, status: 'OPERATIONAL', type: 'car_repair' },
];

const WEEKDAY_DESCRIPTIONS = [
  'Monday: 9:00 AM – 8:00 PM', 'Tuesday: 9:00 AM – 8:00 PM', 'Wednesday: 9:00 AM – 8:00 PM',
  'Thursday: 9:00 AM – 8:00 PM', 'Friday: 9:00 AM – 8:00 PM', 'Saturday: 9:00 AM – 8:00 PM', 'Sunday: Closed',
];

// Logistics discovery samples (GET /api/logistics/nearby). Every name starts with "TEST DATA"
// so a sample can never be mistaken for a real business. Broker and company searches return
// different lists that share one entry (the same id), to exercise de-duplication. Variety:
// no phone, no website, no rating/hours, no Maps link, temporarily closed, permanently closed
// (dropped by the controller) and one far outside any allowed radius.
const LOGISTICS_SHARED = { id: 'fake-logistics-shared', name: 'TEST DATA - Sample Transport and Logistics Co', northKm: 6, phone: true, website: true, rating: 4.2, reviews: 64, hours: true, maps: true, status: 'OPERATIONAL' };

const LOGISTICS_SAMPLES = {
  broker: [
    { id: 'fake-logistics-broker-1', name: 'TEST DATA - Sample Goods Transport Broker', northKm: 3, phone: true, website: false, rating: 4.5, reviews: 210, hours: true, maps: true, status: 'OPERATIONAL' },
    LOGISTICS_SHARED,
    { id: 'fake-logistics-broker-2', name: 'TEST DATA - Sample Truck Booking Agency', northKm: 18, phone: false, website: false, rating: 3.9, reviews: 22, hours: false, maps: true, status: 'OPERATIONAL' },
    { id: 'fake-logistics-broker-3', name: 'TEST DATA - Sample Closed-Down Transport Agent', northKm: 4, phone: true, website: false, rating: 4.0, reviews: 5, hours: false, maps: true, status: 'CLOSED_PERMANENTLY' },
    { id: 'fake-logistics-broker-4', name: 'TEST DATA - Sample Distant Lorry Broker', northKm: 150, phone: true, website: true, rating: 4.1, reviews: 80, hours: true, maps: true, status: 'OPERATIONAL' },
  ],
  company: [
    { id: 'fake-logistics-company-1', name: 'TEST DATA - Sample Logistics Pvt Ltd', northKm: 11, phone: true, website: true, rating: 4.3, reviews: 340, hours: true, maps: true, status: 'OPERATIONAL' },
    LOGISTICS_SHARED,
    { id: 'fake-logistics-company-2', name: 'TEST DATA - Sample Freight Carriers', northKm: 42, phone: true, website: true, rating: null, reviews: null, hours: false, maps: false, status: 'CLOSED_TEMPORARILY' },
    { id: 'fake-logistics-company-3', name: 'TEST DATA - Sample Cargo Movers', northKm: 75, phone: true, website: false, rating: 4.7, reviews: 19, hours: true, maps: true, status: 'OPERATIONAL' },
  ],
};

// A city search carries no coordinates, so logistics samples are then placed around this
// fixed point (Nagpur) whatever city was asked for — they are test data, not real places.
const SAMPLE_ORIGIN = { latitude: 21.1458, longitude: 79.0882 };

const isNumber = (value) => typeof value === 'number' && Number.isFinite(value);

const buildLogisticsPlace = (s, origin) => {
  const lat = Math.min(origin.latitude + s.northKm / KM_PER_DEGREE_LAT, 90);
  const place = {
    id: s.id,
    displayName: { text: s.name, languageCode: 'en' },
    formattedAddress: `TEST DATA - ${s.northKm} km north of the search point`,
    location: { latitude: lat, longitude: origin.longitude },
    businessStatus: s.status,
    primaryType: 'corporate_office',
    types: ['corporate_office', 'point_of_interest', 'establishment'],
  };
  if (s.maps) place.googleMapsUri = `https://maps.google.com/?q=${lat},${origin.longitude}`;
  if (s.website) place.websiteUri = 'https://example.com/';
  if (s.phone) {
    place.nationalPhoneNumber = '000 0000 0000';
    place.internationalPhoneNumber = '+91 00000 00000';
  }
  if (s.rating != null) {
    place.rating = s.rating;
    place.userRatingCount = s.reviews;
  }
  if (s.hours) {
    place.currentOpeningHours = { openNow: true, weekdayDescriptions: WEEKDAY_DESCRIPTIONS };
    place.regularOpeningHours = { openNow: true, weekdayDescriptions: WEEKDAY_DESCRIPTIONS };
  }
  return place;
};

class FakePlacesProvider extends PlacesProvider {
  async searchByText({ query, latitude, longitude }) {
    // The logistics queries are the only ones that mention brokers or logistics; everything
    // else (the mechanic categories) gets the workshop samples below, exactly as before.
    const text = String(query || '').toLowerCase();
    const logisticsSet = text.includes('transport broker') ? LOGISTICS_SAMPLES.broker
      : (text.includes('logistics compan') ? LOGISTICS_SAMPLES.company : null);
    if (logisticsSet) {
      const origin = isNumber(latitude) && isNumber(longitude) ? { latitude, longitude } : SAMPLE_ORIGIN;
      return logisticsSet.map((s) => buildLogisticsPlace(s, origin));
    }

    return SAMPLES.map((s) => {
      const lat = Math.min(latitude + s.northKm / KM_PER_DEGREE_LAT, 90);
      const place = {
        id: s.id,
        displayName: { text: s.name, languageCode: 'en' },
        formattedAddress: `${s.northKm} km north of the search point (sample data)`,
        location: { latitude: lat, longitude },
        businessStatus: s.status,
        primaryType: s.type,
        types: [s.type, 'point_of_interest', 'establishment'],
        googleMapsUri: `https://maps.google.com/?q=${lat},${longitude}`,
        googleMapsLinks: { directionsUri: `https://www.google.com/maps/dir/?api=1&destination=${lat},${longitude}` },
      };
      if (s.phone) {
        place.nationalPhoneNumber = '000 0000 0000';
        place.internationalPhoneNumber = '+91 00000 00000';
      }
      if (s.rating != null) {
        place.rating = s.rating;
        place.userRatingCount = s.reviews;
      }
      if (s.hours) {
        place.currentOpeningHours = { openNow: true, weekdayDescriptions: WEEKDAY_DESCRIPTIONS };
        place.regularOpeningHours = { openNow: true, weekdayDescriptions: WEEKDAY_DESCRIPTIONS };
      }
      return place;
    });
  }
}

module.exports = FakePlacesProvider;
