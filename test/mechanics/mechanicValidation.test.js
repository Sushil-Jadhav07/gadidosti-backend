const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const { nearbyMechanicsValidation } = require('../../src/validations/mechanic.validation');
const validate = require('../../src/middleware/validate.middleware');
const {
  MECHANIC_CATEGORIES, MECHANIC_CATEGORY_KEYS, DEFAULT_MECHANIC_CATEGORY, MECHANIC_RADIUS_KM,
} = require('../../src/constants/mechanicCategories');

const VALID = { latitude: '21.1458', longitude: '79.0882' };

// Runs the real validation chain followed by the app's own `validate` middleware, exactly as
// the route does, and reports what the client would get back.
const runValidation = async (query) => {
  const req = { query: { ...query }, body: {}, params: {}, headers: {}, cookies: {} };
  for (const chain of nearbyMechanicsValidation) await chain.run(req);

  const res = {
    statusCode: null,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
  let passed = false;
  validate(req, res, () => { passed = true; });

  const fields = (res.body?.errors || []).map((e) => e.path);
  return { passed, status: res.statusCode, body: res.body, fields };
};

const assertRejected = async (query, field) => {
  const result = await runValidation(query);
  assert.equal(result.passed, false, `expected ${JSON.stringify(query)} to be rejected`);
  assert.equal(result.status, 422);
  assert.equal(result.body.success, false);
  assert.ok(result.fields.includes(field), `expected an error on "${field}", got [${result.fields}]`);
};

const assertAccepted = async (query) => {
  const result = await runValidation(query);
  assert.equal(result.passed, true, `expected ${JSON.stringify(query)} to be accepted: ${JSON.stringify(result.body)}`);
};

describe('category list', () => {
  test('contains exactly the approved categories and query texts', () => {
    assert.deepEqual(MECHANIC_CATEGORIES, {
      truck_repair: 'truck repair workshop',
      heavy_vehicle_repair: 'heavy vehicle mechanic',
      diesel_engine_repair: 'diesel engine repair',
      truck_tyre_repair: 'truck tyre repair',
      roadside_assistance: 'truck breakdown roadside assistance',
    });
    assert.deepEqual(MECHANIC_CATEGORY_KEYS, Object.keys(MECHANIC_CATEGORIES));
    assert.equal(DEFAULT_MECHANIC_CATEGORY, 'truck_repair');
  });

  test('radius limits are 1 / 50 / 100 km', () => {
    assert.deepEqual(MECHANIC_RADIUS_KM, { min: 1, default: 50, max: 100 });
  });
});

describe('category validation', () => {
  test('accepts every approved category and no category at all', async () => {
    await assertAccepted(VALID);
    for (const category of MECHANIC_CATEGORY_KEYS) await assertAccepted({ ...VALID, category });
  });

  test('rejects anything else, including free search text', async () => {
    const attempts = [
      'car_repair', 'TRUCK_REPAIR', 'truck repair workshop', 'pizza near me', 'truck_repair ', '*',
      'truck_repair,roadside_assistance', '',
    ];
    for (const category of attempts) await assertRejected({ ...VALID, category }, 'category');
  });
});

describe('latitude / longitude validation', () => {
  test('both are required', async () => {
    await assertRejected({ longitude: VALID.longitude }, 'latitude');
    await assertRejected({ latitude: VALID.latitude }, 'longitude');
    await assertRejected({ latitude: '', longitude: VALID.longitude }, 'latitude');
    const neither = await runValidation({});
    assert.equal(neither.status, 422);
    assert.ok(neither.fields.includes('latitude') && neither.fields.includes('longitude'));
  });

  test('accepts the full valid range', async () => {
    await assertAccepted({ latitude: '-90', longitude: '-180' });
    await assertAccepted({ latitude: '90', longitude: '180' });
    await assertAccepted({ latitude: '8.0883', longitude: '77.5385' });
  });

  test('rejects out-of-range and non-numeric values', async () => {
    await assertRejected({ ...VALID, latitude: '90.01' }, 'latitude');
    await assertRejected({ ...VALID, latitude: '-91' }, 'latitude');
    await assertRejected({ ...VALID, latitude: 'abc' }, 'latitude');
    await assertRejected({ ...VALID, latitude: '21.1,79.0' }, 'latitude');
    await assertRejected({ ...VALID, longitude: '180.5' }, 'longitude');
    await assertRejected({ ...VALID, longitude: '-181' }, 'longitude');
    await assertRejected({ ...VALID, longitude: 'NaN' }, 'longitude');
  });
});

describe('radius_km validation', () => {
  test('is optional', async () => {
    await assertAccepted(VALID);
  });

  test('accepts 1 (minimum), 50, 75 and 100 (maximum)', async () => {
    for (const radius_km of ['1', '1.5', '50', '75', '99.9', '100']) await assertAccepted({ ...VALID, radius_km });
  });

  test('rejects anything below 1 km with 422', async () => {
    for (const radius_km of ['0', '0.5', '0.99', '-10']) await assertRejected({ ...VALID, radius_km }, 'radius_km');
  });

  test('rejects 101 km and anything above 100 km with 422', async () => {
    for (const radius_km of ['101', '100.01', '150', '5000']) await assertRejected({ ...VALID, radius_km }, 'radius_km');
  });

  test('rejects non-numeric and empty values', async () => {
    for (const radius_km of ['fifty', '', '50km', 'Infinity']) await assertRejected({ ...VALID, radius_km }, 'radius_km');
  });
});
