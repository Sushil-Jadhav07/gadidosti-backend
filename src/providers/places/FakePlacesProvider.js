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

class FakePlacesProvider extends PlacesProvider {
  async searchByText({ latitude, longitude }) {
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
