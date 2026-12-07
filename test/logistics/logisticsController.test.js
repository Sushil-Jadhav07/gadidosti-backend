const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const {
  listNearbyLogistics, mapPlaceToBusiness, selectLogisticsBusinesses, UNAVAILABLE_MESSAGE,
} = require('../../src/controllers/logistics.controller');
const { buildBoundingRectangle, TEXT_SEARCH_URL } = require('../../src/providers/places/GooglePlacesProvider');
const { LOGISTICS_DISCLAIMER, LOGISTICS_PLACE_FIELDS } = require('../../src/constants/logisticsCategories');
const { haversineKm } = require('../../src/utils/geo');
const logger = require('../../src/utils/logger');

const ENV_KEYS = ['PLACES_PROVIDER', 'GOOGLE_PLACES_API_KEY'];
const API_KEY = 'test-places-key-do-not-leak';
const CENTER = { latitude: 21.1458, longitude: 79.0882 };
const KM_PER_DEGREE = 111.195; // matches haversineKm's earth radius
const BROKER_QUERY = 'goods transport brokers';
const COMPANY_QUERY = 'logistics companies';

const BUSINESS_FIELDS = [
  'placeId', 'name', 'category', 'matchedCategories', 'categoryVerified', 'phone', 'phoneAvailable', 'internationalPhone',
  'address', 'latitude', 'longitude', 'mapsUrl', 'websiteUrl', 'rating', 'reviewCount', 'businessStatus',
  'openNow', 'openingHours', 'googlePrimaryType', 'distanceKm', 'thirdPartyAttributions',
];

let savedEnv;
let savedFetch;
let savedLoggers;
let fetchCalls;
let logLines;

beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  ENV_KEYS.forEach((k) => delete process.env[k]);
  savedFetch = global.fetch;
  fetchCalls = [];
  global.fetch = async () => { throw new Error('network access is not allowed in tests'); };

  // Capture everything the feature logs, so tests can prove what is and isn't written.
  logLines = [];
  savedLoggers = { info: logger.info, warn: logger.warn, error: logger.error };
  for (const level of Object.keys(savedLoggers)) {
    logger[level] = (...args) => { logLines.push(args.map(String).join(' ')); return logger; };
  }
});

afterEach(() => {
  ENV_KEYS.forEach((k) => {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  });
  global.fetch = savedFetch;
  Object.assign(logger, savedLoggers);
});

// A raw place in Google's shape, `km` from the centre at `bearing` degrees (0 = north).
const placeAt = (id, km, overrides = {}, bearing = 0) => {
  const rad = (bearing * Math.PI) / 180;
  return {
    id,
    displayName: { text: `Transport ${id}`, languageCode: 'en' },
    formattedAddress: `${id} Transport Nagar, Nagpur, Maharashtra, India`,
    location: {
      latitude: CENTER.latitude + (km / KM_PER_DEGREE) * Math.cos(rad),
      longitude: CENTER.longitude + (km / (KM_PER_DEGREE * Math.cos((CENTER.latitude * Math.PI) / 180))) * Math.sin(rad),
    },
    businessStatus: 'OPERATIONAL',
    primaryType: 'corporate_office',
    types: ['corporate_office', 'point_of_interest'],
    googleMapsUri: `https://maps.google.com/?cid=${id}`,
    websiteUri: `https://${id}.example.com/`,
    nationalPhoneNumber: '000 0000 0000',
    internationalPhoneNumber: '+91 00000 00000',
    rating: 4.2,
    userRatingCount: 120,
    currentOpeningHours: { openNow: true, weekdayDescriptions: ['Monday: 10:00 AM – 7:00 PM'] },
    regularOpeningHours: { openNow: true, weekdayDescriptions: ['Monday: 10:00 AM – 7:00 PM'] },
    ...overrides,
  };
};

// Stubs Google: `respond(textQuery)` returns the places for that query (or a status object).
const useGoogle = (respond) => {
  process.env.PLACES_PROVIDER = 'google';
  process.env.GOOGLE_PLACES_API_KEY = API_KEY;
  global.fetch = async (url, options) => {
    const body = JSON.parse(options.body);
    fetchCalls.push({ url, options, body });
    const answer = respond(body.textQuery, body);
    if (answer && !Array.isArray(answer) && answer.status) {
      return {
        ok: false,
        status: answer.status,
        json: async () => answer.body,
        text: async () => JSON.stringify(answer.body),
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => (answer === undefined ? {} : { places: answer }),
      text: async () => '',
    };
  };
};

// Answers by category whatever the mode ("goods transport brokers in Nagpur" still matches).
const byCategory = (brokers, companies) => (textQuery) => (textQuery.startsWith(BROKER_QUERY) ? brokers : companies);

const callController = async (query) => {
  const req = { query: {}, user: { id: 'driver-1', role: 'driver' } };
  Object.entries(query).forEach(([k, v]) => { req.query[k] = String(v); });
  const res = {
    statusCode: null,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
  let nextError;
  await listNearbyLogistics(req, res, (err) => { nextError = err; });
  assert.equal(nextError, undefined, `controller passed an error to next(): ${nextError?.stack}`);
  return res;
};

const queriesSent = () => fetchCalls.map((c) => c.body.textQuery).sort();

describe('provider availability', () => {
  test('503 in the standard envelope when place search is disabled (the default)', async () => {
    for (const query of [{ city: 'Nagpur' }, CENTER]) {
      const res = await callController(query);
      assert.equal(res.statusCode, 503);
      assert.deepEqual(res.body, { success: false, message: UNAVAILABLE_MESSAGE });
    }
  });

  test('503 for an unknown provider and for "disabled"', async () => {
    for (const value of ['disabled', 'mapbox', '']) {
      process.env.PLACES_PROVIDER = value;
      const res = await callController({ city: 'Nagpur' });
      assert.equal(res.statusCode, 503, `PLACES_PROVIDER=${JSON.stringify(value)}`);
    }
  });

  test('503 when PLACES_PROVIDER=google has no key, without calling Google', async () => {
    process.env.PLACES_PROVIDER = 'google';
    let called = false;
    global.fetch = async () => { called = true; throw new Error('must not be called'); };
    const res = await callController({ city: 'Nagpur' });
    assert.equal(res.statusCode, 503);
    assert.deepEqual(res.body, { success: false, message: UNAVAILABLE_MESSAGE });
    assert.equal(called, false);
  });
});

describe('Google request (mocked key)', () => {
  test('uses the Text Search (New) endpoint, the shared key and the logistics field mask', async () => {
    useGoogle(() => []);
    await callController({ city: 'Nagpur', category: 'logistics_company' });

    assert.equal(fetchCalls.length, 1);
    const { url, options, body } = fetchCalls[0];
    assert.equal(url, 'https://places.googleapis.com/v1/places:searchText');
    assert.equal(url, TEXT_SEARCH_URL);
    assert.equal(options.method, 'POST');
    assert.equal(options.headers['Content-Type'], 'application/json');
    assert.equal(options.headers['X-Goog-Api-Key'], API_KEY);
    assert.equal(options.headers['X-Goog-FieldMask'], LOGISTICS_PLACE_FIELDS.map((f) => `places.${f}`).join(','));
    assert.ok(options.headers['X-Goog-FieldMask'].includes('places.websiteUri'));
    assert.ok(!options.headers['X-Goog-FieldMask'].includes('*'));
    assert.equal(body.pageSize, 20);
    assert.equal(body.regionCode, 'IN');
    assert.equal(body.languageCode, 'en');
    assert.equal(body.pageToken, undefined);
  });
});

describe('city search', () => {
  test('searches both categories with the city in the query when category is omitted', async () => {
    useGoogle(() => []);
    const res = await callController({ city: 'Nagpur' });

    assert.equal(res.statusCode, 200);
    assert.deepEqual(queriesSent(), ['goods transport brokers in Nagpur', 'logistics companies in Nagpur']);
    assert.deepEqual(res.body.data.categories, ['goods_transport_broker', 'logistics_company']);
    assert.equal(res.body.data.searchMode, 'city');
    assert.equal(res.body.data.city, 'Nagpur');
    assert.equal(res.body.data.center, null);
    assert.equal(res.body.data.radiusKm, null);
  });

  test('searches only the selected category — one request', async () => {
    useGoogle(() => []);
    const brokers = await callController({ city: 'Pune', category: 'goods_transport_broker' });
    assert.deepEqual(queriesSent(), ['goods transport brokers in Pune']);
    assert.deepEqual(brokers.body.data.categories, ['goods_transport_broker']);

    fetchCalls = [];
    const companies = await callController({ city: 'Pune', category: 'logistics_company' });
    assert.deepEqual(queriesSent(), ['logistics companies in Pune']);
    assert.deepEqual(companies.body.data.categories, ['logistics_company']);
  });

  test('uses the normalised city the driver supplied', async () => {
    useGoogle(() => []);
    const res = await callController({ city: '   Navi    Mumbai  ', category: 'logistics_company' });
    assert.deepEqual(queriesSent(), ['logistics companies in Navi Mumbai']);
    assert.equal(res.body.data.city, 'Navi Mumbai');
  });

  test('needs no coordinates and imposes no radius or area restriction', async () => {
    useGoogle(() => []);
    await callController({ city: 'Indore' });
    for (const { body } of fetchCalls) {
      assert.equal(body.locationRestriction, undefined);
      assert.equal(body.locationBias, undefined);
      assert.equal(body.rankPreference, 'RELEVANCE');
    }
  });

  test('keeps businesses however far apart they are, with distanceKm null', async () => {
    // 5 km and 900 km from the reference point: a city search must not filter by distance.
    useGoogle(byCategory([placeAt('near', 5), placeAt('far', 900)], []));
    const res = await callController({ city: 'Nagpur' });
    assert.deepEqual(res.body.data.results.map((r) => r.placeId), ['near', 'far']);
    for (const r of res.body.data.results) assert.equal(r.distanceKm, null);
  });

  test('preserves Google relevance order within each category, brokers first', async () => {
    useGoogle(byCategory(
      [placeAt('b3', 30), placeAt('b1', 1), placeAt('b2', 12)],
      [placeAt('c2', 50), placeAt('c1', 2)]
    ));
    const res = await callController({ city: 'Nagpur' });
    assert.deepEqual(res.body.data.results.map((r) => r.placeId), ['b3', 'b1', 'b2', 'c2', 'c1']);
    assert.deepEqual(res.body.data.results.map((r) => r.category), [
      'goods_transport_broker', 'goods_transport_broker', 'goods_transport_broker', 'logistics_company', 'logistics_company',
    ]);
  });

  test('removes duplicate place ids across and within categories', async () => {
    useGoogle(byCategory(
      [placeAt('shared', 3), placeAt('b1', 4), placeAt('b1', 4)],
      [placeAt('c1', 5), placeAt('shared', 3)]
    ));
    const res = await callController({ city: 'Nagpur' });
    const ids = res.body.data.results.map((r) => r.placeId);

    assert.deepEqual(ids, ['shared', 'b1', 'c1']);
    assert.equal(new Set(ids).size, ids.length);
    assert.equal(res.body.data.total, 3);
    assert.equal(res.body.data.results[0].category, 'goods_transport_broker', 'listed under the first category it was found in');
  });

  test('a place without coordinates is still shown in a city search', async () => {
    useGoogle(byCategory([placeAt('noloc', 3, { location: undefined })], []));
    const res = await callController({ city: 'Nagpur' });
    const [business] = res.body.data.results;
    assert.equal(business.placeId, 'noloc');
    assert.equal(business.latitude, null);
    assert.equal(business.longitude, null);
  });
});

describe('GPS search', () => {
  test('defaults to 50 km and both categories, with a rectangle restriction', async () => {
    useGoogle(() => []);
    const res = await callController(CENTER);

    assert.equal(res.statusCode, 200);
    assert.equal(res.body.data.searchMode, 'location');
    assert.equal(res.body.data.radiusKm, 50);
    assert.equal(res.body.data.city, null);
    assert.deepEqual(res.body.data.center, CENTER);
    assert.deepEqual(queriesSent(), [BROKER_QUERY, COMPANY_QUERY]);
    for (const { body } of fetchCalls) {
      assert.deepEqual(body.locationRestriction, { rectangle: buildBoundingRectangle({ ...CENTER, radiusKm: 50 }) });
      assert.equal(body.locationRestriction.circle, undefined);
      assert.equal(body.locationBias, undefined);
      assert.equal(body.rankPreference, 'DISTANCE');
    }
  });

  test('passes 1, 75 and 100 km through unchanged', async () => {
    for (const radius of [1, 75, 100]) {
      fetchCalls = [];
      useGoogle(() => []);
      const res = await callController({ ...CENTER, radius_km: radius, category: 'logistics_company' });
      assert.equal(res.body.data.radiusKm, radius);
      assert.equal(fetchCalls.length, 1);
      assert.deepEqual(
        fetchCalls[0].body.locationRestriction.rectangle,
        buildBoundingRectangle({ ...CENTER, radiusKm: radius })
      );
    }
  });

  test('one request for one category, two for both — never more', async () => {
    useGoogle(() => Array.from({ length: 20 }, (_, i) => placeAt(`p${i}`, 1 + i)));
    await callController({ ...CENTER, category: 'goods_transport_broker' });
    assert.deepEqual(queriesSent(), [BROKER_QUERY]);

    fetchCalls = [];
    await callController(CENTER);
    assert.equal(fetchCalls.length, 2);
  });

  test('drops places inside the rectangle but outside the circle', async () => {
    // In the corner of the 50 km rectangle (48 km north and 48 km east) — about 68 km away.
    const corner = placeAt('corner', 48);
    corner.location.longitude = placeAt('east', 48, {}, 90).location.longitude;
    const rect = buildBoundingRectangle({ ...CENTER, radiusKm: 50 });
    assert.ok(corner.location.latitude <= rect.high.latitude && corner.location.longitude <= rect.high.longitude);
    assert.ok(haversineKm(CENTER.latitude, CENTER.longitude, corner.location.latitude, corner.location.longitude) > 50);

    useGoogle(byCategory(
      [placeAt('near', 10), corner, placeAt('edge-out', 50.5)],
      [placeAt('edge-in', 49.5), placeAt('far', 90)]
    ));
    const res = await callController(CENTER);

    assert.deepEqual(res.body.data.results.map((r) => r.placeId), ['near', 'edge-in']);
    assert.equal(res.body.data.total, 2);
  });

  test('a 100 km search keeps places up to 100 km and nothing beyond', async () => {
    useGoogle(byCategory([placeAt('a', 99), placeAt('b', 101)], [placeAt('c', 60, {}, 135), placeAt('d', 140)]));
    const res = await callController({ ...CENTER, radius_km: 100 });
    assert.deepEqual(res.body.data.results.map((r) => r.placeId), ['c', 'a']);
  });

  test('sorts nearest first across both categories', async () => {
    useGoogle(byCategory(
      [placeAt('b30', 30, {}, 90), placeAt('b5', 5, {}, 180), placeAt('b45', 45, {}, 270)],
      [placeAt('c1', 1, {}, 45), placeAt('c12', 12)]
    ));
    const res = await callController(CENTER);
    const { results } = res.body.data;

    assert.deepEqual(results.map((r) => r.placeId), ['c1', 'b5', 'c12', 'b30', 'b45']);
    assert.deepEqual(results.map((r) => r.distanceKm), [1, 5, 12, 30, 45]);
  });

  test('distanceKm is the haversine distance to 1 decimal', () => {
    const place = placeAt('x', 23.456, {}, 60);
    const [business] = selectLogisticsBusinesses(
      [{ category: 'logistics_company', places: [place] }],
      { center: CENTER, radiusKm: 50 }
    );
    const exact = haversineKm(CENTER.latitude, CENTER.longitude, place.location.latitude, place.location.longitude);
    assert.equal(business.distanceKm, Math.round(exact * 10) / 10);
  });

  test('removes duplicates and skips places whose distance cannot be measured', async () => {
    useGoogle(byCategory(
      [placeAt('shared', 8), placeAt('noloc', 2, { location: undefined }), placeAt('badloc', 3, { location: { latitude: 'x' } })],
      [placeAt('shared', 8), placeAt('c1', 4)]
    ));
    const res = await callController(CENTER);
    assert.deepEqual(res.body.data.results.map((r) => r.placeId), ['c1', 'shared']);
  });
});

describe('business status', () => {
  test('drops permanently closed businesses and keeps temporarily closed ones, in both modes', async () => {
    const places = [
      placeAt('open', 3),
      placeAt('gone', 4, { businessStatus: 'CLOSED_PERMANENTLY' }),
      placeAt('paused', 6, { businessStatus: 'CLOSED_TEMPORARILY' }),
    ];
    for (const query of [{ city: 'Nagpur' }, CENTER]) {
      useGoogle(byCategory(places, []));
      const res = await callController(query);
      assert.deepEqual(res.body.data.results.map((r) => r.placeId), ['open', 'paused']);
      assert.equal(res.body.data.results[1].businessStatus, 'CLOSED_TEMPORARILY');
    }
  });
});

describe('response contract and detail mapping', () => {
  test('returns the envelope and every business field, mapped straight from Google', async () => {
    const place = placeAt('one', 7, {
      displayName: { text: 'Shree Balaji Goods Transport', languageCode: 'en' },
      formattedAddress: 'Shop 4, Transport Nagar, Wardhaman Nagar, Nagpur, Maharashtra 440008, India',
      nationalPhoneNumber: '000 0000 0001',
      internationalPhoneNumber: '+91 00000 00001',
      googleMapsUri: 'https://maps.google.com/?cid=1234567890',
      websiteUri: 'https://balaji-transport.example.com/',
      rating: 4.6,
      userRatingCount: 318,
      attributions: [{ provider: 'Example Listings', providerUri: 'https://example.com' }],
      reviews: [{ text: 'should never be passed through' }],
      photos: [{ name: 'places/one/photos/abc' }],
    });
    useGoogle(byCategory([place], []));
    const res = await callController({ ...CENTER, category: 'goods_transport_broker' });

    assert.equal(res.statusCode, 200);
    assert.deepEqual(Object.keys(res.body), ['success', 'message', 'data']);
    assert.equal(res.body.success, true);
    assert.equal(res.body.message, 'Logistics businesses retrieved successfully');

    const { data } = res.body;
    assert.deepEqual(Object.keys(data), [
      'searchMode', 'city', 'center', 'radiusKm', 'categories', 'total', 'categoryVerified', 'disclaimer',
      'attribution', 'results',
    ]);
    assert.equal(data.total, 1);
    assert.equal(data.categoryVerified, false);
    assert.equal(data.disclaimer, LOGISTICS_DISCLAIMER);
    assert.equal(
      data.disclaimer,
      'Business categories and information are sourced from Google Places and have not been independently verified by GadiDost. Contact the business to confirm its transport services and availability.'
    );
    assert.deepEqual(data.attribution, { provider: 'Google Maps', required: true });

    const [business] = data.results;
    assert.deepEqual(Object.keys(business), BUSINESS_FIELDS);
    assert.deepEqual(business, {
      placeId: 'one',
      name: 'Shree Balaji Goods Transport',
      category: 'goods_transport_broker',
      matchedCategories: ['goods_transport_broker'],
      categoryVerified: false,
      phone: '000 0000 0001',
      phoneAvailable: true,
      internationalPhone: '+91 00000 00001',
      address: 'Shop 4, Transport Nagar, Wardhaman Nagar, Nagpur, Maharashtra 440008, India',
      latitude: place.location.latitude,
      longitude: place.location.longitude,
      mapsUrl: 'https://maps.google.com/?cid=1234567890',
      websiteUrl: 'https://balaji-transport.example.com/',
      rating: 4.6,
      reviewCount: 318,
      businessStatus: 'OPERATIONAL',
      openNow: true,
      openingHours: ['Monday: 10:00 AM – 7:00 PM'],
      googlePrimaryType: 'corporate_office',
      distanceKm: 7,
      thirdPartyAttributions: [{ provider: 'Example Listings', providerUri: 'https://example.com' }],
    });
  });

  test('category is the search the place was found by', async () => {
    useGoogle(byCategory([placeAt('b', 2)], [placeAt('c', 3)]));
    const res = await callController({ city: 'Nagpur' });
    assert.deepEqual(
      res.body.data.results.map((r) => [r.placeId, r.category]),
      [['b', 'goods_transport_broker'], ['c', 'logistics_company']]
    );
  });

  test('phone: national first, international as fallback, null when neither exists', () => {
    const map = (overrides) => mapPlaceToBusiness(placeAt('p', 1, overrides), 'logistics_company');

    const both = map({});
    assert.equal(both.phone, '000 0000 0000');
    assert.equal(both.internationalPhone, '+91 00000 00000');
    assert.equal(both.phoneAvailable, true);

    const internationalOnly = map({ nationalPhoneNumber: undefined });
    assert.equal(internationalOnly.phone, '+91 00000 00000');
    assert.equal(internationalOnly.phoneAvailable, true);

    const nationalOnly = map({ internationalPhoneNumber: undefined });
    assert.equal(nationalOnly.phone, '000 0000 0000');
    assert.equal(nationalOnly.internationalPhone, null);

    for (const none of [map({ nationalPhoneNumber: undefined, internationalPhoneNumber: undefined }),
      map({ nationalPhoneNumber: '  ', internationalPhoneNumber: '' })]) {
      assert.equal(none.phone, null);
      assert.equal(none.internationalPhone, null);
      assert.equal(none.phoneAvailable, false);
    }
  });

  test('a business without a phone number is still returned', async () => {
    useGoogle(byCategory([
      placeAt('with-phone', 20),
      placeAt('no-phone', 3, { nationalPhoneNumber: undefined, internationalPhoneNumber: undefined }),
    ], []));
    for (const query of [{ city: 'Nagpur' }, CENTER]) {
      const res = await callController(query);
      const noPhone = res.body.data.results.find((r) => r.placeId === 'no-phone');
      assert.equal(res.body.data.total, 2);
      assert.equal(noPhone.phone, null);
      assert.equal(noPhone.phoneAvailable, false);
    }
  });

  test('missing Maps link, website, address, rating and hours stay null — nothing is built', async () => {
    useGoogle(byCategory([placeAt('bare', 4, {
      googleMapsUri: undefined, websiteUri: undefined, formattedAddress: undefined, rating: undefined,
      userRatingCount: undefined, currentOpeningHours: undefined, regularOpeningHours: undefined,
      businessStatus: undefined, primaryType: undefined,
    })], []));
    const res = await callController(CENTER);
    const [business] = res.body.data.results;

    assert.equal(res.body.data.total, 1, 'the business must still be returned');
    assert.equal(business.mapsUrl, null);
    assert.equal(business.websiteUrl, null);
    assert.equal(business.address, null);
    assert.equal(business.rating, null);
    assert.equal(business.reviewCount, null);
    assert.equal(business.openNow, null);
    assert.equal(business.openingHours, null);
    assert.equal(business.businessStatus, null);
    assert.equal(business.googlePrimaryType, null);
    assert.deepEqual(Object.keys(business), BUSINESS_FIELDS, 'every field must still be present');
  });

  test('a place with only an id and a name maps to nulls and empty lists', () => {
    assert.deepEqual(mapPlaceToBusiness({ id: 'min', displayName: { text: 'Minimal Transport' } }, 'logistics_company'), {
      placeId: 'min',
      name: 'Minimal Transport',
      category: 'logistics_company',
      matchedCategories: ['logistics_company'],
      categoryVerified: false,
      phone: null,
      phoneAvailable: false,
      internationalPhone: null,
      address: null,
      latitude: null,
      longitude: null,
      mapsUrl: null,
      websiteUrl: null,
      rating: null,
      reviewCount: null,
      businessStatus: null,
      openNow: null,
      openingHours: null,
      googlePrimaryType: null,
      distanceKm: null,
      thirdPartyAttributions: [],
    });
  });

  test('half a coordinate pair is treated as no coordinates', () => {
    const business = mapPlaceToBusiness(placeAt('p', 1, { location: { latitude: 21.2 } }), 'logistics_company');
    assert.equal(business.latitude, null);
    assert.equal(business.longitude, null);
  });

  test('falls back to regular opening hours when current hours are absent', () => {
    const business = mapPlaceToBusiness(placeAt('p', 1, {
      currentOpeningHours: undefined,
      regularOpeningHours: { openNow: false, weekdayDescriptions: ['Sunday: Closed'] },
    }), 'logistics_company');
    assert.equal(business.openNow, false);
    assert.deepEqual(business.openingHours, ['Sunday: Closed']);
  });

  test('never marks a listing as verified, whatever Google sends', async () => {
    useGoogle(byCategory([placeAt('a', 2, { categoryVerified: true, verified: true })], []));
    const res = await callController({ city: 'Nagpur' });
    assert.equal(res.body.data.categoryVerified, false);
    assert.equal(res.body.data.results[0].categoryVerified, false);
    assert.equal(res.body.data.results[0].verified, undefined);
    assert.ok(!JSON.stringify(res.body).toLowerCase().includes('available load'));
  });

  test('skips entries that cannot be shown and tolerates malformed responses', async () => {
    useGoogle(byCategory(
      [placeAt('ok', 3), placeAt('', 4), placeAt('noname', 5, { displayName: undefined }), null, 'text', 42],
      [placeAt('odd', 6, {
        rating: '4.5', userRatingCount: 'many', currentOpeningHours: 'always', regularOpeningHours: null,
        attributions: 'none', websiteUri: 123, googleMapsUri: {}, businessStatus: 42,
      })]
    ));
    const res = await callController({ city: 'Nagpur' });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body.data.results.map((r) => r.placeId), ['ok', 'odd']);

    const odd = res.body.data.results[1];
    assert.equal(odd.rating, null);
    assert.equal(odd.reviewCount, null);
    assert.equal(odd.openingHours, null);
    assert.equal(odd.websiteUrl, null);
    assert.equal(odd.mapsUrl, null);
    assert.equal(odd.businessStatus, null);
    assert.deepEqual(odd.thirdPartyAttributions, []);

    assert.equal(mapPlaceToBusiness(undefined, 'logistics_company'), null);
    assert.deepEqual(selectLogisticsBusinesses(undefined), []);
    assert.deepEqual(selectLogisticsBusinesses([{ category: 'logistics_company', places: { not: 'an array' } }]), []);
  });
});

describe('empty results', () => {
  test('no places from Google is a successful empty search in both modes', async () => {
    for (const places of [[], undefined]) {
      for (const query of [{ city: 'Nashik' }, CENTER]) {
        useGoogle(() => places);
        const res = await callController(query);
        assert.equal(res.statusCode, 200);
        assert.equal(res.body.success, true);
        assert.equal(res.body.message, 'No logistics businesses found');
        assert.equal(res.body.data.total, 0);
        assert.deepEqual(res.body.data.results, []);
        assert.equal(res.body.data.disclaimer, LOGISTICS_DISCLAIMER);
      }
    }
  });
});

describe('Google failures are sanitised', () => {
  const GOOGLE_ERROR = {
    error: {
      code: 403,
      message: `API key not valid. Request had key=${API_KEY} for textQuery "goods transport brokers in Nagpur"`,
      status: 'PERMISSION_DENIED',
      details: [{ reason: 'API_KEY_INVALID', metadata: { internal: 'project-1234567890' } }],
    },
  };

  test('every Google error status becomes the same generic 503', async () => {
    for (const status of [400, 401, 403, 404, 429, 500, 503]) {
      useGoogle(() => ({ status, body: GOOGLE_ERROR }));
      const res = await callController({ city: 'Nagpur' });
      assert.equal(res.statusCode, 503, `Google HTTP ${status}`);
      assert.deepEqual(res.body, { success: false, message: UNAVAILABLE_MESSAGE });
    }
  });

  test('the response never contains the API key or Google error details', async () => {
    useGoogle(() => ({ status: 403, body: GOOGLE_ERROR }));
    const res = await callController(CENTER);
    const text = JSON.stringify(res.body);
    assert.ok(!text.includes(API_KEY));
    assert.ok(!text.includes('API key'));
    assert.ok(!text.includes('PERMISSION_DENIED'));
    assert.ok(!text.includes('project-1234567890'));
  });

  test('the raw Google error body and the API key are never logged', async () => {
    useGoogle(() => ({ status: 403, body: GOOGLE_ERROR }));
    await callController({ city: 'Nagpur' });

    const logged = logLines.join('\n');
    assert.ok(logLines.length > 0, 'the failure must still be logged');
    assert.ok(logged.includes('HTTP 403'), 'the status must be logged');
    assert.ok(!logged.includes(API_KEY), 'the API key must not be logged');
    assert.ok(!logged.includes('API key not valid'), 'the error message must not be logged');
    assert.ok(!logged.includes('API_KEY_INVALID'));
    assert.ok(!logged.includes('project-1234567890'));
    assert.ok(!logged.includes('"error"'));
  });

  test('the API key is not logged on a successful search either', async () => {
    useGoogle(byCategory([placeAt('a', 2)], []));
    const res = await callController({ city: 'Nagpur' });
    assert.ok(!logLines.join('\n').includes(API_KEY));
    assert.ok(!JSON.stringify(res.body).includes(API_KEY));
  });

  test('one failing category fails the whole search rather than returning half an answer', async () => {
    useGoogle((textQuery) => (textQuery.startsWith(BROKER_QUERY) ? [placeAt('a', 2)] : { status: 500, body: GOOGLE_ERROR }));
    const res = await callController({ city: 'Nagpur' });
    assert.equal(res.statusCode, 503);
    assert.deepEqual(res.body, { success: false, message: UNAVAILABLE_MESSAGE });
  });

  test('a network failure becomes a 503', async () => {
    process.env.PLACES_PROVIDER = 'google';
    process.env.GOOGLE_PLACES_API_KEY = API_KEY;
    global.fetch = async () => { throw new Error('socket hang up'); };
    const res = await callController(CENTER);
    assert.equal(res.statusCode, 503);
    assert.deepEqual(res.body, { success: false, message: UNAVAILABLE_MESSAGE });
    assert.ok(!logLines.join('\n').includes(API_KEY));
  });

  test('a 2xx body that is not JSON becomes a 503', async () => {
    process.env.PLACES_PROVIDER = 'google';
    process.env.GOOGLE_PLACES_API_KEY = API_KEY;
    global.fetch = async () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError('Unexpected token <'); } });
    const res = await callController({ city: 'Nagpur' });
    assert.equal(res.statusCode, 503);
    assert.deepEqual(res.body, { success: false, message: UNAVAILABLE_MESSAGE });
  });
});

describe('query text is server-controlled', () => {
  test('only the fixed category text and the city ever reach Google', async () => {
    useGoogle(() => []);
    // Unknown parameters a client might try to smuggle a query through are simply not read.
    await callController({ city: 'Nagpur', query: 'pizza', textQuery: 'hotels', q: 'atm', keyword: 'bars' });
    assert.deepEqual(queriesSent(), ['goods transport brokers in Nagpur', 'logistics companies in Nagpur']);

    fetchCalls = [];
    await callController({ ...CENTER, query: 'pizza', textQuery: 'hotels' });
    assert.deepEqual(queriesSent(), [BROKER_QUERY, COMPANY_QUERY]);
    for (const { body } of fetchCalls) {
      assert.deepEqual(Object.keys(body).sort(), [
        'languageCode', 'locationRestriction', 'pageSize', 'rankPreference', 'regionCode', 'textQuery',
      ]);
    }
  });
});

describe('fake provider end to end', () => {
  test('PLACES_PROVIDER=fake serves clearly labelled test data, by city', async () => {
    process.env.PLACES_PROVIDER = 'fake';
    const res = await callController({ city: 'Nagpur' });

    assert.equal(res.statusCode, 200);
    const { results } = res.body.data;
    assert.ok(results.length > 0);
    for (const r of results) {
      assert.ok(r.name.startsWith('TEST DATA'), `"${r.name}" is not labelled as test data`);
      assert.ok(r.placeId.startsWith('fake-logistics-'));
      assert.equal(r.distanceKm, null);
    }
    const ids = results.map((r) => r.placeId);
    assert.equal(new Set(ids).size, ids.length, 'the shared sample must appear once');
    assert.equal(ids.filter((id) => id === 'fake-logistics-shared').length, 1);
    assert.ok(!ids.includes('fake-logistics-broker-3'), 'the permanently closed sample must be dropped');
    assert.ok(ids.includes('fake-logistics-broker-4'), 'a city search keeps the distant sample');
    assert.ok(results.some((r) => !r.phoneAvailable));
    assert.ok(results.some((r) => r.websiteUrl === null));
    assert.ok(results.some((r) => r.mapsUrl === null));
  });

  test('PLACES_PROVIDER=fake applies the radius and distance order by GPS', async () => {
    process.env.PLACES_PROVIDER = 'fake';

    const wide = await callController(CENTER);
    assert.deepEqual(wide.body.data.results.map((r) => r.placeId), [
      'fake-logistics-broker-1', 'fake-logistics-shared', 'fake-logistics-company-1',
      'fake-logistics-broker-2', 'fake-logistics-company-2',
    ]);

    const max = await callController({ ...CENTER, radius_km: 100 });
    assert.ok(max.body.data.results.some((r) => r.placeId === 'fake-logistics-company-3'));
    assert.ok(!max.body.data.results.some((r) => r.placeId === 'fake-logistics-broker-4'), '150 km is beyond any radius');

    const brokersOnly = await callController({ ...CENTER, radius_km: 10, category: 'goods_transport_broker' });
    assert.deepEqual(brokersOnly.body.data.results.map((r) => r.placeId), ['fake-logistics-broker-1', 'fake-logistics-shared']);
  });
});
