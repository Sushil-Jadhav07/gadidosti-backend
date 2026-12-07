const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const { getPlacesProvider } = require('../../src/providers/places');
const GooglePlacesProvider = require('../../src/providers/places/GooglePlacesProvider');
const FakePlacesProvider = require('../../src/providers/places/FakePlacesProvider');
const { LOGISTICS_PLACE_FIELDS } = require('../../src/constants/logisticsCategories');
const logger = require('../../src/utils/logger');

const { buildRequestBody, buildFieldMask, buildBoundingRectangle, FIELD_MASK } = GooglePlacesProvider;

const ENV_KEYS = ['PLACES_PROVIDER', 'GOOGLE_PLACES_API_KEY', 'LOCATION_PROVIDER', 'GOOGLE_MAPS_API_KEY'];
const API_KEY = 'test-places-key-do-not-leak';
const NAGPUR = { latitude: 21.1458, longitude: 79.0882 };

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

const stubFetch = (respond) => {
  global.fetch = async (url, options) => {
    fetchCalls.push({ url, options, body: JSON.parse(options.body) });
    return respond(url, options);
  };
};

const citySearch = (provider, overrides = {}) => provider.searchByText({
  query: 'logistics companies in Nagpur', maxResults: 20, fields: LOGISTICS_PLACE_FIELDS, ...overrides,
});

describe('provider selection is shared with mechanic search', () => {
  test('disabled when unset, empty, "disabled" or unknown', () => {
    assert.equal(getPlacesProvider(), null);
    for (const value of ['', 'disabled', 'here', 'google-places']) {
      process.env.PLACES_PROVIDER = value;
      assert.equal(getPlacesProvider(), null, `PLACES_PROVIDER=${JSON.stringify(value)}`);
    }
  });

  test('fake, google with a key, and google without a key', () => {
    process.env.PLACES_PROVIDER = 'fake';
    assert.ok(getPlacesProvider() instanceof FakePlacesProvider);

    process.env.PLACES_PROVIDER = 'google';
    assert.equal(getPlacesProvider(), null, 'no key means disabled');

    process.env.GOOGLE_PLACES_API_KEY = API_KEY;
    assert.ok(getPlacesProvider() instanceof GooglePlacesProvider);
  });

  test('never borrows the Maps key', () => {
    process.env.PLACES_PROVIDER = 'google';
    process.env.GOOGLE_MAPS_API_KEY = 'maps-test-key';
    assert.equal(getPlacesProvider(), null);
  });
});

describe('request body without a search area (city search)', () => {
  test('has no location restriction and uses relevance ranking', () => {
    const body = buildRequestBody({ query: 'logistics companies in Nagpur', maxResults: 20 });
    assert.deepEqual(body, {
      textQuery: 'logistics companies in Nagpur',
      pageSize: 20,
      rankPreference: 'RELEVANCE',
      regionCode: 'IN',
      languageCode: 'en',
    });
  });

  test('an incomplete area is treated as no area, never as a partial rectangle', () => {
    for (const partial of [
      { latitude: 21.1 }, { latitude: 21.1, longitude: 79.0 }, { radiusKm: 50 },
      { latitude: NaN, longitude: 79.0, radiusKm: 50 }, { latitude: '21.1', longitude: '79.0', radiusKm: '50' },
    ]) {
      const body = buildRequestBody({ query: 'q', ...partial });
      assert.equal(body.locationRestriction, undefined, JSON.stringify(partial));
      assert.equal(body.rankPreference, 'RELEVANCE');
    }
  });

  test('with a full area the body is unchanged from mechanic search', () => {
    const body = buildRequestBody({ query: 'q', ...NAGPUR, radiusKm: 75, maxResults: 20 });
    assert.equal(body.rankPreference, 'DISTANCE');
    assert.deepEqual(body.locationRestriction, { rectangle: buildBoundingRectangle({ ...NAGPUR, radiusKm: 75 }) });
  });
});

describe('field mask', () => {
  test('defaults to the mechanic field mask when no fields are given', () => {
    assert.equal(buildFieldMask(), FIELD_MASK);
    assert.equal(buildFieldMask(undefined), FIELD_MASK);
    assert.ok(!FIELD_MASK.includes('websiteUri'), 'the mechanic request must not change');
  });

  test('builds the logistics field mask with the places. prefix', () => {
    assert.equal(
      buildFieldMask(LOGISTICS_PLACE_FIELDS),
      'places.id,places.displayName,places.formattedAddress,places.location,places.businessStatus,'
      + 'places.primaryType,places.types,places.googleMapsUri,places.nationalPhoneNumber,'
      + 'places.internationalPhoneNumber,places.websiteUri,places.rating,places.userRatingCount,'
      + 'places.currentOpeningHours,places.regularOpeningHours,places.attributions'
    );
  });

  test('refuses wildcards and malformed field lists', () => {
    for (const bad of [['*'], ['id', '*'], [], 'id', ['places.id'], ['id,reviews'], [42], ['id name']]) {
      assert.throws(() => buildFieldMask(bad), /invalid field list/, JSON.stringify(bad));
    }
  });

  test('a bad field list is rejected before any request is sent', async () => {
    stubFetch(() => ({ ok: true, status: 200, json: async () => ({ places: [] }) }));
    await assert.rejects(() => citySearch(new GooglePlacesProvider({ apiKey: API_KEY }), { fields: ['*'] }));
    assert.equal(fetchCalls.length, 0);
  });
});

describe('Google provider with a mocked key', () => {
  test('sends one POST with the key in a header and returns the places', async () => {
    const places = [{ id: 'a' }, { id: 'b' }];
    stubFetch(() => ({ ok: true, status: 200, json: async () => ({ places }) }));
    const result = await citySearch(new GooglePlacesProvider({ apiKey: API_KEY }));

    assert.deepEqual(result, places);
    assert.equal(fetchCalls.length, 1);
    const { url, options, body } = fetchCalls[0];
    assert.equal(url, 'https://places.googleapis.com/v1/places:searchText');
    assert.equal(options.method, 'POST');
    assert.equal(options.headers['X-Goog-Api-Key'], API_KEY);
    assert.ok(!url.includes(API_KEY));
    assert.ok(!options.body.includes(API_KEY));
    assert.equal(body.textQuery, 'logistics companies in Nagpur');
    assert.equal(body.locationRestriction, undefined);
  });

  test('malformed success bodies give an empty result, not a crash', async () => {
    for (const data of [{}, null, { places: null }, { places: 'none' }, { results: [{ id: 'x' }] }, []]) {
      stubFetch(() => ({ ok: true, status: 200, json: async () => data }));
      assert.deepEqual(await citySearch(new GooglePlacesProvider({ apiKey: API_KEY })), []);
    }
  });

  test('times out and aborts the request', async () => {
    let aborted = false;
    global.fetch = (url, options) => new Promise((resolve, reject) => {
      options.signal.addEventListener('abort', () => {
        aborted = true;
        const err = new Error('This operation was aborted');
        err.name = 'AbortError';
        reject(err);
      });
    });
    await assert.rejects(
      () => citySearch(new GooglePlacesProvider({ apiKey: API_KEY, timeoutMs: 30 })),
      /Places search unavailable: timed out after 30ms/
    );
    assert.ok(aborted);
    assert.equal(new GooglePlacesProvider({ apiKey: API_KEY }).timeoutMs, 8000, 'the real timeout stays 8 seconds');
  });

  test('a 2xx body that is not JSON is an error', async () => {
    stubFetch(() => ({ ok: true, status: 200, json: async () => { throw new SyntaxError('Unexpected token <'); } }));
    await assert.rejects(() => citySearch(new GooglePlacesProvider({ apiKey: API_KEY })), /unreadable response/);
  });
});

describe('Google error responses are not logged or passed on', () => {
  const errorBody = {
    error: {
      code: 429,
      message: `Quota exceeded for key ${API_KEY} on query "logistics companies in Nagpur"`,
      status: 'RESOURCE_EXHAUSTED',
      details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', metadata: { consumer: 'projects/1234567890' } }],
    },
  };

  test('throws a status-only error and logs only the status and Google status code', async () => {
    stubFetch(() => ({ ok: false, status: 429, json: async () => errorBody, text: async () => JSON.stringify(errorBody) }));
    await assert.rejects(
      () => citySearch(new GooglePlacesProvider({ apiKey: API_KEY })),
      (err) => {
        assert.equal(err.message, 'Places search unavailable: HTTP 429');
        return true;
      }
    );

    assert.equal(fetchCalls.length, 1, 'no retry');
    assert.deepEqual(logLines, ['Places Text Search returned HTTP 429 (RESOURCE_EXHAUSTED)']);
  });

  test('nothing from an unexpected error body reaches the log', async () => {
    const bodies = [
      { error: { status: `<script>${API_KEY}</script>`, message: 'secret detail' } },
      { error: { status: 'lowercase leak of secret detail' } },
      { error: 'secret detail' },
      'secret detail',
      null,
    ];
    for (const body of bodies) {
      logLines.length = 0;
      stubFetch(() => ({ ok: false, status: 500, json: async () => body, text: async () => JSON.stringify(body) }));
      await assert.rejects(() => citySearch(new GooglePlacesProvider({ apiKey: API_KEY })), /HTTP 500/);
      assert.deepEqual(logLines, ['Places Text Search returned HTTP 500']);
    }
  });

  test('an error body that cannot be read still gives a clean error', async () => {
    stubFetch(() => ({ ok: false, status: 502, json: async () => { throw new Error('stream closed'); } }));
    await assert.rejects(() => citySearch(new GooglePlacesProvider({ apiKey: API_KEY })), /HTTP 502/);
    assert.deepEqual(logLines, ['Places Text Search returned HTTP 502']);
  });
});

describe('fake provider logistics data', () => {
  const brokers = (params = {}) => new FakePlacesProvider().searchByText({ query: 'goods transport brokers', ...params });
  const companies = (params = {}) => new FakePlacesProvider().searchByText({ query: 'logistics companies in Pune', ...params });

  test('every logistics sample is labelled as test data and makes no network call', async () => {
    for (const places of [await brokers(), await companies(), await brokers(NAGPUR)]) {
      assert.ok(places.length > 0);
      for (const place of places) {
        assert.ok(place.displayName.text.startsWith('TEST DATA'));
        assert.ok(place.id.startsWith('fake-logistics-'));
        assert.ok(place.formattedAddress.startsWith('TEST DATA'));
      }
    }
  });

  test('broker and company searches return different lists that share one entry', async () => {
    const brokerIds = (await brokers()).map((p) => p.id);
    const companyIds = (await companies()).map((p) => p.id);
    assert.notDeepEqual(brokerIds, companyIds);
    assert.deepEqual(brokerIds.filter((id) => companyIds.includes(id)), ['fake-logistics-shared']);
  });

  test('works without coordinates (city search) and follows them when given', async () => {
    const withoutCoords = await brokers();
    for (const place of withoutCoords) assert.ok(Number.isFinite(place.location.latitude));

    const moved = await brokers({ latitude: 18.5204, longitude: 73.8567 });
    assert.equal(moved[0].location.longitude, 73.8567);
    assert.ok(moved[0].location.latitude > 18.5204);
  });

  test('mechanic queries still get the workshop samples', async () => {
    const queries = [
      'truck repair workshop', 'heavy vehicle mechanic', 'diesel engine repair', 'truck tyre repair',
      'truck breakdown roadside assistance',
    ];
    for (const query of queries) {
      const places = await new FakePlacesProvider().searchByText({ query, ...NAGPUR, radiusKm: 50 });
      assert.deepEqual(places.map((p) => p.id), [
        'fake-place-1', 'fake-place-2', 'fake-place-3', 'fake-place-4', 'fake-place-5', 'fake-place-6',
      ], query);
    }
  });
});
