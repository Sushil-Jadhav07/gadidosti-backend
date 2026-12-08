const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const logisticsRoutes = require('../../src/routes/logistics.routes');
const logisticsSearchRateLimit = require('../../src/middleware/logisticsSearchRateLimit.middleware');
const mechanicSearchRateLimit = require('../../src/middleware/mechanicSearchRateLimit.middleware');
const { authenticate, authorize, requireAdminPage } = require('../../src/middleware/auth.middleware');
const validate = require('../../src/middleware/validate.middleware');
const { listNearbyLogistics } = require('../../src/controllers/logistics.controller');

const ALL_ROLES = ['client', 'broker', 'driver', 'admin', 'staff', 'gps_owner', 'bot'];

const mockRes = () => ({
  statusCode: 200,
  body: null,
  headers: {},
  headersSent: false,
  writableEnded: false,
  status(code) { this.statusCode = code; return this; },
  json(body) { this.body = body; this.writableEnded = true; return this; },
  send(body) { this.body = body; this.writableEnded = true; return this; },
  setHeader(name, value) { this.headers[name.toLowerCase()] = value; return this; },
  getHeader(name) { return this.headers[name.toLowerCase()]; },
  append(name, value) { this.headers[name.toLowerCase()] = value; return this; },
});

const mockReq = (user) => ({
  user,
  ip: '127.0.0.1',
  method: 'GET',
  url: '/logistics/nearby',
  originalUrl: '/api/logistics/nearby',
  headers: {},
  query: {},
  app: { get: () => false },
  socket: { remoteAddress: '127.0.0.1' },
});

// Runs one middleware and reports whether it let the request through.
const run = (middleware, req) => new Promise((resolve, reject) => {
  const res = mockRes();
  const done = () => resolve({ passed: false, res });
  const json = res.json.bind(res);
  const send = res.send.bind(res);
  res.json = (body) => { json(body); done(); return res; };
  res.send = (body) => { send(body); done(); return res; };
  try {
    Promise.resolve(middleware(req, res, (err) => (err ? reject(err) : resolve({ passed: true, res })))).catch(reject);
  } catch (err) {
    reject(err);
  }
});

const nearbyRoute = () => {
  const layers = logisticsRoutes.stack.filter((layer) => layer.route);
  assert.equal(layers.length, 1, 'the logistics router must expose exactly one route');
  return layers[0].route;
};

describe('route registration', () => {
  test('exposes only GET /logistics/nearby', () => {
    const route = nearbyRoute();
    assert.equal(route.path, '/logistics/nearby');
    assert.deepEqual(Object.keys(route.methods).filter((m) => route.methods[m]), ['get']);
  });

  test('runs authenticate, the role check, the admin-page gate, the rate limiter, validation and then the controller', () => {
    const handlers = nearbyRoute().stack.map((layer) => layer.handle);
    assert.equal(handlers[0], authenticate, 'authenticate must run first');
    assert.equal(handlers[3], logisticsSearchRateLimit, 'the rate limiter must come after auth/authorize/requireAdminPage');
    assert.equal(handlers[handlers.length - 2], validate, 'validate must run just before the controller');
    assert.equal(handlers[handlers.length - 1], listNearbyLogistics, 'the controller must be last');
  });

  test('is mounted under /api in app.js, next to the mechanic routes', () => {
    const appSource = fs.readFileSync(path.join(__dirname, '../../src/app.js'), 'utf8');
    assert.match(appSource, /const logisticsRoutes = require\('\.\/routes\/logistics\.routes'\);/);
    assert.match(appSource, /app\.use\('\/api', logisticsRoutes\);/);
    assert.match(appSource, /app\.use\('\/api', mechanicRoutes\);/);
  });
});

// admin/staff were added so the admin dashboard's own Logistics Discovery page could call this
// same endpoint. There was a broker-side page too, briefly — it was removed in favor of this
// one admin-only page, so broker is no longer in this list. staff is further gated by
// requireAdminPage('logistics_discovery') right after this layer (see the 'admin page gate'
// describe block below).
const ALLOWED_ROLES = ['driver', 'admin', 'staff'];

describe('authentication and role authorization', () => {
  const roleCheck = () => nearbyRoute().stack[1].handle;

  test('an unauthenticated request is rejected with 401 before anything else runs', async () => {
    const { passed, res } = await run(authenticate, mockReq(undefined));
    assert.equal(passed, false);
    assert.equal(res.statusCode, 401);
    assert.deepEqual(res.body, { success: false, message: 'Access token required' });
  });

  test('the role check rejects a request with no user with 401', async () => {
    const { passed, res } = await run(roleCheck(), mockReq(undefined));
    assert.equal(passed, false);
    assert.equal(res.statusCode, 401);
  });

  test('lets driver, admin and staff through', async () => {
    for (const role of ALLOWED_ROLES) {
      const { passed } = await run(roleCheck(), mockReq({ id: `u-${role}`, role }));
      assert.equal(passed, true, `${role} must be allowed`);
    }
  });

  test('rejects every other role with 403', async () => {
    for (const role of ALL_ROLES.filter((r) => !ALLOWED_ROLES.includes(r))) {
      const { passed, res } = await run(roleCheck(), mockReq({ id: `u-${role}`, role }));
      assert.equal(passed, false, `${role} must not be allowed`);
      assert.equal(res.statusCode, 403, `${role} should get 403`);
      assert.deepEqual(res.body, { success: false, message: 'Access denied. Required role: driver or admin or staff' });
    }
  });

  test('behaves the same as authorize("driver", "admin", "staff")', async () => {
    const reference = authorize('driver', 'admin', 'staff');
    for (const role of ALL_ROLES) {
      const wired = await run(roleCheck(), mockReq({ id: 'x', role }));
      const expected = await run(reference, mockReq({ id: 'x', role }));
      assert.equal(wired.passed, expected.passed, role);
    }
  });
});

describe('admin page gate (requireAdminPage)', () => {
  // The gate as actually wired into the route (third handler), not a fresh copy.
  const pageGate = () => nearbyRoute().stack[2].handle;

  test('admin and driver pass through unconditionally — neither is page-permission-gated', async () => {
    for (const role of ['admin', 'driver']) {
      const { passed } = await run(pageGate(), mockReq({ id: `u-${role}`, role, page_permissions: [] }));
      assert.equal(passed, true, `${role} must not be blocked by the page gate`);
    }
  });

  test('staff without the "logistics_discovery" page permission is rejected with 403', async () => {
    const { passed, res } = await run(pageGate(), mockReq({ id: 'u-staff', role: 'staff', page_permissions: [] }));
    assert.equal(passed, false);
    assert.equal(res.statusCode, 403);
    assert.equal(res.body.success, false);
  });

  test('staff with the "logistics_discovery" page permission is let through', async () => {
    const { passed } = await run(pageGate(), mockReq({ id: 'u-staff', role: 'staff', page_permissions: ['logistics_discovery'] }));
    assert.equal(passed, true);
  });

  test('behaves the same as requireAdminPage("logistics_discovery")', async () => {
    const reference = requireAdminPage('logistics_discovery');
    for (const grants of [[], ['logistics_discovery'], ['other_page']]) {
      const req = mockReq({ id: 'x', role: 'staff', page_permissions: grants });
      const wired = await run(pageGate(), { ...req });
      const expected = await run(reference, { ...req });
      assert.equal(wired.passed, expected.passed, JSON.stringify(grants));
    }
  });
});

describe('rate limiting', () => {
  test('allows 10 searches a minute per driver and rejects the 11th with 429', async () => {
    const driver = { id: 'logistics-limit-driver-a', role: 'driver' };
    for (let i = 1; i <= 10; i += 1) {
      const { passed } = await run(logisticsSearchRateLimit, mockReq(driver));
      assert.equal(passed, true, `request ${i} should be allowed`);
    }

    const blocked = await run(logisticsSearchRateLimit, mockReq(driver));
    assert.equal(blocked.passed, false, 'the 11th request must be blocked');
    assert.equal(blocked.res.statusCode, 429);
    assert.deepEqual(blocked.res.body, {
      success: false,
      message: 'Too many logistics searches, please try again shortly',
    });
  });

  test('counts each driver separately', async () => {
    const first = { id: 'logistics-limit-driver-b', role: 'driver' };
    const second = { id: 'logistics-limit-driver-c', role: 'driver' };
    for (let i = 0; i < 10; i += 1) await run(logisticsSearchRateLimit, mockReq(first));
    assert.equal((await run(logisticsSearchRateLimit, mockReq(first))).passed, false);
    assert.equal((await run(logisticsSearchRateLimit, mockReq(second))).passed, true);
  });

  test('is counted separately from the mechanic search limit', async () => {
    const driver = { id: 'logistics-limit-driver-d', role: 'driver' };
    for (let i = 0; i < 11; i += 1) await run(logisticsSearchRateLimit, mockReq(driver));
    assert.equal((await run(logisticsSearchRateLimit, mockReq(driver))).passed, false);
    assert.equal((await run(mechanicSearchRateLimit, mockReq(driver))).passed, true);
  });

  test('reports the limit in the standard RateLimit headers', async () => {
    const { passed, res } = await run(logisticsSearchRateLimit, mockReq({ id: 'logistics-limit-driver-e', role: 'driver' }));
    assert.equal(passed, true);
    assert.equal(String(res.headers['ratelimit-limit']), '10');
    assert.equal(String(res.headers['ratelimit-remaining']), '9');
  });
});
