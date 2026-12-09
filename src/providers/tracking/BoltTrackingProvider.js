const logger = require('../../utils/logger');

// Third-party GPS tracker feed (Roadcast Tech Solutions' "Track PULL API" — see the vendor's
// PDF spec, v1.3). One fixed external vendor, not a swappable provider like payment/push/
// storage, so this skips the Fake+index.js indirection those use — there's nothing to swap it
// with. Endpoint is pullapi-**s1** (not s2) — this was the actual cause of the "User not found"
// error previously flagged for follow-up with Roadcast; the credentials were fine, the account
// just isn't provisioned on the s2 server.
const BASE_URL = 'https://pullapi-s1.track360.co.in/api/v1/auth/pull_api';
const REQUEST_TIMEOUT_MS = 8000;

// Roadcast's newer "v2" endpoints (Alerts, Immobilize — see
// Roadcast_GadiDost_GPS_Pull_API_Guide.pdf, 9 Dec 2026) live on a separate beta host, with HTTP
// Basic auth instead of query-string creds. No default: unset means these features stay in
// their current safe fallback behavior (see tracking.controller.js). Only set once Roadcast
// confirms beta/production access — and, for immobilize specifically, that it's enabled for
// this account. Credentials default to the same BOLT_API_* creds per the guide ("same
// credentials as the existing /pull_api"), overridable in case beta ever differs.
const V2_BASE_URL = process.env.ROADCAST_V2_BASE_URL || null;
const V2_USERNAME = process.env.ROADCAST_V2_USERNAME || process.env.BOLT_API_USERNAME;
const V2_PASSWORD = process.env.ROADCAST_V2_PASSWORD || process.env.BOLT_API_PASSWORD;

const getJsonV2 = async (path, { method = 'GET', body } = {}) => {
  const url = `${V2_BASE_URL}${path}`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method,
      signal: controller.signal,
      headers: {
        Accept: 'application/json',
        Authorization: 'Basic ' + Buffer.from(`${V2_USERNAME}:${V2_PASSWORD}`).toString('base64'),
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await res.json().catch(() => null);
    return { httpStatus: res.status, data };
  } finally {
    clearTimeout(timeout);
  }
};

// The vendor's single-device lookups (by name or IMEI) return `data` as a one-element array
// instead of a plain object — "all devices" doesn't have this quirk, only these two.
const unwrapSingleDevice = (data) => (Array.isArray(data) ? data[0] || null : data || null);

const getJson = async (params) => {
  const url = `${BASE_URL}?${new URLSearchParams({
    username: process.env.BOLT_API_USERNAME,
    password: process.env.BOLT_API_PASSWORD,
    ...params,
  })}`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(url, { signal: controller.signal, headers: { Accept: 'application/json' } });
    return await res.json();
  } finally {
    clearTimeout(timeout);
  }
};

class BoltTrackingProvider {
  constructor() {
    if (!process.env.BOLT_API_USERNAME || !process.env.BOLT_API_PASSWORD) {
      logger.warn('BoltTrackingProvider: BOLT_API_USERNAME/BOLT_API_PASSWORD not configured — every call will fail');
    }
  }

  // All devices on the account.
  async getAllDevices() {
    try {
      const data = await getJson({});
      if (data.status !== 'success') {
        logger.warn(`Bolt pull API (all devices) returned status=${data.status}: ${data.message}`);
        return null;
      }
      return data.data || [];
    } catch (err) {
      logger.error(`Bolt pull API (all devices) request failed: ${err.message}`);
      return null;
    }
  }

  // Single device, looked up by tracker name (e.g. "DL1AA1100").
  async getDeviceByName(name) {
    if (!name) return null;
    try {
      const data = await getJson({ name });
      if (data.status !== 'success') {
        logger.warn(`Bolt pull API (device by name "${name}") returned status=${data.status}: ${data.message}`);
        return null;
      }
      // The vendor wraps even a single-device lookup's result in an array — unwrapped here, once,
      // so every caller (tracking.controller.js's withLinkedTruck/cacheDevice/assertAllowed, all
      // of which read device.deviceImei directly) gets a plain object or null, never an array
      // with no .deviceImei of its own. Previously left wrapped and silently tolerated by callers
      // that just skipped caching/truck-linking on a falsy .deviceImei — until assertAllowed
      // (added for gps_owner's device-access scoping) started treating that same falsy read as
      // "not in the allowed set," 404ing a device a gps_owner genuinely had been granted.
      return unwrapSingleDevice(data.data);
    } catch (err) {
      logger.error(`Bolt pull API (device by name "${name}") request failed: ${err.message}`);
      return null;
    }
  }

  // Single device, looked up by vehicle IMEI.
  async getDeviceByImei(imei) {
    if (!imei) return null;
    try {
      const data = await getJson({ deviceImei: imei });
      if (data.status !== 'success') {
        logger.warn(`Bolt pull API (device by IMEI "${imei}") returned status=${data.status}: ${data.message}`);
        return null;
      }
      return unwrapSingleDevice(data.data);
    } catch (err) {
      logger.error(`Bolt pull API (device by IMEI "${imei}") request failed: ${err.message}`);
      return null;
    }
  }

  // Whether the v2 (Alerts/Immobilize) endpoints are configured at all — callers use this to
  // fall back to their current safe behavior (501 for immobilize, no merged alert types) rather
  // than attempting a call with no base URL.
  static v2Configured() {
    return !!V2_BASE_URL;
  }

  // Native alerts for one IST day, across one or more IMEIs — adds types our own poll-diffing
  // can never produce (geofence_in/out, harsh_braking, tamper, crash, etc). Returns null (not an
  // empty array) on any failure, so callers can tell "no alerts" from "couldn't ask."
  async getAlerts({ deviceImeis, date }) {
    if (!V2_BASE_URL) return null;
    try {
      const qs = new URLSearchParams({ date, deviceImei: deviceImeis.join(',') });
      const { httpStatus, data } = await getJsonV2(`/alerts?${qs}`);
      if (httpStatus !== 200 || data?.status !== 'success') {
        logger.warn(`Roadcast v2 alerts request failed: http=${httpStatus} status=${data?.status} message=${data?.message}`);
        return null;
      }
      return Array.isArray(data.data) ? data.data : [];
    } catch (err) {
      logger.error(`Roadcast v2 alerts request failed: ${err.message}`);
      return null;
    }
  }

  // Safety-critical: sends a real engine cut/release command. Returns a plain result object
  // (never throws for an expected vendor rejection) so the controller can map 403/409/502 to
  // clear messages instead of a generic 500 — the guide's own error messages "are written for
  // people."
  async immobilize(imei, action) {
    if (!V2_BASE_URL) {
      return { ok: false, httpStatus: 501, message: 'Roadcast v2 (Immobilize) is not configured.' };
    }
    try {
      const { httpStatus, data } = await getJsonV2(`/devices/${imei}/immobilize`, { method: 'POST', body: { action } });
      // Same {status, data, message} envelope as every other v2 endpoint (section 2 of the
      // guide) — the worked example in the guide just shows the inner `data` object, which has
      // its own unrelated "status" field (e.g. "sent"), not to be confused with the envelope's.
      if (httpStatus === 202 && data?.status === 'success') {
        return { ok: true, httpStatus, commandId: data.data?.command_id, immobilized: data.data?.immobilized };
      }
      return { ok: false, httpStatus, message: data?.message || 'Immobilize command failed.' };
    } catch (err) {
      logger.error(`Roadcast v2 immobilize request failed for ${imei}: ${err.message}`);
      return { ok: false, httpStatus: 502, message: 'Could not reach the GPS vendor.' };
    }
  }

  // Current vendor-side status of past immobilize commands for one device — used for lazy,
  // request-time reconciliation of our own still-'sent' rows (see
  // tracking.controller.js's getImmobilizeHistory), not a poller.
  async getImmobilizeHistory(imei) {
    if (!V2_BASE_URL) return null;
    try {
      const { httpStatus, data } = await getJsonV2(`/devices/${imei}/immobilize/history`);
      if (httpStatus !== 200 || data?.status !== 'success') {
        logger.warn(`Roadcast v2 immobilize history request failed: http=${httpStatus} status=${data?.status}`);
        return null;
      }
      return Array.isArray(data.data) ? data.data : [];
    } catch (err) {
      logger.error(`Roadcast v2 immobilize history request failed for ${imei}: ${err.message}`);
      return null;
    }
  }
}

module.exports = BoltTrackingProvider;
