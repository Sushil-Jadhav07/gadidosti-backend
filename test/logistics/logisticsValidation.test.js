const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const { nearbyLogisticsValidation } = require('../../src/validations/logistics.validation');
const validate = require('../../src/middleware/validate.middleware');
const {
  LOGISTICS_CATEGORIES, LOGISTICS_CATEGORY_KEYS, LOGISTICS_RADIUS_KM, LOGISTICS_PLACE_FIELDS,
  normalizeCity, isValidCity,
} = require('../../src/constants/logisticsCategories');

const GPS = { latitude: '21.1458', longitude: '79.0882' };

// Runs the real validation chain followed by the app's own `validate` middleware, exactly as
// the route does, and reports what the client would get back.
const runValidation = async (query) => {
  const req = { query: { ...query }, body: {}, params: {}, headers: {}, cookies: {} };
  for (const chain of nearbyLogisticsValidation) await chain.run(req);

  const res = {
    statusCode: null,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
  let passed = false;
  validate(req, res, () => { passed = true; });
  return { passed, status: res.statusCode, body: res.body, fields: (res.body?.errors || []).map((e) => e.path) };
};

const assertRejected = async (query, field) => {
  const result = await runValidation(query);
  assert.equal(result.passed, false, `expected ${JSON.stringify(query)} to be rejected`);
  assert.equal(result.status, 422);
  assert.equal(result.body.success, false);
  assert.equal(result.body.message, 'Validation failed');
  assert.ok(result.fields.includes(field), `expected an error on "${field}", got [${result.fields}]`);
};

const assertAccepted = async (query) => {
  const result = await runValidation(query);
  assert.equal(result.passed, true, `expected ${JSON.stringify(query)} to be accepted: ${JSON.stringify(result.body)}`);
};

describe('logistics constants', () => {
  test('exactly the two approved categories and query texts', () => {
    assert.deepEqual(LOGISTICS_CATEGORIES, {
      goods_transport_broker: 'goods transport brokers',
      logistics_company: 'logistics companies',
    });
    assert.deepEqual(LOGISTICS_CATEGORY_KEYS, ['goods_transport_broker', 'logistics_company']);
  });

  test('radius limits are 1 / 50 / 100 km', () => {
    assert.deepEqual(LOGISTICS_RADIUS_KM, { min: 1, default: 50, max: 100 });
  });

  test('requests the approved place fields and nothing more', () => {
    assert.deepEqual(LOGISTICS_PLACE_FIELDS, [
      'id', 'displayName', 'formattedAddress', 'location', 'businessStatus', 'primaryType', 'types',
      'googleMapsUri', 'nationalPhoneNumber', 'internationalPhoneNumber', 'websiteUri', 'rating',
      'userRatingCount', 'currentOpeningHours', 'regularOpeningHours', 'attributions',
    ]);
  });
});

describe('search mode', () => {
  test('accepts a city search and a GPS search', async () => {
    await assertAccepted({ city: 'Nagpur' });
    await assertAccepted(GPS);
  });

  test('rejects a request with no search parameters', async () => {
    await assertRejected({}, 'city');
    await assertRejected({ category: 'logistics_company' }, 'city');
  });

  test('rejects latitude without longitude and longitude without latitude', async () => {
    await assertRejected({ latitude: GPS.latitude }, 'longitude');
    await assertRejected({ longitude: GPS.longitude }, 'latitude');
  });

  test('rejects city combined with GPS coordinates', async () => {
    await assertRejected({ city: 'Nagpur', ...GPS }, 'city');
    await assertRejected({ city: 'Nagpur', latitude: GPS.latitude }, 'city');
    await assertRejected({ city: 'Nagpur', longitude: GPS.longitude }, 'city');
  });

  test('rejects radius_km on a city search instead of ignoring it', async () => {
    await assertRejected({ city: 'Nagpur', radius_km: '50' }, 'radius_km');
  });
});

describe('city validation', () => {
  test('accepts ordinary Indian city names', async () => {
    const cities = [
      'Nagpur', 'Pune', 'Mumbai', 'Nashik', 'Indore', 'Hyderabad', 'Navi Mumbai', '  Nagpur  ',
      'Chhatrapati Sambhajinagar', 'Nagpur, Maharashtra', 'Port-Blair', "Cox's Town", 'नागपूर',
    ];
    for (const city of cities) await assertAccepted({ city });
  });

  test('rejects an empty or whitespace-only city', async () => {
    await assertRejected({ city: '' }, 'city');
    await assertRejected({ city: '    ' }, 'city');
  });

  test('rejects a city longer than 100 characters, accepts exactly 100', async () => {
    await assertAccepted({ city: 'a'.repeat(100) });
    await assertRejected({ city: 'a'.repeat(101) }, 'city');
    await assertRejected({ city: 'Nagpur '.repeat(400) }, 'city');
  });

  test('rejects a single character and repeated/array values', async () => {
    await assertRejected({ city: 'N' }, 'city');
    await assertRejected({ city: ['Nagpur', 'Pune'] }, 'city');
  });

  test('rejects text that could change the Google query', async () => {
    const attempts = [
      'Nagpur" OR "restaurants', 'Nagpur; DROP TABLE users', 'Nagpur\nrestaurants', 'Nagpur & hotels',
      'Nagpur (near me)', '<script>alert(1)</script>', 'Nagpur 440001', 'Nagpur + pizza', 'https://evil.example',
      'Nagpur | Pune', '*', '%00', 'Nagpur/Pune', '-Nagpur', '21.1458,79.0882',
    ];
    for (const city of attempts) await assertRejected({ city }, 'city');
  });

  test('normalizeCity trims and collapses whitespace; isValidCity agrees with the chain', () => {
    assert.equal(normalizeCity('  Navi    Mumbai '), 'Navi Mumbai');
    assert.equal(normalizeCity(undefined), '');
    assert.equal(normalizeCity(['a']), '');
    assert.equal(isValidCity('Nagpur'), true);
    assert.equal(isValidCity('Nagpur 2'), false);
    assert.equal(isValidCity(''), false);
  });
});

describe('coordinate validation', () => {
  test('accepts the full valid range', async () => {
    await assertAccepted({ latitude: '-90', longitude: '-180' });
    await assertAccepted({ latitude: '90', longitude: '180' });
  });

  test('rejects invalid latitude', async () => {
    for (const latitude of ['90.01', '-91', 'abc', '', '21.1,79.0']) {
      await assertRejected({ ...GPS, latitude }, 'latitude');
    }
  });

  test('rejects invalid longitude', async () => {
    for (const longitude of ['180.5', '-181', 'NaN', '']) {
      await assertRejected({ ...GPS, longitude }, 'longitude');
    }
  });

  test('rejects repeated coordinate parameters', async () => {
    await assertRejected({ latitude: ['21.1', '22.2'], longitude: GPS.longitude }, 'latitude');
    await assertRejected({ latitude: GPS.latitude, longitude: ['79.1', '80.2'] }, 'longitude');
  });
});

describe('radius_km validation (GPS mode)', () => {
  test('is optional; accepts 1, 50, 75 and 100', async () => {
    await assertAccepted(GPS);
    for (const radius_km of ['1', '1.5', '50', '75', '100']) await assertAccepted({ ...GPS, radius_km });
  });

  test('rejects anything below 1 km with 422', async () => {
    for (const radius_km of ['0', '0.5', '0.99', '-5']) await assertRejected({ ...GPS, radius_km }, 'radius_km');
  });

  test('rejects anything above 100 km with 422', async () => {
    for (const radius_km of ['100.01', '101', '150', '5000']) await assertRejected({ ...GPS, radius_km }, 'radius_km');
  });

  test('rejects non-numeric and empty values', async () => {
    for (const radius_km of ['fifty', '', '50km']) await assertRejected({ ...GPS, radius_km }, 'radius_km');
  });
});

describe('category validation', () => {
  test('accepts each category in both modes, and no category at all', async () => {
    for (const category of LOGISTICS_CATEGORY_KEYS) {
      await assertAccepted({ city: 'Nagpur', category });
      await assertAccepted({ ...GPS, category });
    }
    await assertAccepted({ city: 'Nagpur' });
  });

  test('rejects anything else, including free search text and mechanic categories', async () => {
    const attempts = [
      'courier', 'goods transport brokers', 'GOODS_TRANSPORT_BROKER', 'truck_repair', '',
      'goods_transport_broker,logistics_company', 'pizza near me', '*',
    ];
    for (const category of attempts) await assertRejected({ city: 'Nagpur', category }, 'category');
  });
});
