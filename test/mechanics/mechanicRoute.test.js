const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const mechanicRoutes = require('../../src/routes/mechanic.routes');
const mechanicSearchRateLimit = require('../../src/middleware/mechanicSearchRateLimit.middleware');
const { authenticate, authorize, requireAdminPage } = require('../../src/middleware/auth.middleware');
const validate = require('../../src/middleware/validate.middleware');
const { listNearbyMechanics } = require('../../src/controllers/mechanic.controller');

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
  url: '/mechanics/nearby',
  originalUrl: '/api/mechanics/nearby',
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
  const layers = mechanicRoutes.stack.filter((layer) => layer.route);
  assert.equal(layers.length, 1, 'the mechanics router must expose exactly one route');
  return layers[0].route;
};

describe('route registration', () => {
  test('exposes only GET /mechanics/nearby', () => {
    const route = nearbyRoute();
    assert.equal(route.path, '/mechanics/nearby');
    assert.deepEqual(Object.keys(route.methods).filter((m) => route.methods[m]), ['get']);
  });

  test('runs authenticate, then the role check, then the admin-page gate, then the rate limiter, validation and the controller', () => {
    const handlers = nearbyRoute().stack.map((layer) => layer.handle);

    assert.equal(handlers[0], authenticate, 'authenticate must run first');
    assert.equal(handlers[3], mechanicSearchRateLimit, 'the rate limiter must come after auth/authorize/requireAdminPage');
    assert.equal(handlers[handlers.length - 2], validate, 'validate must run just before the controller');
    assert.equal(handlers[handlers.length - 1], listNearbyMechanics, 'the controller must be last');
    // authenticate + authorize + requireAdminPage + limiter + 4 validators + validate + controller
    assert.equal(handlers.length, 10);
  });

  test('is mounted under /api in app.js', () => {
    const appSource = fs.readFileSync(path.join(__dirname, '../../src/app.js'), 'utf8');
    assert.match(appSource, /const mechanicRoutes = require\('\.\/routes\/mechanic\.routes'\);/);
    assert.match(appSource, /app\.use\('\/api', mechanicRoutes\);/);
  });
});

// admin/staff were added so the admin dashboard's own Mechanics page could call this same
// endpoint — staff is further gated by requireAdminPage('mechanics') right after this layer
// (see the 'admin page gate' describe block below), so a staff role passing THIS layer alone
// does not yet mean a staff account can actually call the route.
const ALLOWED_ROLES = ['driver', 'admin', 'staff'];

describe('role authorization', () => {
  // The role check as actually wired into the route (second handler), not a fresh copy.
  const roleCheck = () => nearbyRoute().stack[1].handle;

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
      assert.equal(res.body.success, false);
      assert.equal(res.body.message, 'Access denied. Required role: driver or admin or staff');
    }
  });

  test('rejects an unauthenticated request with 401', async () => {
    const { passed, res } = await run(roleCheck(), mockReq(undefined));
    assert.equal(passed, false);
    assert.equal(res.statusCode, 401);
    assert.equal(res.body.success, false);
  });

  test('authenticate rejects a request without a bearer token before anything else runs', async () => {
    const { passed, res } = await run(authenticate, mockReq(undefined));
    assert.equal(passed, false);
    assert.equal(res.statusCode, 401);
    assert.deepEqual(res.body, { success: false, message: 'Access token required' });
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

  test('staff without the "mechanics" page permission is rejected with 403', async () => {
    const { passed, res } = await run(pageGate(), mockReq({ id: 'u-staff', role: 'staff', page_permissions: [] }));
    assert.equal(passed, false);
    assert.equal(res.statusCode, 403);
    assert.equal(res.body.success, false);
  });

  test('staff with the "mechanics" page permission is let through', async () => {
    const { passed } = await run(pageGate(), mockReq({ id: 'u-staff', role: 'staff', page_permissions: ['mechanics'] }));
    assert.equal(passed, true);
  });

  test('behaves the same as requireAdminPage("mechanics")', async () => {
    const reference = requireAdminPage('mechanics');
    for (const grants of [[], ['mechanics'], ['other_page']]) {
      const req = mockReq({ id: 'x', role: 'staff', page_permissions: grants });
      const wired = await run(pageGate(), { ...req });
      const expected = await run(reference, { ...req });
      assert.equal(wired.passed, expected.passed, JSON.stringify(grants));
    }
  });
});

describe('rate limiting', () => {
  test('allows 10 searches a minute per driver and rejects the 11th with 429', async () => {
    const driver = { id: 'rate-limit-driver-a', role: 'driver' };

    for (let i = 1; i <= 10; i += 1) {
      const { passed } = await run(mechanicSearchRateLimit, mockReq(driver));
      assert.equal(passed, true, `request ${i} should be allowed`);
    }

    const blocked = await run(mechanicSearchRateLimit, mockReq(driver));
    assert.equal(blocked.passed, false, 'the 11th request must be blocked');
    assert.equal(blocked.res.statusCode, 429);
    assert.deepEqual(blocked.res.body, {
      success: false,
      message: 'Too many mechanic searches, please try again shortly',
    });

    const stillBlocked = await run(mechanicSearchRateLimit, mockReq(driver));
    assert.equal(stillBlocked.passed, false);
    assert.equal(stillBlocked.res.statusCode, 429);
  });

  test('counts each driver separately, even from the same IP address', async () => {
    const first = { id: 'rate-limit-driver-b', role: 'driver' };
    const second = { id: 'rate-limit-driver-c', role: 'driver' };

    for (let i = 0; i < 10; i += 1) await run(mechanicSearchRateLimit, mockReq(first));
    assert.equal((await run(mechanicSearchRateLimit, mockReq(first))).passed, false);
    assert.equal((await run(mechanicSearchRateLimit, mockReq(second))).passed, true);
  });

  test('reports the limit in the standard RateLimit headers', async () => {
    const { passed, res } = await run(mechanicSearchRateLimit, mockReq({ id: 'rate-limit-driver-d', role: 'driver' }));
    assert.equal(passed, true);
    assert.equal(String(res.headers['ratelimit-limit']), '10');
    assert.equal(String(res.headers['ratelimit-remaining']), '9');
    assert.equal(res.headers['x-ratelimit-limit'], undefined, 'legacy headers are switched off');
  });
});
