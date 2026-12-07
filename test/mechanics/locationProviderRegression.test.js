const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

// Mechanic discovery adds a second, separately configured Google integration. These tests pin
// the existing location provider's behaviour so the two can't start influencing each other.
const { getLocationProvider } = require('../../src/providers/location');
const FakeLocationProvider = require('../../src/providers/location/FakeLocationProvider');
const GoogleMapsLocationProvider = require('../../src/providers/location/GoogleMapsLocationProvider');

const ENV_KEYS = ['LOCATION_PROVIDER', 'GOOGLE_MAPS_API_KEY', 'PLACES_PROVIDER', 'GOOGLE_PLACES_API_KEY'];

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

// The provider is chosen from the environment on every call.
const loadLocationProvider = () => getLocationProvider();

describe('existing location provider selection', () => {
  test('uses the fake provider when nothing is configured', () => {
    assert.ok(loadLocationProvider() instanceof FakeLocationProvider);
  });

  test('LOCATION_PROVIDER=fake wins even when a Maps key is present', () => {
    process.env.LOCATION_PROVIDER = 'fake';
    process.env.GOOGLE_MAPS_API_KEY = 'maps-test-key';
    assert.ok(loadLocationProvider() instanceof FakeLocationProvider);
  });

  test('uses Google Maps when a Maps key is present', () => {
    process.env.GOOGLE_MAPS_API_KEY = 'maps-test-key';
    assert.ok(loadLocationProvider() instanceof GoogleMapsLocationProvider);
  });

  test('ignores the Places settings entirely', () => {
    process.env.PLACES_PROVIDER = 'google';
    process.env.GOOGLE_PLACES_API_KEY = 'places-test-key';
    assert.ok(loadLocationProvider() instanceof FakeLocationProvider, 'a Places key must not switch on Google Maps');

    process.env.PLACES_PROVIDER = 'disabled';
    process.env.GOOGLE_MAPS_API_KEY = 'maps-test-key';
    assert.ok(loadLocationProvider() instanceof GoogleMapsLocationProvider, 'disabling Places must not disable Maps');
  });
});

describe('existing fake location provider behaviour', () => {
  test('getDistance still returns the fixed fake estimate', async () => {
    const provider = loadLocationProvider();
    const result = await provider.getDistance({ from: 'Mumbai', to: 'Pune' });
    assert.deepEqual(result, { distanceKm: 150, durationMin: 180, durationInTrafficMin: 180 });
  });

  test('still exposes the same methods', () => {
    const provider = loadLocationProvider();
    for (const method of Object.getOwnPropertyNames(FakeLocationProvider.prototype).filter((m) => m !== 'constructor')) {
      assert.equal(typeof provider[method], 'function', method);
    }
    assert.equal(typeof provider.getDistance, 'function');
  });
});
