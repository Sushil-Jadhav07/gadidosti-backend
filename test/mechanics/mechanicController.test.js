const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const {
  listNearbyMechanics, mapPlaceToMechanic, selectNearbyMechanics, UNAVAILABLE_MESSAGE,
} = require('../../src/controllers/mechanic.controller');
const { buildBoundingRectangle } = require('../../src/providers/places/GooglePlacesProvider');
const { MECHANIC_DISCLAIMER } = require('../../src/constants/mechanicCategories');
const { haversineKm } = require('../../src/utils/geo');

const ENV_KEYS = ['PLACES_PROVIDER', 'GOOGLE_PLACES_API_KEY'];
const CENTER = { latitude: 21.1458, longitude: 79.0882 };
const KM_PER_DEGREE = 111.195; // matches haversineKm's earth radius

const MECHANIC_FIELDS = [
  'placeId', 'name', 'address', 'latitude', 'longitude', 'distanceKm', 'phone', 'internationalPhone',
  'phoneAvailable', 'rating', 'reviewCount', 'businessStatus', 'openNow', 'openingHours',
  'googlePrimaryType', 'specializationVerified', 'mapsUrl', 'directionsUrl', 'thirdPartyAttributions',
];

let savedEnv;
let savedFetch;
let fetchCalls;

beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  ENV_KEYS.forEach((k) => delete process.env[k]);
  savedFetch = global.fetch;
  fetchCalls = [];
  global.fetch = async () => { throw new Error('network access is not allowed in tests'); };
});

afterEach(() => {
  ENV_KEYS.forEach((k) => {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  });
  global.fetch = savedFetch;
});

// A raw place in Google's shape, `km` due north (or at `bearing` degrees) of the centre.
const placeAt = (id, km, overrides = {}, bearing = 0) => {
  const rad = (bearing * Math.PI) / 180;
  return {
    id,
    displayName: { text: `Workshop ${id}`, languageCode: 'en' },
    formattedAddress: `${id} Highway Road, Nagpur, Maharashtra, India`,
    location: {
      latitude: CENTER.latitude + (km / KM_PER_DEGREE) * Math.cos(rad),
      longitude: CENTER.longitude + (km / (KM_PER_DEGREE * Math.cos((CENTER.latitude * Math.PI) / 180))) * Math.sin(rad),
    },
    businessStatus: 'OPERATIONAL',
    primaryType: 'car_repair',
    types: ['car_repair', 'point_of_interest'],
    googleMapsUri: `https://maps.google.com/?cid=${id}`,
    googleMapsLinks: { directionsUri: `https://www.google.com/maps/dir//${id}` },
    nationalPhoneNumber: '000 0000 0000',
    internationalPhoneNumber: '+91 00000 00000',
    rating: 4.3,
    userRatingCount: 57,
    currentOpeningHours: { openNow: true, weekdayDescriptions: ['Monday: 9:00 AM – 8:00 PM'] },
    regularOpeningHours: { openNow: true, weekdayDescriptions: ['Monday: 9:00 AM – 8:00 PM'] },
    ...overrides,
  };
};

const useGoogle = (places, status = 200) => {
  process.env.PLACES_PROVIDER = 'google';
  process.env.GOOGLE_PLACES_API_KEY = 'test-key';
  global.fetch = async (url, options) => {
    fetchCalls.push({ url, options, body: JSON.parse(options.body) });
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => (places === undefined ? {} : { places }),
      text: async () => '{"error":{"message":"API key not valid","status":"INVALID_ARGUMENT"}}',
    };
  };
};

const callController = async (query) => {
  const req = { query: { ...CENTER, ...query }, user: { id: 'driver-1', role: 'driver' } };
  Object.keys(req.query).forEach((k) => { req.query[k] = String(req.query[k]); });
  const res = {
    statusCode: null,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
  let nextError;
  await listNearbyMechanics(req, res, (err) => { nextError = err; });
  assert.equal(nextError, undefined, `controller passed an error to next(): ${nextError?.stack}`);
  return res;
};

describe('provider availability', () => {
  test('answers 503 in the standard envelope when place search is disabled (the default)', async () => {
    const res = await callController();
    assert.equal(res.statusCode, 503);
    assert.deepEqual(res.body, { success: false, message: UNAVAILABLE_MESSAGE });
  });

  test('answers 503 when PLACES_PROVIDER=google has no key, without calling Google', async () => {
    process.env.PLACES_PROVIDER = 'google';
    let called = false;
    global.fetch = async () => { called = true; throw new Error('must not be called'); };
    const res = await callController();
    assert.equal(res.statusCode, 503);
    assert.equal(res.body.success, false);
    assert.equal(called, false);
  });

  test('answers 503 without leaking details when Google returns an error', async () => {
    for (const status of [400, 403, 429, 500]) {
      useGoogle([], status);
      const res = await callController();
      assert.equal(res.statusCode, 503, `Google HTTP ${status}`);
      assert.deepEqual(res.body, { success: false, message: UNAVAILABLE_MESSAGE });
      assert.ok(!JSON.stringify(res.body).includes('API key'));
    }
  });

  test('answers 503 when the request to Google fails outright', async () => {
    process.env.PLACES_PROVIDER = 'google';
    process.env.GOOGLE_PLACES_API_KEY = 'test-key';
    global.fetch = async () => { throw new Error('socket hang up'); };
    const res = await callController();
    assert.equal(res.statusCode, 503);
    assert.deepEqual(res.body, { success: false, message: UNAVAILABLE_MESSAGE });
  });
});

describe('radius and category defaults', () => {
  test('defaults to 50 km and truck_repair', async () => {
    useGoogle([]);
    const res = await callController();

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.data.radiusKm, 50);
    assert.equal(res.body.data.category, 'truck_repair');
    assert.equal(fetchCalls.length, 1);
    assert.equal(fetchCalls[0].body.textQuery, 'truck repair workshop');
    assert.deepEqual(
      fetchCalls[0].body.locationRestriction.rectangle,
      buildBoundingRectangle({ ...CENTER, radiusKm: 50 })
    );
  });

  test('passes the requested radius through unchanged (1, 75 and 100 km)', async () => {
    for (const radius of [1, 75, 100]) {
      fetchCalls = [];
      useGoogle([]);
      const res = await callController({ radius_km: radius });
      assert.equal(res.body.data.radiusKm, radius);
      assert.deepEqual(
        fetchCalls[0].body.locationRestriction.rectangle,
        buildBoundingRectangle({ ...CENTER, radiusKm: radius })
      );
    }
  });

  test('sends the server-side query text for each category, one request per search', async () => {
    const expected = {
      truck_repair: 'truck repair workshop',
      heavy_vehicle_repair: 'heavy vehicle mechanic',
      diesel_engine_repair: 'diesel engine repair',
      truck_tyre_repair: 'truck tyre repair',
      roadside_assistance: 'truck breakdown roadside assistance',
    };
    for (const [category, textQuery] of Object.entries(expected)) {
      fetchCalls = [];
      useGoogle([]);
      const res = await callController({ category });
      assert.equal(res.body.data.category, category);
      assert.equal(fetchCalls.length, 1);
      assert.equal(fetchCalls[0].body.textQuery, textQuery);
    }
  });
});

describe('radius enforcement and ordering', () => {
  test('drops places inside the rectangle but outside the circle', async () => {
    // A point in the corner of the 50 km bounding rectangle (48 km north and 48 km east):
    // Google may return it, but it is about 68 km away.
    const corner = placeAt('corner', 48);
    corner.location.longitude = placeAt('east', 48, {}, 90).location.longitude;
    const cornerKm = haversineKm(CENTER.latitude, CENTER.longitude, corner.location.latitude, corner.location.longitude);
    const rect = buildBoundingRectangle({ ...CENTER, radiusKm: 50 });
    assert.ok(corner.location.latitude <= rect.high.latitude && corner.location.longitude <= rect.high.longitude);
    assert.ok(cornerKm > 50);

    useGoogle([placeAt('near', 10), corner, placeAt('edge-in', 49.5), placeAt('edge-out', 50.5), placeAt('far', 90)]);
    const res = await callController();

    assert.deepEqual(res.body.data.mechanics.map((m) => m.placeId), ['near', 'edge-in']);
    assert.equal(res.body.data.count, 2);
    for (const m of res.body.data.mechanics) assert.ok(m.distanceKm <= 50);
  });

  test('a 100 km search keeps places up to 100 km and nothing beyond', async () => {
    useGoogle([placeAt('a', 99), placeAt('b', 101), placeAt('c', 60, {}, 135), placeAt('d', 140)]);
    const res = await callController({ radius_km: 100 });
    assert.deepEqual(res.body.data.mechanics.map((m) => m.placeId), ['c', 'a']);
  });

  test('a 1 km search keeps only places within 1 km', async () => {
    useGoogle([placeAt('a', 0.4), placeAt('b', 1.2), placeAt('c', 0.9, {}, 200)]);
    const res = await callController({ radius_km: 1 });
    assert.deepEqual(res.body.data.mechanics.map((m) => m.placeId), ['a', 'c']);
  });

  test('sorts nearest first regardless of the order Google returned', async () => {
    useGoogle([
      placeAt('p30', 30, {}, 90), placeAt('p5', 5, {}, 180), placeAt('p45', 45, {}, 270),
      placeAt('p1', 1, {}, 45), placeAt('p12', 12),
    ]);
    const res = await callController();
    const { mechanics } = res.body.data;

    assert.deepEqual(mechanics.map((m) => m.placeId), ['p1', 'p5', 'p12', 'p30', 'p45']);
    const distances = mechanics.map((m) => m.distanceKm);
    assert.deepEqual(distances, [...distances].sort((a, b) => a - b));
    assert.deepEqual(distances, [1, 5, 12, 30, 45]);
  });

  test('distanceKm is the haversine distance from the supplied coordinates, to 1 decimal', () => {
    const place = placeAt('x', 23.456, {}, 60);
    const [mechanic] = selectNearbyMechanics([place], { ...CENTER, radiusKm: 50 });
    const exact = haversineKm(CENTER.latitude, CENTER.longitude, place.location.latitude, place.location.longitude);
    assert.equal(mechanic.distanceKm, Math.round(exact * 10) / 10);
  });

  test('drops permanently closed businesses but keeps temporarily closed ones', async () => {
    useGoogle([
      placeAt('open', 3),
      placeAt('gone', 4, { businessStatus: 'CLOSED_PERMANENTLY' }),
      placeAt('paused', 6, { businessStatus: 'CLOSED_TEMPORARILY' }),
    ]);
    const res = await callController();
    assert.deepEqual(res.body.data.mechanics.map((m) => m.placeId), ['open', 'paused']);
    assert.equal(res.body.data.mechanics[1].businessStatus, 'CLOSED_TEMPORARILY');
  });

  test('never returns more than 20 results', () => {
    const places = Array.from({ length: 35 }, (_, i) => placeAt(`p${i}`, 1 + i));
    assert.equal(selectNearbyMechanics(places, { ...CENTER, radiusKm: 100 }).length, 20);
  });
});

describe('response contract', () => {
  test('returns the approved envelope and mechanic fields — and nothing else from Google', async () => {
    useGoogle([placeAt('one', 7, {
      attributions: [{ provider: 'Example Listings', providerUri: 'https://example.com' }],
      reviews: [{ text: 'should never be passed through' }],
      photos: [{ name: 'places/one/photos/abc' }],
    })]);
    const res = await callController();

    assert.equal(res.statusCode, 200);
    assert.deepEqual(Object.keys(res.body), ['success', 'message', 'data']);
    assert.equal(res.body.success, true);
    assert.equal(res.body.message, 'Nearby mechanics fetched');

    const { data } = res.body;
    assert.deepEqual(Object.keys(data), [
      'center', 'radiusKm', 'category', 'count', 'specializationVerified', 'disclaimer', 'attribution', 'mechanics',
    ]);
    assert.deepEqual(data.center, CENTER);
    assert.equal(data.count, 1);
    assert.equal(data.specializationVerified, false);
    assert.equal(data.disclaimer, MECHANIC_DISCLAIMER);
    assert.equal(
      data.disclaimer,
      'Results come from Google Maps and are not verified by GadiDost. Confirm that the workshop services your vehicle before travelling.'
    );
    assert.deepEqual(data.attribution, { provider: 'Google Maps', required: true });

    const [mechanic] = data.mechanics;
    assert.deepEqual(Object.keys(mechanic), MECHANIC_FIELDS);
    assert.deepEqual(mechanic, {
      placeId: 'one',
      name: 'Workshop one',
      address: 'one Highway Road, Nagpur, Maharashtra, India',
      latitude: mechanic.latitude,
      longitude: CENTER.longitude,
      distanceKm: 7,
      phone: '000 0000 0000',
      internationalPhone: '+91 00000 00000',
      phoneAvailable: true,
      rating: 4.3,
      reviewCount: 57,
      businessStatus: 'OPERATIONAL',
      openNow: true,
      openingHours: ['Monday: 9:00 AM – 8:00 PM'],
      googlePrimaryType: 'car_repair',
      specializationVerified: false,
      mapsUrl: 'https://maps.google.com/?cid=one',
      directionsUrl: 'https://www.google.com/maps/dir//one',
      thirdPartyAttributions: [{ provider: 'Example Listings', providerUri: 'https://example.com' }],
    });
  });

  test('specializationVerified is false for every result, whatever Google says about it', async () => {
    useGoogle([
      placeAt('a', 2, { primaryType: 'truck_repair_shop', displayName: { text: 'Certified Truck Specialists' } }),
      placeAt('b', 3, { specializationVerified: true }),
    ]);
    const res = await callController();
    assert.equal(res.body.data.mechanics.length, 2);
    for (const m of res.body.data.mechanics) assert.equal(m.specializationVerified, false);
  });

  test('a result without a phone number is still returned, with phoneAvailable false', async () => {
    useGoogle([placeAt('nophone', 4, { nationalPhoneNumber: undefined, internationalPhoneNumber: undefined })]);
    const res = await callController();
    const [mechanic] = res.body.data.mechanics;

    assert.equal(res.body.data.count, 1);
    assert.equal(mechanic.phone, null);
    assert.equal(mechanic.internationalPhone, null);
    assert.equal(mechanic.phoneAvailable, false);
  });

  test('phoneAvailable is true when either phone format is present, and blanks count as missing', () => {
    const only = (overrides) => mapPlaceToMechanic(placeAt('p', 1, overrides));

    const national = only({ internationalPhoneNumber: undefined });
    assert.equal(national.phoneAvailable, true);
    assert.equal(national.internationalPhone, null);

    assert.equal(national.phone, '000 0000 0000');

    // No national number: `phone` falls back to the international one.
    const international = only({ nationalPhoneNumber: undefined });
    assert.equal(international.phoneAvailable, true);
    assert.equal(international.phone, '+91 00000 00000');
    assert.equal(international.internationalPhone, '+91 00000 00000');

    // Both present: the national number wins for `phone`.
    const both = only({});
    assert.equal(both.phone, '000 0000 0000');
    assert.equal(both.internationalPhone, '+91 00000 00000');

    const blank = only({ nationalPhoneNumber: '  ', internationalPhoneNumber: '' });
    assert.equal(blank.phoneAvailable, false);
    assert.equal(blank.phone, null);
    assert.equal(blank.internationalPhone, null);
  });

  test('maps name, contact number, address, coordinates and Maps link straight from Google', async () => {
    const place = placeAt('details', 12, {
      displayName: { text: 'Shree Ganesh Truck Garage', languageCode: 'en' },
      formattedAddress: 'Plot 14, NH 44, Butibori, Nagpur, Maharashtra 441122, India',
      nationalPhoneNumber: '000 0000 0001',
      internationalPhoneNumber: '+91 00000 00001',
      googleMapsUri: 'https://maps.google.com/?cid=1234567890',
    });
    useGoogle([place]);
    const res = await callController();
    const [mechanic] = res.body.data.mechanics;

    assert.equal(mechanic.name, 'Shree Ganesh Truck Garage');
    assert.equal(mechanic.phone, '000 0000 0001');
    assert.equal(mechanic.internationalPhone, '+91 00000 00001');
    assert.equal(mechanic.phoneAvailable, true);
    assert.equal(mechanic.address, 'Plot 14, NH 44, Butibori, Nagpur, Maharashtra 441122, India');
    assert.equal(mechanic.latitude, place.location.latitude);
    assert.equal(mechanic.longitude, place.location.longitude);
    assert.equal(mechanic.mapsUrl, 'https://maps.google.com/?cid=1234567890');
  });

  test('a missing Maps link or address stays null — no link is built in its place', async () => {
    useGoogle([placeAt('nolink', 6, { googleMapsUri: undefined, googleMapsLinks: undefined, formattedAddress: undefined })]);
    const res = await callController();
    const [mechanic] = res.body.data.mechanics;

    assert.equal(res.body.data.count, 1, 'the mechanic must still be returned');
    assert.equal(mechanic.mapsUrl, null);
    assert.equal(mechanic.directionsUrl, null);
    assert.equal(mechanic.address, null);
    assert.equal(typeof mechanic.latitude, 'number');
    assert.equal(typeof mechanic.longitude, 'number');
  });

  test('mechanics without a phone are returned alongside those with one, in distance order', async () => {
    useGoogle([
      placeAt('with-phone', 20),
      placeAt('no-phone-near', 3, { nationalPhoneNumber: undefined, internationalPhoneNumber: undefined }),
      placeAt('intl-only', 9, { nationalPhoneNumber: undefined }),
    ]);
    const res = await callController();
    const { mechanics } = res.body.data;

    assert.deepEqual(mechanics.map((m) => m.placeId), ['no-phone-near', 'intl-only', 'with-phone']);
    assert.deepEqual(mechanics.map((m) => m.phoneAvailable), [false, true, true]);
    assert.deepEqual(mechanics.map((m) => m.phone), [null, '+91 00000 00000', '000 0000 0000']);
  });

  test('missing rating and opening hours come back as null, never as invented values', async () => {
    useGoogle([placeAt('bare', 4, {
      rating: undefined, userRatingCount: undefined, currentOpeningHours: undefined, regularOpeningHours: undefined,
    })]);
    const res = await callController();
    const [mechanic] = res.body.data.mechanics;

    assert.equal(mechanic.rating, null);
    assert.equal(mechanic.reviewCount, null);
    assert.equal(mechanic.openNow, null);
    assert.equal(mechanic.openingHours, null);
    assert.deepEqual(Object.keys(mechanic), MECHANIC_FIELDS, 'every field must still be present');
  });

  test('a place with only the bare minimum maps to nulls and empty lists', () => {
    const mechanic = mapPlaceToMechanic({
      id: 'min', displayName: { text: 'Minimal Garage' }, location: { latitude: 21.2, longitude: 79.1 },
    });
    assert.deepEqual(mechanic, {
      placeId: 'min',
      name: 'Minimal Garage',
      address: null,
      latitude: 21.2,
      longitude: 79.1,
      phone: null,
      internationalPhone: null,
      phoneAvailable: false,
      rating: null,
      reviewCount: null,
      businessStatus: null,
      openNow: null,
      openingHours: null,
      googlePrimaryType: null,
      specializationVerified: false,
      mapsUrl: null,
      directionsUrl: null,
      thirdPartyAttributions: [],
    });
  });

  test('falls back to the regular opening hours when current hours are absent', () => {
    const mechanic = mapPlaceToMechanic(placeAt('p', 1, {
      currentOpeningHours: undefined,
      regularOpeningHours: { openNow: false, weekdayDescriptions: ['Sunday: Closed'] },
    }));
    assert.equal(mechanic.openNow, false);
    assert.deepEqual(mechanic.openingHours, ['Sunday: Closed']);
  });

  test('skips places that cannot be shown (no id, no name or no usable coordinates)', async () => {
    useGoogle([
      placeAt('ok', 3),
      placeAt('', 4),
      placeAt('noname', 5, { displayName: undefined }),
      placeAt('noloc', 6, { location: undefined }),
      placeAt('badloc', 7, { location: { latitude: 'north', longitude: null } }),
      null,
      'not-an-object',
    ]);
    const res = await callController();
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body.data.mechanics.map((m) => m.placeId), ['ok']);
  });

  test('tolerates unexpected shapes without throwing', () => {
    assert.equal(mapPlaceToMechanic(undefined), null);
    assert.equal(mapPlaceToMechanic({}), null);
    assert.deepEqual(selectNearbyMechanics(undefined, { ...CENTER, radiusKm: 50 }), []);
    assert.deepEqual(selectNearbyMechanics({ places: [] }, { ...CENTER, radiusKm: 50 }), []);

    const odd = mapPlaceToMechanic(placeAt('odd', 1, {
      rating: '4.5', userRatingCount: 'many', currentOpeningHours: 'always', regularOpeningHours: null,
      attributions: 'none', googleMapsLinks: null, businessStatus: 42,
    }));
    assert.equal(odd.rating, null);
    assert.equal(odd.reviewCount, null);
    assert.equal(odd.openNow, null);
    assert.equal(odd.openingHours, null);
    assert.equal(odd.directionsUrl, null);
    assert.equal(odd.businessStatus, null);
    assert.deepEqual(odd.thirdPartyAttributions, []);
  });
});

describe('empty results', () => {
  test('no places from Google is a successful empty search', async () => {
    for (const places of [[], undefined]) {
      useGoogle(places);
      const res = await callController();
      assert.equal(res.statusCode, 200);
      assert.equal(res.body.success, true);
      assert.equal(res.body.message, 'No mechanics found within 50 km');
      assert.equal(res.body.data.count, 0);
      assert.deepEqual(res.body.data.mechanics, []);
      assert.equal(res.body.data.disclaimer, MECHANIC_DISCLAIMER);
    }
  });

  test('places that are all outside the radius also give an empty search', async () => {
    useGoogle([placeAt('far1', 80), placeAt('far2', 95)]);
    const res = await callController({ radius_km: 25 });
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.message, 'No mechanics found within 25 km');
    assert.deepEqual(res.body.data.mechanics, []);
  });
});

describe('fake provider end to end', () => {
  test('PLACES_PROVIDER=fake serves sample data through the same filtering', async () => {
    process.env.PLACES_PROVIDER = 'fake';

    const wide = await callController();
    assert.equal(wide.statusCode, 200);
    assert.deepEqual(wide.body.data.mechanics.map((m) => m.placeId), [
      'fake-place-1', 'fake-place-2', 'fake-place-3', 'fake-place-4',
    ]);

    const narrow = await callController({ radius_km: 10 });
    assert.deepEqual(narrow.body.data.mechanics.map((m) => m.placeId), ['fake-place-1', 'fake-place-2']);

    const max = await callController({ radius_km: 100 });
    assert.ok(max.body.data.mechanics.every((m) => m.distanceKm <= 100));
    assert.ok(!max.body.data.mechanics.some((m) => m.placeId === 'fake-place-6'));
  });
});
