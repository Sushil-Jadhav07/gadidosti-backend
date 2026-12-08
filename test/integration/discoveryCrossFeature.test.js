const { test, describe, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const express = require('express');

// Mechanic discovery and logistics discovery share one Places provider. These tests run both
// through real Express routing and real HTTP on a local port (Google is always a stub) to
// prove the two features don't interfere with each other.
const mechanicRoutes = require('../../src/routes/mechanic.routes');
const logisticsRoutes = require('../../src/routes/logistics.routes');
const { authenticate } = require('../../src/middleware/auth.middleware');
const GooglePlacesProvider = require('../../src/providers/places/GooglePlacesProvider');
const mechanicConstants = require('../../src/constants/mechanicCategories');
const logisticsConstants = require('../../src/constants/logisticsCategories');
const logger = require('../../src/utils/logger');

const ENV_KEYS = ['PLACES_PROVIDER', 'GOOGLE_PLACES_API_KEY', 'LOCATION_PROVIDER', 'GOOGLE_MAPS_API_KEY'];
const API_KEY = 'cross-feature-test-key';
const GPS = 'latitude=21.1458&longitude=79.0882';
const MECHANIC_QUERIES = Object.values(mechanicConstants.MECHANIC_CATEGORIES);
const LOGISTICS_QUERIES = Object.values(logisticsConstants.LOGISTICS_CATEGORIES);

const MECHANIC_MASK = GooglePlacesProvider.FIELD_MASK;
const LOGISTICS_MASK = logisticsConstants.LOGISTICS_PLACE_FIELDS.map((f) => `places.${f}`).join(',');

let savedEnv;
let savedFetch;
let savedLoggers;
let fetchCalls;
let logLines;
let server;
let baseUrl;
let userCounter = 0;

const isLogisticsQuery = (textQuery) => LOGISTICS_QUERIES.some((q) => textQuery.startsWith(q));

// A raw Google-shaped place a little north of the search point.
const googlePlace = (id, name, km, extra = {}) => ({
  id,
  displayName: { text: name },
  formattedAddress: `${name}, Nagpur`,
  location: { latitude: 21.1458 + km / 111.195, longitude: 79.0882 },
  businessStatus: 'OPERATIONAL',
  googleMapsUri: `https://maps.google.com/?cid=${id}`,
  nationalPhoneNumber: '000 0000 0000',
  ...extra,
});

// The stub answers like Google would for each feature: workshops for mechanic queries,
// transport businesses for logistics queries. `delayMs` shuffles response order.
const useGoogle = ({ fail = () => false, delayMs = () => 0 } = {}) => {
  process.env.PLACES_PROVIDER = 'google';
  process.env.GOOGLE_PLACES_API_KEY = API_KEY;
  global.fetch = async (url, options) => {
    const body = JSON.parse(options.body);
    fetchCalls.push({ url, headers: options.headers, body });
    const wait = delayMs(body.textQuery);
    if (wait) await new Promise((resolve) => setTimeout(resolve, wait));
    if (fail(body.textQuery)) {
      return { ok: false, status: 500, json: async () => ({ error: { status: 'INTERNAL', message: 'raw google detail' } }) };
    }
    const places = isLogisticsQuery(body.textQuery)
      ? [googlePlace(`L-${body.textQuery}`, `Transport for [${body.textQuery}]`, 4, { websiteUri: 'https://example.com/' })]
      : [googlePlace(`M-${body.textQuery}`, `Workshop for [${body.textQuery}]`, 3, { googleMapsLinks: { directionsUri: 'https://www.google.com/maps/dir//x' } })];
    return { ok: true, status: 200, json: async () => ({ places }) };
  };
};

// Local HTTP GET against the test server (node:http, so the fetch stub is never involved).
const get = (urlPath, { role = 'driver', user } = {}) => new Promise((resolve, reject) => {
  const headers = {};
  if (role) headers['x-test-role'] = role;
  headers['x-test-user'] = user || `cross-user-${userCounter += 1}`;
  http.get(`${baseUrl}${urlPath}`, { headers }, (res) => {
    let raw = '';
    res.on('data', (chunk) => { raw += chunk; });
    res.on('end', () => {
      let body = null;
      try { body = JSON.parse(raw); } catch { body = raw; }
      resolve({ status: res.statusCode, body, headers: res.headers });
    });
  }).on('error', reject);
});

const routeOf = (router) => router.stack.filter((layer) => layer.route)[0].route;

before(async () => {
  // Same mounting as src/app.js ('/api' + each router), with one difference: the first
  // handler of each route (`authenticate`, which needs the database) is replaced by a stand-in
  // that sets req.user from test headers. Everything after it — the role check, the rate
  // limiter, validation and the controller — is the real code, in its real order.
  const app = express();
  const standInAuth = (req, res, next) => {
    const role = req.headers['x-test-role'];
    if (role) req.user = { id: req.headers['x-test-user'], role };
    next();
  };
  for (const router of [mechanicRoutes, logisticsRoutes]) {
    const route = routeOf(router);
    const handlers = route.stack.map((layer) => layer.handle);
    assert.equal(handlers[0], authenticate, 'authenticate must be the first handler of every discovery route');
    app.get(`/api${route.path}`, standInAuth, ...handlers.slice(1));
  }
  // The real routers too, under another prefix, to check what an unauthenticated caller gets.
  app.use('/real', mechanicRoutes);
  app.use('/real', logisticsRoutes);
  app.use((req, res) => res.status(404).json({ success: false, message: 'Route not found' }));

  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  ENV_KEYS.forEach((k) => delete process.env[k]);
  savedFetch = global.fetch;
  fetchCalls = [];
  global.fetch = async () => { throw new Error('network access is not allowed in tests'); };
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

const assertMechanicResponse = (res, category = 'truck_repair') => {
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const { data } = res.body;
  assert.equal(data.category, category);
  assert.ok(Array.isArray(data.mechanics));
  assert.equal(data.specializationVerified, false);
  // Nothing from the logistics contract.
  for (const key of ['results', 'searchMode', 'categories', 'categoryVerified', 'total', 'city']) {
    assert.equal(data[key], undefined, `mechanic response must not contain "${key}"`);
  }
  for (const m of data.mechanics) {
    assert.ok(m.placeId.startsWith('M-'), `mechanic result ${m.placeId} came from a logistics query`);
    for (const key of ['matchedCategories', 'category', 'categoryVerified', 'websiteUrl']) {
      assert.equal(m[key], undefined, `mechanic result must not contain "${key}"`);
    }
  }
};

const assertLogisticsResponse = (res, mode) => {
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const { data } = res.body;
  assert.equal(data.searchMode, mode);
  assert.ok(Array.isArray(data.results));
  assert.equal(data.categoryVerified, false);
  // Nothing from the mechanic contract.
  for (const key of ['mechanics', 'specializationVerified', 'category', 'count']) {
    assert.equal(data[key], undefined, `logistics response must not contain "${key}"`);
  }
  for (const r of data.results) {
    assert.ok(r.placeId.startsWith('L-'), `logistics result ${r.placeId} came from a mechanic query`);
    assert.ok(logisticsConstants.LOGISTICS_CATEGORY_KEYS.includes(r.category));
    for (const key of ['specializationVerified', 'directionsUrl']) {
      assert.equal(r[key], undefined, `logistics result must not contain "${key}"`);
    }
  }
};

describe('both features through real routing', () => {
  test('1. mechanic search followed by logistics search', async () => {
    useGoogle();
    assertMechanicResponse(await get(`/api/mechanics/nearby?${GPS}`));
    assertLogisticsResponse(await get(`/api/logistics/nearby?${GPS}`), 'location');
    assert.deepEqual(fetchCalls.map((c) => c.body.textQuery).sort(), [
      'goods transport brokers', 'logistics companies', 'truck repair workshop',
    ]);
  });

  test('2. logistics search followed by mechanic search', async () => {
    useGoogle();
    assertLogisticsResponse(await get('/api/logistics/nearby?city=Nagpur'), 'city');
    assertMechanicResponse(await get(`/api/mechanics/nearby?${GPS}&category=truck_tyre_repair`), 'truck_tyre_repair');
    // A logistics search must leave nothing behind that changes the next mechanic request.
    const mechanicCall = fetchCalls[fetchCalls.length - 1];
    assert.equal(mechanicCall.body.textQuery, 'truck tyre repair');
    assert.equal(mechanicCall.headers['X-Goog-FieldMask'], MECHANIC_MASK);
    assert.equal(mechanicCall.body.rankPreference, 'DISTANCE');
    assert.ok(mechanicCall.body.locationRestriction);
  });

  test('3. both searches with the fake provider', async () => {
    process.env.PLACES_PROVIDER = 'fake';
    const mechanics = await get(`/api/mechanics/nearby?${GPS}`);
    const logistics = await get(`/api/logistics/nearby?${GPS}`);
    const city = await get('/api/logistics/nearby?city=Pune');

    assert.equal(mechanics.status, 200);
    assert.ok(mechanics.body.data.mechanics.length > 0);
    assert.ok(mechanics.body.data.mechanics.every((m) => m.placeId.startsWith('fake-place-')));
    assert.equal(logistics.status, 200);
    assert.ok(logistics.body.data.results.length > 0);
    assert.ok(logistics.body.data.results.every((r) => r.placeId.startsWith('fake-logistics-') && r.name.startsWith('TEST DATA')));
    assert.ok(city.body.data.results.every((r) => r.placeId.startsWith('fake-logistics-')));
    assert.equal(fetchCalls.length, 0);
  });

  test('4. both searches when the provider is disabled, unset or unknown', async () => {
    for (const value of [undefined, '', 'disabled', 'something-else']) {
      if (value === undefined) delete process.env.PLACES_PROVIDER;
      else process.env.PLACES_PROVIDER = value;
      const mechanics = await get(`/api/mechanics/nearby?${GPS}`);
      const logistics = await get('/api/logistics/nearby?city=Nagpur');
      assert.equal(mechanics.status, 503);
      assert.equal(logistics.status, 503);
      assert.deepEqual(Object.keys(mechanics.body), ['success', 'message']);
      assert.deepEqual(Object.keys(logistics.body), ['success', 'message']);
    }
  });

  test('5. both searches when the Google key is missing — no request leaves the server', async () => {
    process.env.PLACES_PROVIDER = 'google';
    process.env.GOOGLE_MAPS_API_KEY = 'maps-key-must-not-be-borrowed';
    let called = 0;
    global.fetch = async () => { called += 1; throw new Error('must not be called'); };
    assert.equal((await get(`/api/mechanics/nearby?${GPS}`)).status, 503);
    assert.equal((await get(`/api/logistics/nearby?${GPS}`)).status, 503);
    assert.equal(called, 0);
  });

  test('6. each feature sends its own field mask', async () => {
    useGoogle();
    await get(`/api/mechanics/nearby?${GPS}`);
    await get('/api/logistics/nearby?city=Nagpur');
    await get(`/api/mechanics/nearby?${GPS}`);

    for (const call of fetchCalls) {
      const expected = isLogisticsQuery(call.body.textQuery) ? LOGISTICS_MASK : MECHANIC_MASK;
      assert.equal(call.headers['X-Goog-FieldMask'], expected, call.body.textQuery);
    }
    assert.notEqual(MECHANIC_MASK, LOGISTICS_MASK);
    assert.ok(!MECHANIC_MASK.includes('websiteUri'), 'mechanic search must not start requesting the website');
    assert.ok(MECHANIC_MASK.includes('googleMapsLinks') && !LOGISTICS_MASK.includes('googleMapsLinks'));
  });

  test('7. GPS mechanic search alongside a city logistics search', async () => {
    useGoogle({ delayMs: (q) => (isLogisticsQuery(q) ? 5 : 25) });
    const [mechanics, logistics] = await Promise.all([
      get(`/api/mechanics/nearby?${GPS}&radius_km=75`),
      get('/api/logistics/nearby?city=Navi%20Mumbai'),
    ]);
    assertMechanicResponse(mechanics);
    assertLogisticsResponse(logistics, 'city');
    assert.equal(mechanics.body.data.radiusKm, 75);
    assert.equal(logistics.body.data.city, 'Navi Mumbai');
    assert.equal(logistics.body.data.radiusKm, null);

    for (const call of fetchCalls) {
      if (isLogisticsQuery(call.body.textQuery)) {
        assert.ok(call.body.textQuery.endsWith(' in Navi Mumbai'));
        assert.equal(call.body.locationRestriction, undefined, 'the mechanic radius must not leak into the city search');
      } else {
        assert.ok(call.body.locationRestriction, 'the city search must not strip the mechanic restriction');
      }
    }
  });

  test('8. GPS mechanic search alongside a GPS logistics search with different radii', async () => {
    useGoogle({ delayMs: (q) => (isLogisticsQuery(q) ? 20 : 5) });
    const [mechanics, logistics] = await Promise.all([
      get(`/api/mechanics/nearby?${GPS}&radius_km=10`),
      get(`/api/logistics/nearby?${GPS}&radius_km=100`),
    ]);
    assertMechanicResponse(mechanics);
    assertLogisticsResponse(logistics, 'location');
    assert.equal(mechanics.body.data.radiusKm, 10);
    assert.equal(logistics.body.data.radiusKm, 100);

    const rect = (radiusKm) => GooglePlacesProvider.buildBoundingRectangle({ latitude: 21.1458, longitude: 79.0882, radiusKm });
    for (const call of fetchCalls) {
      const expected = isLogisticsQuery(call.body.textQuery) ? rect(100) : rect(10);
      assert.deepEqual(call.body.locationRestriction.rectangle, expected, call.body.textQuery);
    }
  });

  test('9. the two rate limits are independent', async () => {
    process.env.PLACES_PROVIDER = 'fake';
    const user = 'cross-rate-limit-driver';

    for (let i = 1; i <= 10; i += 1) {
      assert.equal((await get(`/api/mechanics/nearby?${GPS}`, { user })).status, 200, `mechanic request ${i}`);
    }
    const blocked = await get(`/api/mechanics/nearby?${GPS}`, { user });
    assert.equal(blocked.status, 429);
    assert.equal(blocked.body.message, 'Too many mechanic searches, please try again shortly');

    // The same driver can still search logistics — and gets a full allowance of its own.
    for (let i = 1; i <= 10; i += 1) {
      assert.equal((await get('/api/logistics/nearby?city=Nagpur', { user })).status, 200, `logistics request ${i}`);
    }
    const logisticsBlocked = await get('/api/logistics/nearby?city=Nagpur', { user });
    assert.equal(logisticsBlocked.status, 429);
    assert.equal(logisticsBlocked.body.message, 'Too many logistics searches, please try again shortly');

    // Another driver is unaffected by either.
    assert.equal((await get(`/api/mechanics/nearby?${GPS}`, { user: 'cross-rate-limit-other' })).status, 200);
  });

  test('10. a Google failure in one feature does not affect the other', async () => {
    useGoogle({ fail: isLogisticsQuery });
    const [logistics, mechanics] = await Promise.all([
      get('/api/logistics/nearby?city=Nagpur'),
      get(`/api/mechanics/nearby?${GPS}`),
    ]);
    assert.equal(logistics.status, 503);
    assert.equal(logistics.body.message, 'Logistics search is temporarily unavailable. Please try again.');
    assertMechanicResponse(mechanics);

    // And the other way round, immediately afterwards.
    useGoogle({ fail: (q) => !isLogisticsQuery(q) });
    const [mechanicsDown, logisticsUp] = await Promise.all([
      get(`/api/mechanics/nearby?${GPS}`),
      get('/api/logistics/nearby?city=Nagpur'),
    ]);
    assert.equal(mechanicsDown.status, 503);
    assert.equal(mechanicsDown.body.message, 'Mechanic search is temporarily unavailable. Please try again.');
    assertLogisticsResponse(logisticsUp, 'city');

    // A failure is not remembered: the next search of the failed feature works again.
    useGoogle();
    assertMechanicResponse(await get(`/api/mechanics/nearby?${GPS}`));

    const logged = logLines.join('\n');
    assert.ok(!logged.includes('raw google detail'), 'the Google error body must not be logged');
    assert.ok(!logged.includes(API_KEY), 'the API key must not be logged');
  });

  test('11. a timeout in one request does not abort another using the same provider class', async () => {
    const hanging = new GooglePlacesProvider({ apiKey: API_KEY, timeoutMs: 40 });
    const healthy = new GooglePlacesProvider({ apiKey: API_KEY, timeoutMs: 2000 });
    global.fetch = (url, options) => new Promise((resolve, reject) => {
      const { textQuery } = JSON.parse(options.body);
      if (textQuery === 'hangs') {
        options.signal.addEventListener('abort', () => {
          const err = new Error('This operation was aborted');
          err.name = 'AbortError';
          reject(err);
        });
        return;
      }
      // Answers after the other request has already timed out.
      setTimeout(() => (options.signal.aborted
        ? reject(new Error('aborted by another request'))
        : resolve({ ok: true, status: 200, json: async () => ({ places: [{ id: 'ok' }] }) })), 90);
    });

    const [slow, fine] = await Promise.allSettled([
      hanging.searchByText({ query: 'hangs', latitude: 21.1, longitude: 79.0, radiusKm: 50 }),
      healthy.searchByText({ query: 'logistics companies in Nagpur', fields: logisticsConstants.LOGISTICS_PLACE_FIELDS }),
    ]);
    assert.equal(slow.status, 'rejected');
    assert.match(slow.reason.message, /timed out after 40ms/);
    assert.equal(fine.status, 'fulfilled');
    assert.deepEqual(fine.value, [{ id: 'ok' }]);
  });

  test('12. many concurrent requests to both endpoints each get their own answer', async () => {
    // Random delays so responses come back in a different order from the requests.
    useGoogle({ delayMs: () => Math.floor(Math.random() * 30) });
    const mechanicCategories = mechanicConstants.MECHANIC_CATEGORY_KEYS;
    const cities = ['Nagpur', 'Pune', 'Mumbai', 'Nashik', 'Indore', 'Hyderabad'];

    const jobs = [];
    for (let i = 0; i < 6; i += 1) {
      const category = mechanicCategories[i % mechanicCategories.length];
      const radius = 10 + i * 15;
      jobs.push(get(`/api/mechanics/nearby?${GPS}&category=${category}&radius_km=${radius}`)
        .then((res) => ({ kind: 'mechanic', res, category, radius })));
      jobs.push(get(`/api/logistics/nearby?city=${cities[i]}&category=logistics_company`)
        .then((res) => ({ kind: 'city', res, city: cities[i] })));
      jobs.push(get(`/api/logistics/nearby?${GPS}&radius_km=${radius}`)
        .then((res) => ({ kind: 'gps', res, radius })));
    }

    for (const job of await Promise.all(jobs)) {
      if (job.kind === 'mechanic') {
        assertMechanicResponse(job.res, job.category);
        assert.equal(job.res.body.data.radiusKm, job.radius);
        const expectedQuery = mechanicConstants.MECHANIC_CATEGORIES[job.category];
        assert.deepEqual(job.res.body.data.mechanics.map((m) => m.placeId), [`M-${expectedQuery}`]);
      } else if (job.kind === 'city') {
        assertLogisticsResponse(job.res, 'city');
        assert.equal(job.res.body.data.city, job.city);
        assert.deepEqual(job.res.body.data.categories, ['logistics_company']);
        assert.deepEqual(job.res.body.data.results.map((r) => r.placeId), [`L-logistics companies in ${job.city}`]);
      } else {
        assertLogisticsResponse(job.res, 'location');
        assert.equal(job.res.body.data.radiusKm, job.radius);
        assert.equal(job.res.body.data.results.length, 2);
      }
    }
    assert.equal(fetchCalls.length, 6 + 6 + 12, 'one Google request per category searched, no more');
  });
});

describe('no shared state between requests or features', () => {
  test('constants are not modified by serving requests', async () => {
    const snapshot = () => JSON.stringify([mechanicConstants, logisticsConstants, MECHANIC_MASK]);
    const beforeRequests = snapshot();

    useGoogle();
    await get(`/api/mechanics/nearby?${GPS}`);
    await get('/api/logistics/nearby?city=Nagpur');
    await get(`/api/logistics/nearby?${GPS}&category=goods_transport_broker`);
    process.env.PLACES_PROVIDER = 'fake';
    await get(`/api/logistics/nearby?${GPS}`);
    await get(`/api/mechanics/nearby?${GPS}`);

    assert.equal(snapshot(), beforeRequests);
    assert.deepEqual(logisticsConstants.LOGISTICS_CATEGORY_KEYS, ['goods_transport_broker', 'logistics_company']);
    assert.equal(GooglePlacesProvider.FIELD_MASK, MECHANIC_MASK);
  });

  test('a business matched by both logistics searches does not carry that over to the next search', async () => {
    process.env.PLACES_PROVIDER = 'fake';
    const both = await get(`/api/logistics/nearby?${GPS}`);
    const shared = both.body.data.results.find((r) => r.placeId === 'fake-logistics-shared');
    assert.deepEqual(shared.matchedCategories, ['goods_transport_broker', 'logistics_company']);

    const brokersOnly = await get(`/api/logistics/nearby?${GPS}&category=goods_transport_broker`);
    const again = brokersOnly.body.data.results.find((r) => r.placeId === 'fake-logistics-shared');
    assert.deepEqual(again.matchedCategories, ['goods_transport_broker']);
  });

  test('the provider is chosen per request, so a configuration change applies to both at once', async () => {
    process.env.PLACES_PROVIDER = 'fake';
    assert.equal((await get(`/api/mechanics/nearby?${GPS}`)).status, 200);
    assert.equal((await get('/api/logistics/nearby?city=Nagpur')).status, 200);

    process.env.PLACES_PROVIDER = 'disabled';
    assert.equal((await get(`/api/mechanics/nearby?${GPS}`)).status, 503);
    assert.equal((await get('/api/logistics/nearby?city=Nagpur')).status, 503);

    useGoogle();
    assertMechanicResponse(await get(`/api/mechanics/nearby?${GPS}`));
    assertLogisticsResponse(await get('/api/logistics/nearby?city=Nagpur'), 'city');
  });

  test('fake data never appears when the Google provider is selected', async () => {
    useGoogle();
    const mechanics = await get(`/api/mechanics/nearby?${GPS}`);
    const logistics = await get(`/api/logistics/nearby?${GPS}`);
    const text = JSON.stringify([mechanics.body, logistics.body]);
    assert.ok(!text.includes('fake-'));
    assert.ok(!text.includes('TEST DATA'));
    assert.ok(!text.includes('Sample '));
  });
});

describe('routing, validation and access through real HTTP', () => {
  test('real query-string parsing: encoded cities, repeated and conflicting parameters', async () => {
    process.env.PLACES_PROVIDER = 'fake';
    assert.equal((await get('/api/logistics/nearby?city=Navi%20Mumbai')).body.data.city, 'Navi Mumbai');
    assert.equal((await get('/api/logistics/nearby?city=Nagpur%2C%20Maharashtra')).body.data.city, 'Nagpur, Maharashtra');

    const rejected = [
      '/api/logistics/nearby',
      '/api/logistics/nearby?city=',
      '/api/logistics/nearby?city=Nagpur&city=Pune',
      '/api/logistics/nearby?city[]=Nagpur',
      '/api/logistics/nearby?city[name]=Nagpur',
      `/api/logistics/nearby?city=Nagpur&${GPS}`,
      '/api/logistics/nearby?latitude=21.1458',
      `/api/logistics/nearby?${GPS}&radius_km=101`,
      `/api/logistics/nearby?${GPS}&radius_km=0.5`,
      '/api/logistics/nearby?city=Nagpur&radius_km=50',
      '/api/logistics/nearby?city=Nagpur&category=truck_repair',
      '/api/logistics/nearby?city=Nagpur%0Arestaurants',
      '/api/mechanics/nearby',
      '/api/mechanics/nearby?latitude=21.1458',
      `/api/mechanics/nearby?${GPS}&radius_km=101`,
      `/api/mechanics/nearby?${GPS}&radius_km=0`,
      `/api/mechanics/nearby?${GPS}&category=logistics_company`,
      `/api/mechanics/nearby?${GPS}&category=goods_transport_broker`,
      '/api/mechanics/nearby?city=Nagpur',
    ];
    for (const urlPath of rejected) {
      const res = await get(urlPath);
      assert.equal(res.status, 422, urlPath);
      assert.equal(res.body.success, false);
      assert.equal(res.body.message, 'Validation failed');
      assert.ok(Array.isArray(res.body.errors) && res.body.errors.length > 0);
    }
    assert.equal(fetchCalls.length, 0);
  });

  test('each feature rejects the other feature\'s categories', async () => {
    process.env.PLACES_PROVIDER = 'fake';
    for (const category of logisticsConstants.LOGISTICS_CATEGORY_KEYS) {
      assert.equal((await get(`/api/mechanics/nearby?${GPS}&category=${category}`)).status, 422);
    }
    for (const category of mechanicConstants.MECHANIC_CATEGORY_KEYS) {
      assert.equal((await get(`/api/logistics/nearby?city=Nagpur&category=${category}`)).status, 422);
    }
  });

  test('mechanics: driver and admin get through; staff needs the page permission; everyone else is rejected', async () => {
    process.env.PLACES_PROVIDER = 'fake';
    const urlPath = `/api/mechanics/nearby?${GPS}`;
    for (const role of ['client', 'broker', 'gps_owner', 'bot']) {
      const res = await get(urlPath, { role });
      assert.equal(res.status, 403, `${role} on ${urlPath}`);
      assert.equal(res.body.message, 'Access denied. Required role: driver or admin or staff');
    }
    // Rejected by requireAdminPage('mechanics'), not by the role check — the standInAuth test
    // user never carries page_permissions, so this mirrors an ungranted staff account exactly.
    const staffRes = await get(urlPath, { role: 'staff' });
    assert.equal(staffRes.status, 403);
    assert.equal(staffRes.body.message, "You don't have access to this page. Ask an admin to grant it.");

    assert.equal((await get(urlPath, { role: null })).status, 401);
    assert.equal((await get(urlPath, { role: 'driver' })).status, 200);
    assert.equal((await get(urlPath, { role: 'admin' })).status, 200);
  });

  test('logistics: driver and admin get through; staff needs the page permission; everyone else is rejected', async () => {
    process.env.PLACES_PROVIDER = 'fake';
    const urlPath = '/api/logistics/nearby?city=Nagpur';
    for (const role of ['client', 'broker', 'gps_owner', 'bot']) {
      const res = await get(urlPath, { role });
      assert.equal(res.status, 403, `${role} on ${urlPath}`);
      assert.equal(res.body.message, 'Access denied. Required role: driver or admin or staff');
    }
    // Rejected by requireAdminPage('logistics_discovery'), not by the role check — the
    // standInAuth test user never carries page_permissions, so this mirrors an ungranted staff
    // account exactly.
    const staffRes = await get(urlPath, { role: 'staff' });
    assert.equal(staffRes.status, 403);
    assert.equal(staffRes.body.message, "You don't have access to this page. Ask an admin to grant it.");

    assert.equal((await get(urlPath, { role: null })).status, 401);
    assert.equal((await get(urlPath, { role: 'driver' })).status, 200);
    assert.equal((await get(urlPath, { role: 'admin' })).status, 200);
  });

  test('a rejected role does not use up the driver rate limit or reach the provider', async () => {
    useGoogle();
    for (let i = 0; i < 15; i += 1) await get(`/api/mechanics/nearby?${GPS}`, { role: 'broker', user: 'cross-shared-id' });
    assert.equal(fetchCalls.length, 0);
    assert.equal((await get(`/api/mechanics/nearby?${GPS}`, { role: 'driver', user: 'cross-shared-id' })).status, 200);
  });

  test('the real routers refuse unauthenticated and badly authenticated callers before any search', async () => {
    useGoogle();
    const request = (urlPath, headers) => new Promise((resolve, reject) => {
      http.get(`${baseUrl}${urlPath}`, { headers }, (res) => {
        let raw = '';
        res.on('data', (chunk) => { raw += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(raw) }));
      }).on('error', reject);
    });

    for (const urlPath of [`/real/mechanics/nearby?${GPS}`, '/real/logistics/nearby?city=Nagpur']) {
      const none = await request(urlPath, {});
      assert.equal(none.status, 401);
      assert.deepEqual(none.body, { success: false, message: 'Access token required' });

      const basic = await request(urlPath, { authorization: 'Basic abc' });
      assert.equal(basic.status, 401);

      const garbage = await request(urlPath, { authorization: 'Bearer not-a-real-token' });
      assert.equal(garbage.status, 401);
      assert.equal(garbage.body.success, false);
    }
    assert.equal(fetchCalls.length, 0, 'no search may run for an unauthenticated caller');
  });

  test('only GET on the two exact paths is routed', async () => {
    process.env.PLACES_PROVIDER = 'fake';
    for (const urlPath of ['/api/mechanics', '/api/logistics', '/api/mechanics/nearby/extra', '/api/logistics/nearbyx',
      '/api/mechanic/nearby', '/api/logistic/nearby']) {
      assert.equal((await get(urlPath)).status, 404, urlPath);
    }
    assert.deepEqual(Object.keys(routeOf(mechanicRoutes).methods), ['get']);
    assert.deepEqual(Object.keys(routeOf(logisticsRoutes).methods), ['get']);
    assert.notEqual(routeOf(mechanicRoutes).path, routeOf(logisticsRoutes).path);
  });
});

describe('route registration in app.js', () => {
  const appSource = fs.readFileSync(path.join(__dirname, '../../src/app.js'), 'utf8');
  const mounts = [...appSource.matchAll(/^app\.use\('(\/api[^']*)',\s*(\w+Routes)\);/gm)].map((m) => ({ prefix: m[1], name: m[2] }));

  test('every router is required once and mounted exactly once', () => {
    const names = mounts.map((m) => m.name);
    assert.equal(new Set(names).size, names.length, 'a router is mounted twice');
    for (const name of names) {
      const requires = appSource.match(new RegExp(`const ${name}\\s*=\\s*require\\(`, 'g')) || [];
      assert.equal(requires.length, 1, `${name} must be required exactly once`);
    }
    assert.ok(names.includes('mechanicRoutes') && names.includes('logisticsRoutes'));
  });

  test('the discovery routers are mounted last, after every existing router, under /api', () => {
    const names = mounts.map((m) => m.name);
    assert.deepEqual(names.slice(-2), ['mechanicRoutes', 'logisticsRoutes']);
    assert.deepEqual(mounts.slice(-2).map((m) => m.prefix), ['/api', '/api']);
    // Mounted before the 404 handler and the error handler.
    const lastMount = appSource.lastIndexOf("app.use('/api', logisticsRoutes);");
    assert.ok(lastMount < appSource.indexOf('// 404 handler'));
    assert.ok(lastMount < appSource.indexOf('app.use(errorHandler)'));
  });

  test('all existing routers are still mounted', () => {
    const expected = [
      'healthRoutes', 'authRoutes', 'userRoutes', 'kycRoutes', 'bookingRoutes', 'pricingRoutes', 'vehicleRoutes',
      'brokerRoutes', 'configRoutes', 'jobRoutes', 'driverRequestRoutes', 'tripRoutes', 'paymentRoutes',
      'disputeRoutes', 'monthlyHiringRoutes', 'adminRoutes', 'chatRoutes', 'trackingRoutes', 'announcementRoutes', 'invoiceRoutes',
      'biltyRoutes', 'clientPreferencesRoutes', 'webhookRoutes', 'whatsappRoutes', 'legalPageRoutes', 'geofenceRoutes', 'walletRoutes',
      'payoutRoutes', 'postpaidBillRoutes', 'billingPartyRoutes', 'contactRoutes',
    ];
    assert.deepEqual(mounts.map((m) => m.name), [...expected, 'mechanicRoutes', 'logisticsRoutes']);
  });

  test('no other route file defines a /mechanics or /logistics path', () => {
    const routesDir = path.join(__dirname, '../../src/routes');
    for (const file of fs.readdirSync(routesDir)) {
      if (file === 'mechanic.routes.js' || file === 'logistics.routes.js') continue;
      const source = fs.readFileSync(path.join(routesDir, file), 'utf8');
      assert.ok(!/router\.\w+\(\s*['"]\/(mechanics|logistics)\b/.test(source), `${file} defines a conflicting path`);
      // A wildcard or first-segment parameter route could swallow the discovery paths.
      assert.ok(!/router\.\w+\(\s*['"]\/(:\w+\/:|\*)/.test(source), `${file} has a catch-all route`);
      assert.ok(!/router\.use\(\s*(authenticate|authorize)/.test(source), `${file} applies router-wide auth that would intercept later routers`);
    }
  });
});

describe('discovery code stays away from the rest of the backend', () => {
  const read = (relative) => fs.readFileSync(path.join(__dirname, '../../', relative), 'utf8');
  const discoveryFiles = [
    'src/constants/mechanicCategories.js', 'src/constants/logisticsCategories.js',
    'src/controllers/mechanic.controller.js', 'src/controllers/logistics.controller.js',
    'src/validations/mechanic.validation.js', 'src/validations/logistics.validation.js',
    'src/middleware/mechanicSearchRateLimit.middleware.js', 'src/middleware/logisticsSearchRateLimit.middleware.js',
    'src/providers/places/PlacesProvider.js', 'src/providers/places/GooglePlacesProvider.js',
    'src/providers/places/FakePlacesProvider.js', 'src/providers/places/index.js',
  ];

  test('no database, model, socket, payment or location-provider imports', () => {
    for (const file of discoveryFiles) {
      const requires = [...read(file).matchAll(/require\(['"]([^'"]+)['"]\)/g)].map((m) => m[1]);
      for (const target of requires) {
        assert.ok(!/models\/|config\/db|socket|razorpay|payment|wallet|providers\/location|fs$|node:fs/.test(target),
          `${file} must not require ${target}`);
      }
    }
  });

  test('no caching, persistence or environment access outside the provider selector', () => {
    for (const file of discoveryFiles) {
      const source = read(file);
      assert.ok(!/\b(pool|db)\.query\(|INSERT INTO|UPDATE \w+ SET|writeFile|new Map\(\)\s*;?\s*\/\/\s*cache|redis|memoize/i.test(source), `${file} persists or caches something`);
      assert.ok(!/LOCATION_PROVIDER|GOOGLE_MAPS_API_KEY/.test(source.replace(/\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '')),
        `${file} reads the location provider configuration`);
    }
    for (const file of discoveryFiles.filter((f) => !f.includes('providers/places/'))) {
      assert.ok(!/process\.env/.test(read(file)), `${file} must not read the environment directly`);
    }
  });

  test('no credentials are hardcoded', () => {
    for (const file of discoveryFiles) {
      const source = read(file);
      assert.ok(!/AIza[0-9A-Za-z_-]{20,}/.test(source), `${file} contains something shaped like a Google API key`);
      assert.ok(!/X-Goog-Api-Key['"]\s*:\s*['"]/.test(source), `${file} hardcodes an API key header value`);
    }
  });

  test('the discovery route files only pull in auth, validation, their limiter and their controller', () => {
    for (const [file, feature] of [['src/routes/mechanic.routes.js', 'mechanic'], ['src/routes/logistics.routes.js', 'logistics']]) {
      const requires = [...read(file).matchAll(/require\(['"]([^'"]+)['"]\)/g)].map((m) => m[1]).sort();
      assert.deepEqual(requires, [
        `../controllers/${feature}.controller`,
        '../middleware/auth.middleware',
        `../middleware/${feature}SearchRateLimit.middleware`,
        '../middleware/validate.middleware',
        `../validations/${feature}.validation`,
        'express',
      ].sort());
    }
  });
});
