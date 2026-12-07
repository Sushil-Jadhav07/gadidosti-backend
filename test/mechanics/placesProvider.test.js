const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const { getPlacesProvider } = require('../../src/providers/places');
const PlacesProvider = require('../../src/providers/places/PlacesProvider');
const GooglePlacesProvider = require('../../src/providers/places/GooglePlacesProvider');
const FakePlacesProvider = require('../../src/providers/places/FakePlacesProvider');
const { haversineKm } = require('../../src/utils/geo');

const { buildBoundingRectangle, buildRequestBody, FIELD_MASK, TEXT_SEARCH_URL, REQUEST_TIMEOUT_MS } = GooglePlacesProvider;

const ENV_KEYS = ['PLACES_PROVIDER', 'GOOGLE_PLACES_API_KEY', 'LOCATION_PROVIDER', 'GOOGLE_MAPS_API_KEY'];
const NAGPUR = { latitude: 21.1458, longitude: 79.0882 };

let savedEnv;
let savedFetch;
let fetchCalls;

// Every test starts with no Places configuration and a fetch that fails loudly, so nothing in
// this file can reach the network; tests that expect a request install their own stub.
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

const stubFetch = (respond) => {
  global.fetch = async (url, options) => {
    fetchCalls.push({ url, options });
    return respond(url, options);
  };
};

const jsonResponse = (status, body) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
  text: async () => JSON.stringify(body),
});

const search = (provider, overrides = {}) => provider.searchByText({
  query: 'truck repair workshop', ...NAGPUR, radiusKm: 50, maxResults: 20, ...overrides,
});

describe('places provider selection', () => {
  test('is disabled by default (PLACES_PROVIDER unset)', () => {
    assert.equal(getPlacesProvider(), null);
  });

  test('is disabled for an empty value, "disabled" and unknown values', () => {
    for (const value of ['', '   ', 'disabled', 'DISABLED', 'mapbox', 'true']) {
      process.env.PLACES_PROVIDER = value;
      assert.equal(getPlacesProvider(), null, `PLACES_PROVIDER=${JSON.stringify(value)}`);
    }
  });

  test('PLACES_PROVIDER=fake selects the fake provider', () => {
    process.env.PLACES_PROVIDER = 'fake';
    assert.ok(getPlacesProvider() instanceof FakePlacesProvider);
    process.env.PLACES_PROVIDER = ' Fake ';
    assert.ok(getPlacesProvider() instanceof FakePlacesProvider);
  });

  test('PLACES_PROVIDER=google with a key selects the Google provider', () => {
    process.env.PLACES_PROVIDER = 'google';
    process.env.GOOGLE_PLACES_API_KEY = 'test-key';
    const provider = getPlacesProvider();
    assert.ok(provider instanceof GooglePlacesProvider);
    assert.equal(provider.apiKey, 'test-key');
  });

  test('PLACES_PROVIDER=google without a key is disabled, not fake', () => {
    process.env.PLACES_PROVIDER = 'google';
    assert.equal(getPlacesProvider(), null);
    process.env.GOOGLE_PLACES_API_KEY = '   ';
    assert.equal(getPlacesProvider(), null);
  });

  test('never falls back to the location provider configuration', () => {
    process.env.LOCATION_PROVIDER = 'google';
    process.env.GOOGLE_MAPS_API_KEY = 'maps-test-key';
    assert.equal(getPlacesProvider(), null);

    process.env.PLACES_PROVIDER = 'google';
    assert.equal(getPlacesProvider(), null, 'GOOGLE_MAPS_API_KEY must not be used as the Places key');
  });

  test('the base provider is abstract', async () => {
    await assert.rejects(() => new PlacesProvider().searchByText({}), /not implemented/);
  });
});

describe('bounding rectangle', () => {
  test('encloses the whole 100 km circle', () => {
    const radiusKm = 100;
    const { low, high } = buildBoundingRectangle({ ...NAGPUR, radiusKm });

    assert.ok(low.latitude < NAGPUR.latitude && high.latitude > NAGPUR.latitude);
    assert.ok(low.longitude < NAGPUR.longitude && high.longitude > NAGPUR.longitude);

    // Each edge must be at least the radius away from the centre...
    const edges = [
      [high.latitude, NAGPUR.longitude], [low.latitude, NAGPUR.longitude],
      [NAGPUR.latitude, high.longitude], [NAGPUR.latitude, low.longitude],
    ];
    for (const [lat, lng] of edges) {
      const km = haversineKm(NAGPUR.latitude, NAGPUR.longitude, lat, lng);
      assert.ok(km >= radiusKm, `edge at ${km.toFixed(2)} km is inside the ${radiusKm} km circle`);
      // ...but not wastefully far (a rectangle that's far too big dilutes the 20 results).
      assert.ok(km <= radiusKm * 1.05, `edge at ${km.toFixed(2)} km is too far out`);
    }

    // ...and points on the circle in every direction must fall inside the rectangle.
    for (let bearing = 0; bearing < 360; bearing += 15) {
      const rad = (bearing * Math.PI) / 180;
      const lat = NAGPUR.latitude + ((radiusKm * 0.999) / 111.195) * Math.cos(rad);
      const lng = NAGPUR.longitude
        + ((radiusKm * 0.999) / (111.195 * Math.cos((NAGPUR.latitude * Math.PI) / 180))) * Math.sin(rad);
      assert.ok(lat >= low.latitude && lat <= high.latitude, `bearing ${bearing}: latitude outside rectangle`);
      assert.ok(lng >= low.longitude && lng <= high.longitude, `bearing ${bearing}: longitude outside rectangle`);
    }
  });

  test('is wider in longitude than latitude away from the equator and grows with the radius', () => {
    const small = buildBoundingRectangle({ ...NAGPUR, radiusKm: 1 });
    const large = buildBoundingRectangle({ ...NAGPUR, radiusKm: 100 });
    const latSpan = (r) => r.high.latitude - r.low.latitude;
    const lngSpan = (r) => r.high.longitude - r.low.longitude;

    assert.ok(lngSpan(large) > latSpan(large));
    assert.ok(Math.abs(latSpan(large) / latSpan(small) - 100) < 1e-6);
  });

  test('stays within valid coordinates near the poles and the antimeridian', () => {
    const rect = buildBoundingRectangle({ latitude: 89.9, longitude: 179.9, radiusKm: 100 });
    assert.ok(rect.high.latitude <= 90 && rect.low.latitude >= -90);
    assert.ok(rect.high.longitude <= 180 && rect.low.longitude >= -180);
    for (const v of [rect.low.latitude, rect.low.longitude, rect.high.latitude, rect.high.longitude]) {
      assert.ok(Number.isFinite(v));
    }
  });
});

describe('Google Text Search request', () => {
  test('sends one POST to the Text Search (New) endpoint with the required headers', async () => {
    stubFetch(() => jsonResponse(200, { places: [] }));
    await search(new GooglePlacesProvider({ apiKey: 'test-key' }));

    assert.equal(fetchCalls.length, 1);
    const { url, options } = fetchCalls[0];
    assert.equal(url, 'https://places.googleapis.com/v1/places:searchText');
    assert.equal(url, TEXT_SEARCH_URL);
    assert.equal(options.method, 'POST');
    assert.deepEqual(options.headers, {
      'Content-Type': 'application/json',
      'X-Goog-Api-Key': 'test-key',
      'X-Goog-FieldMask': FIELD_MASK,
    });
    assert.ok(!url.includes('test-key'), 'the key must travel in a header, not the URL');
    assert.ok(options.signal instanceof AbortSignal);
  });

  test('builds the approved request body', async () => {
    stubFetch(() => jsonResponse(200, { places: [] }));
    await search(new GooglePlacesProvider({ apiKey: 'test-key' }), { radiusKm: 100 });

    const body = JSON.parse(fetchCalls[0].options.body);
    assert.deepEqual(Object.keys(body).sort(), [
      'languageCode', 'locationRestriction', 'pageSize', 'rankPreference', 'regionCode', 'textQuery',
    ]);
    assert.equal(body.textQuery, 'truck repair workshop');
    assert.equal(body.pageSize, 20);
    assert.equal(body.rankPreference, 'DISTANCE');
    assert.equal(body.regionCode, 'IN');
    assert.equal(body.languageCode, 'en');
    assert.deepEqual(body.locationRestriction, { rectangle: buildBoundingRectangle({ ...NAGPUR, radiusKm: 100 }) });
    // A circle is only a bias and is capped at 50 km — it must not be what limits the search.
    assert.equal(body.locationBias, undefined);
    assert.equal(body.pageToken, undefined);
  });

  test('never asks for more than 20 results', () => {
    const base = { query: 'q', ...NAGPUR, radiusKm: 50 };
    assert.equal(buildRequestBody({ ...base, maxResults: 500 }).pageSize, 20);
    assert.equal(buildRequestBody({ ...base, maxResults: undefined }).pageSize, 20);
    assert.equal(buildRequestBody({ ...base, maxResults: 5 }).pageSize, 5);
    assert.equal(buildRequestBody({ ...base, maxResults: -3 }).pageSize, 1);
  });

  test('uses the verified field mask', () => {
    const fields = FIELD_MASK.split(',');
    assert.deepEqual(fields, [
      'places.id', 'places.displayName', 'places.formattedAddress', 'places.location',
      'places.businessStatus', 'places.primaryType', 'places.types', 'places.googleMapsUri',
      'places.googleMapsLinks', 'places.nationalPhoneNumber', 'places.internationalPhoneNumber',
      'places.rating', 'places.userRatingCount', 'places.currentOpeningHours',
      'places.regularOpeningHours', 'places.attributions',
    ]);
    assert.ok(!FIELD_MASK.includes('*'));
    assert.ok(!FIELD_MASK.includes(' '));
    // Fields that would move the request to a costlier tier or pull in content we don't show.
    for (const banned of ['reviews', 'photos', 'editorialSummary', 'nextPageToken']) {
      assert.ok(!FIELD_MASK.includes(banned), `${banned} must not be requested`);
    }
  });

  test('returns the places array untouched', async () => {
    const places = [{ id: 'a' }, { id: 'b' }];
    stubFetch(() => jsonResponse(200, { places }));
    assert.deepEqual(await search(new GooglePlacesProvider({ apiKey: 'test-key' })), places);
  });

  test('treats an empty or absent places list as no results', async () => {
    for (const body of [{}, { places: [] }, { places: null }, null]) {
      stubFetch(() => jsonResponse(200, body));
      assert.deepEqual(await search(new GooglePlacesProvider({ apiKey: 'test-key' })), []);
    }
  });

  test('makes no follow-up requests (no pagination, no Place Details)', async () => {
    stubFetch(() => jsonResponse(200, { places: [{ id: 'a' }], nextPageToken: 'more' }));
    await search(new GooglePlacesProvider({ apiKey: 'test-key' }));
    assert.equal(fetchCalls.length, 1);
  });
});

describe('Google Text Search failures', () => {
  test('throws on every non-2xx status without retrying', async () => {
    for (const status of [400, 401, 403, 404, 429, 500, 503]) {
      fetchCalls = [];
      stubFetch(() => jsonResponse(status, { error: { message: 'details that must not reach the driver' } }));
      await assert.rejects(
        () => search(new GooglePlacesProvider({ apiKey: 'test-key' })),
        (err) => {
          assert.equal(err.message, `Places search unavailable: HTTP ${status}`);
          return true;
        }
      );
      assert.equal(fetchCalls.length, 1, `HTTP ${status} must not be retried`);
    }
  });

  test('throws when the error body cannot be read', async () => {
    stubFetch(() => ({ ok: false, status: 500, text: async () => { throw new Error('stream closed'); } }));
    await assert.rejects(() => search(new GooglePlacesProvider({ apiKey: 'test-key' })), /HTTP 500/);
  });

  test('throws on a network error', async () => {
    stubFetch(() => { throw new Error('getaddrinfo ENOTFOUND'); });
    await assert.rejects(() => search(new GooglePlacesProvider({ apiKey: 'test-key' })), /Places search unavailable: getaddrinfo ENOTFOUND/);
  });

  test('throws when a 2xx body is not JSON', async () => {
    stubFetch(() => ({ ok: true, status: 200, json: async () => { throw new SyntaxError('Unexpected token <'); } }));
    await assert.rejects(() => search(new GooglePlacesProvider({ apiKey: 'test-key' })), /unreadable response/);
  });

  test('aborts and throws when Google does not answer within the timeout', async () => {
    let aborted = false;
    global.fetch = (url, options) => new Promise((resolve, reject) => {
      fetchCalls.push({ url, options });
      options.signal.addEventListener('abort', () => {
        aborted = true;
        const err = new Error('This operation was aborted');
        err.name = 'AbortError';
        reject(err);
      });
    });

    const started = Date.now();
    await assert.rejects(
      () => search(new GooglePlacesProvider({ apiKey: 'test-key', timeoutMs: 30 })),
      /Places search unavailable: timed out after 30ms/
    );
    assert.ok(aborted, 'the request must be aborted');
    assert.ok(Date.now() - started < 2000);
    assert.equal(fetchCalls.length, 1);
  });

  test('the production timeout is 8 seconds', () => {
    assert.equal(REQUEST_TIMEOUT_MS, 8000);
    assert.equal(new GooglePlacesProvider({ apiKey: 'test-key' }).timeoutMs, 8000);
  });

  test('refuses to call Google without a key', async () => {
    stubFetch(() => jsonResponse(200, { places: [] }));
    await assert.rejects(() => search(new GooglePlacesProvider()), /GOOGLE_PLACES_API_KEY is not configured/);
    assert.equal(fetchCalls.length, 0);
  });
});

describe('fake places provider', () => {
  test('returns Google-shaped sample places without any network call', async () => {
    const places = await search(new FakePlacesProvider());
    assert.ok(places.length > 0);
    for (const place of places) {
      assert.equal(typeof place.id, 'string');
      assert.equal(typeof place.displayName.text, 'string');
      assert.equal(typeof place.location.latitude, 'number');
      assert.equal(typeof place.location.longitude, 'number');
    }
    assert.ok(places.some((p) => !p.nationalPhoneNumber), 'needs a sample without a phone');
    assert.ok(places.some((p) => p.rating == null), 'needs a sample without a rating');
  });
});
