const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const {
  listNearbyLogistics, selectLogisticsBusinesses, isExcludedBusinessType,
} = require('../../src/controllers/logistics.controller');
const {
  LOGISTICS_EXCLUDED_TYPES, LOGISTICS_FREIGHT_SIGNAL_TYPES,
} = require('../../src/constants/logisticsCategories');

const ENV_KEYS = ['PLACES_PROVIDER', 'GOOGLE_PLACES_API_KEY'];
const CENTER = { latitude: 21.1458, longitude: 79.0882 };
const BROKER = 'goods_transport_broker';
const COMPANY = 'logistics_company';

// Google's published place types (Places API (New), Table A) that this feature refers to.
// The rules may only use types from this list — nothing invented.
const GOOGLE_TABLE_A_TYPES = [
  'courier_service', 'post_office', 'food_delivery', 'meal_delivery', 'pizza_delivery',
  'shipping_service', 'transportation_service', 'moving_company', 'storage', 'corporate_office', 'truck_stop',
];

let savedEnv;
let savedFetch;

beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  ENV_KEYS.forEach((k) => delete process.env[k]);
  savedFetch = global.fetch;
  global.fetch = async () => { throw new Error('network access is not allowed in tests'); };
});

afterEach(() => {
  ENV_KEYS.forEach((k) => {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  });
  global.fetch = savedFetch;
});

let nextOffset = 0;
const place = (id, name, typeInfo = {}, overrides = {}) => {
  nextOffset += 0.001;
  return {
    id,
    displayName: { text: name, languageCode: 'en' },
    formattedAddress: `${name}, Nagpur, Maharashtra, India`,
    location: { latitude: CENTER.latitude + nextOffset, longitude: CENTER.longitude },
    businessStatus: 'OPERATIONAL',
    googleMapsUri: `https://maps.google.com/?cid=${id}`,
    nationalPhoneNumber: '000 0000 0000',
    ...typeInfo,
    ...overrides,
  };
};

// Stubs Google with one list per category search.
const useGoogle = (brokers, companies) => {
  process.env.PLACES_PROVIDER = 'google';
  process.env.GOOGLE_PLACES_API_KEY = 'test-key';
  global.fetch = async (url, options) => {
    const { textQuery } = JSON.parse(options.body);
    const places = textQuery.startsWith('goods transport brokers') ? brokers : companies;
    return { ok: true, status: 200, json: async () => ({ places }) };
  };
};

const search = async (query) => {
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
  assert.equal(res.statusCode, 200);
  return res.body.data;
};

const ids = (data) => data.results.map((r) => r.placeId);

describe('exclusion rule configuration', () => {
  test('uses only published Google place types', () => {
    for (const type of [...LOGISTICS_EXCLUDED_TYPES, ...LOGISTICS_FREIGHT_SIGNAL_TYPES]) {
      assert.ok(GOOGLE_TABLE_A_TYPES.includes(type), `"${type}" is not a published Google place type`);
    }
  });

  test('excludes courier, postal and food-delivery types only', () => {
    assert.deepEqual(LOGISTICS_EXCLUDED_TYPES, [
      'courier_service', 'post_office', 'food_delivery', 'meal_delivery', 'pizza_delivery',
    ]);
  });

  test('never excludes the types real freight businesses carry', () => {
    for (const type of ['shipping_service', 'transportation_service', 'moving_company', 'storage', 'corporate_office', 'truck_stop']) {
      assert.ok(!LOGISTICS_EXCLUDED_TYPES.includes(type), `${type} must not be excluded`);
    }
  });
});

describe('isExcludedBusinessType', () => {
  test('an ordinary courier business is excluded', () => {
    assert.equal(isExcludedBusinessType({ primaryType: 'courier_service', types: ['courier_service', 'point_of_interest', 'establishment'] }), true);
  });

  test('a parcel / postal outlet is excluded', () => {
    assert.equal(isExcludedBusinessType({ primaryType: 'post_office', types: ['post_office', 'government_office'] }), true);
    assert.equal(isExcludedBusinessType({ primaryType: 'courier_service', types: ['courier_service', 'shipping_service'] }), true);
  });

  test('food delivery is excluded', () => {
    for (const primaryType of ['food_delivery', 'meal_delivery', 'pizza_delivery']) {
      assert.equal(isExcludedBusinessType({ primaryType, types: [primaryType] }), true, primaryType);
    }
  });

  test('a goods transport company is kept', () => {
    assert.equal(isExcludedBusinessType({ primaryType: 'transportation_service', types: ['transportation_service', 'establishment'] }), false);
    assert.equal(isExcludedBusinessType({ primaryType: 'corporate_office', types: ['corporate_office'] }), false);
  });

  test('a freight / logistics company is kept, even with courier among its secondary types', () => {
    assert.equal(isExcludedBusinessType({ primaryType: 'shipping_service', types: ['shipping_service', 'courier_service'] }), false);
    assert.equal(isExcludedBusinessType({ primaryType: 'moving_company', types: ['moving_company', 'storage', 'courier_service'] }), false);
    assert.equal(isExcludedBusinessType({ primaryType: 'storage', types: ['storage'] }), false);
  });

  test('without a primary type, an excluded type alone excludes the place', () => {
    assert.equal(isExcludedBusinessType({ types: ['courier_service', 'point_of_interest', 'establishment'] }), true);
    assert.equal(isExcludedBusinessType({ primaryType: '', types: ['post_office'] }), true);
  });

  test('without a primary type, a freight signal keeps the place', () => {
    assert.equal(isExcludedBusinessType({ types: ['courier_service', 'transportation_service'] }), false);
    assert.equal(isExcludedBusinessType({ types: ['courier_service', 'shipping_service'] }), false);
    assert.equal(isExcludedBusinessType({ types: ['moving_company', 'post_office'] }), false);
  });

  test('missing or malformed type information keeps the place', () => {
    for (const info of [{}, { types: [] }, { types: null }, { types: 'courier_service' }, { primaryType: null },
      { primaryType: 42, types: [42, null, {}] }, { types: ['point_of_interest', 'establishment'] }]) {
      assert.equal(isExcludedBusinessType(info), false, JSON.stringify(info));
    }
    assert.equal(isExcludedBusinessType(undefined), false);
    assert.equal(isExcludedBusinessType(null), false);
    assert.equal(isExcludedBusinessType('courier_service'), false);
  });

  test('the business name is never used', () => {
    // Named like a courier but typed as transport -> kept. Named like transport but typed
    // as a courier -> excluded.
    assert.equal(isExcludedBusinessType({ displayName: { text: 'Speedy Courier & Parcel' }, primaryType: 'transportation_service' }), false);
    assert.equal(isExcludedBusinessType({ displayName: { text: 'Speedy Courier & Parcel' } }), false);
    assert.equal(isExcludedBusinessType({ displayName: { text: 'National Goods Transport' }, primaryType: 'courier_service' }), true);
  });
});

describe('exclusion through the endpoint', () => {
  const courier = place('courier', 'City Express Courier', { primaryType: 'courier_service', types: ['courier_service', 'point_of_interest'] });
  const parcel = place('parcel', 'Parcel Point Outlet', { types: ['courier_service', 'store', 'establishment'] });
  const postOffice = place('post', 'Sitabuldi Post Office', { primaryType: 'post_office', types: ['post_office'] });
  const transporter = place('transporter', 'National Goods Transport', { primaryType: 'transportation_service', types: ['transportation_service'] });
  const freight = place('freight', 'Bharat Freight Logistics', { primaryType: 'shipping_service', types: ['shipping_service', 'courier_service'] });
  const office = place('office', 'Om Logistics Regional Office', { primaryType: 'corporate_office', types: ['corporate_office'] });
  const untyped = place('untyped', 'Shree Transport Agency');
  const noPrimaryFreight = place('nopf', 'Carrier and Cargo Movers', { types: ['moving_company', 'courier_service'] });

  test('city search drops courier, parcel and postal outlets and keeps transport businesses', async () => {
    useGoogle([courier, transporter, untyped, parcel], [freight, postOffice, office, noPrimaryFreight]);
    const data = await search({ city: 'Nagpur' });

    assert.deepEqual(ids(data), ['transporter', 'untyped', 'freight', 'office', 'nopf']);
    assert.equal(data.total, 5);
    for (const id of ['courier', 'parcel', 'post']) assert.ok(!ids(data).includes(id), `${id} must be excluded`);
  });

  test('GPS search applies the same exclusion', async () => {
    useGoogle([courier, transporter, parcel], [freight, postOffice, untyped]);
    const data = await search(CENTER);
    assert.deepEqual([...ids(data)].sort(), ['freight', 'transporter', 'untyped']);
  });

  test('a single-category search applies it too', async () => {
    useGoogle([courier, transporter], [postOffice, freight]);
    assert.deepEqual(ids(await search({ city: 'Nagpur', category: BROKER })), ['transporter']);
    assert.deepEqual(ids(await search({ city: 'Nagpur', category: COMPANY })), ['freight']);
  });

  test('a search that returns only couriers is an empty result, not an error', async () => {
    useGoogle([courier, parcel], [postOffice]);
    const data = await search({ city: 'Nagpur' });
    assert.equal(data.total, 0);
    assert.deepEqual(data.results, []);
  });

  test('a place with no phone and no types is still returned', async () => {
    useGoogle([place('bare', 'Unknown Transport', {}, { nationalPhoneNumber: undefined })], []);
    const data = await search({ city: 'Nagpur' });
    assert.deepEqual(ids(data), ['bare']);
    assert.equal(data.results[0].phoneAvailable, false);
  });

  test('an excluded place found by one search does not survive via the other', async () => {
    useGoogle([courier], [courier, transporter]);
    assert.deepEqual(ids(await search({ city: 'Nagpur' })), ['transporter']);
  });
});

describe('matchedCategories', () => {
  const a = () => place('a', 'Alpha Transport');
  const b = () => place('b', 'Bravo Logistics');
  const shared = () => place('shared', 'Shared Transport and Logistics');

  test('a business found only by the broker search', async () => {
    useGoogle([a()], [b()]);
    const data = await search({ city: 'Nagpur' });
    const business = data.results.find((r) => r.placeId === 'a');
    assert.equal(business.category, BROKER);
    assert.deepEqual(business.matchedCategories, [BROKER]);
  });

  test('a business found only by the logistics search', async () => {
    useGoogle([a()], [b()]);
    const data = await search({ city: 'Nagpur' });
    const business = data.results.find((r) => r.placeId === 'b');
    assert.equal(business.category, COMPANY);
    assert.deepEqual(business.matchedCategories, [COMPANY]);
  });

  test('a single-category search reports only that category', async () => {
    useGoogle([shared()], [shared()]);
    const data = await search({ city: 'Nagpur', category: COMPANY });
    assert.deepEqual(data.results[0].matchedCategories, [COMPANY]);
    assert.equal(data.results[0].category, COMPANY);
  });

  test('the same business found by both searches is listed once with both categories', async () => {
    useGoogle([a(), shared()], [shared(), b()]);
    const data = await search({ city: 'Nagpur' });

    assert.deepEqual(ids(data), ['a', 'shared', 'b']);
    assert.equal(data.total, 3);
    const business = data.results.find((r) => r.placeId === 'shared');
    assert.deepEqual(business.matchedCategories, [BROKER, COMPANY]);
    assert.equal(business.categoryVerified, false);
  });

  test('primary category is the search that ranked the business higher', async () => {
    // Ranked 3rd among brokers but 1st among logistics companies -> a logistics company first.
    useGoogle([a(), place('x', 'X Transport'), shared()], [shared(), b()]);
    const companyFirst = (await search({ city: 'Nagpur' })).results.find((r) => r.placeId === 'shared');
    assert.equal(companyFirst.category, COMPANY);
    assert.deepEqual(companyFirst.matchedCategories, [BROKER, COMPANY]);

    // Ranked 1st among brokers and 3rd among companies -> a broker first.
    useGoogle([shared(), a()], [b(), place('y', 'Y Logistics'), shared()]);
    const brokerFirst = (await search({ city: 'Nagpur' })).results.find((r) => r.placeId === 'shared');
    assert.equal(brokerFirst.category, BROKER);
    assert.deepEqual(brokerFirst.matchedCategories, [BROKER, COMPANY]);
  });

  test('on an equal rank the earlier-searched category is the primary one', async () => {
    useGoogle([shared(), a()], [shared(), b()]);
    const business = (await search({ city: 'Nagpur' })).results.find((r) => r.placeId === 'shared');
    assert.equal(business.category, BROKER);
    assert.deepEqual(business.matchedCategories, [BROKER, COMPANY]);
  });

  test('matchedCategories is always in search order and never repeats a category', async () => {
    useGoogle([shared(), shared(), a()], [shared(), shared()]);
    const data = await search({ city: 'Nagpur' });
    assert.deepEqual(ids(data), ['shared', 'a']);
    assert.deepEqual(data.results[0].matchedCategories, [BROKER, COMPANY]);
  });

  test('de-duplication by place id also holds in GPS mode, with both categories kept', async () => {
    useGoogle([shared(), a()], [b(), shared()]);
    const data = await search(CENTER);

    const all = ids(data);
    assert.equal(new Set(all).size, all.length);
    assert.deepEqual([...all].sort(), ['a', 'b', 'shared']);
    const business = data.results.find((r) => r.placeId === 'shared');
    assert.deepEqual(business.matchedCategories, [BROKER, COMPANY]);
    assert.equal(typeof business.distanceKm, 'number');
  });

  test('every result carries matchedCategories containing its category, and is never verified', async () => {
    useGoogle([a(), shared()], [shared(), b()]);
    for (const query of [{ city: 'Nagpur' }, CENTER]) {
      const data = await search(query);
      for (const r of data.results) {
        assert.ok(Array.isArray(r.matchedCategories) && r.matchedCategories.length >= 1);
        assert.ok(r.matchedCategories.includes(r.category));
        assert.equal(r.categoryVerified, false);
      }
    }
  });

  test('each search gets its own result objects (no state carried between requests)', () => {
    const input = [{ category: BROKER, places: [shared()] }, { category: COMPANY, places: [shared()] }];
    const first = selectLogisticsBusinesses(input);
    const second = selectLogisticsBusinesses(input);
    assert.deepEqual(first[0].matchedCategories, [BROKER, COMPANY]);
    assert.deepEqual(second[0].matchedCategories, [BROKER, COMPANY]);
    assert.notEqual(first[0], second[0]);
  });
});
