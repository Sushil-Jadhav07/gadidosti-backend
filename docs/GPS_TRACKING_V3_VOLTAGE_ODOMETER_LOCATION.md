# GPS Tracking v3 — Voltage fix, Location display, Admin odometer correction

Follow-up to `GPS_TRACKING_V2_ROADCAST_INTEGRATION.md` (Immobilize + Alerts enrichment). Three
requests this round: show resolved location instead of raw coordinates, surface device voltage,
and let an admin correct a wrong odometer reading. The voltage request also surfaced a real,
previously-unknown bug.

---

## 1. Location instead of raw lat/lng

`TrackingDetail.jsx`'s "Distance & Location" field grid used to show raw `Latitude`/`Longitude`
rows pulled straight from the vendor payload. Replaced with the already-computed, reverse-
geocoded `address` field (the same one the Fleet Data card above it already shows) — nothing
backend-side needed, this data already existed.

---

## 2. Voltage — and a real bug found while building it

`external_power` is not a plain boolean despite the name. A live check against the real account
turned up actual values of `'0'` (no power), `0` (no power), and **`12.8`** (a real voltage
reading, present when external power is connected). The old helper —

```js
const toBool = (v) => v === true || v === 'true' || v === 1 || v === '1';
```

— only recognized literal `true`/`'true'`/`1`/`'1'` as "on." Any real voltage reading like `12.8`
evaluated as `false`. Practical effect: **`power_cut` alert detection has likely never worked
correctly** since the poller went live — a real voltage reading was indistinguishable from no
power at all.

Fixed in `gpsPollSweep.js`:

```js
const externalPowerIsOn = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n > 0 : toBool(v);
};
```

The same raw field's real numeric value is now also exposed as a clean `voltage` field via
`tracking.controller.js`'s `withLinkedTruck` (null when not a positive number — i.e. no power
connected or no reading), and shown as a "Voltage" tile in `TrackingDetail.jsx`'s Fleet Data
card (e.g. "12.8 V"). No health-status color-coding was added — the fleet likely mixes 12V/24V
electrical systems, and asserting a "Good/Low" threshold without knowing each vehicle's system
would be a confident guess, not a fact.

**Known gap**: historical `gps_position_history.external_power` rows recorded before this fix
are not backfillable — there's no way to reconstruct whether power was actually on from an
already-stored `false`. Only future polls are correct.

---

## 3. Admin odometer correction

New: `PATCH /api/tracking/devices/:imei/odometer` (admin/staff only), body `{ odometer_km }`.

Stored as an **offset**, not an absolute value — `gps_odometer_overrides(device_imei, offset_km,
set_by, set_at)`. On every read, `odometer = (vendor's current raw odometer) + offset`. This
matters: if it stored an absolute value instead, it would go stale the moment the vendor's own
reading advances by even one more km. An offset keeps the correction accurate indefinitely.

`today_km` is **deliberately left unaffected** — it's a same-day delta between two
`gps_position_history.odometer_km` readings, and a constant offset added to both ends of a delta
cancels out on its own; applying the offset there too would be a no-op at best, a bug magnet at
worst.

Admin dashboard: "Edit" link next to the Odometer tile in `TrackingDetail.jsx` opens a
confirmation modal to enter the real value. `device.odometerOverridden` (true once a correction
exists) is shown as a small `*` marker next to the value.

Verified the offset math with a throwaway script (round-trip, offset staying correct as the raw
reading climbs, upsert replacing rather than duplicating) before shipping.

---

## 4. Verification

- `node --check` on every touched file; full test suite (249) green.
- Migration (`gps_odometer_overrides` table) applied locally and in production; confirmed via
  `information_schema.tables`.
- Admin dashboard `npm run build` clean.
- Deployed and restarted in production; confirmed no errors in logs, and confirmed real GPS
  owner app traffic (`GET /api/tracking/alerts`) succeeding post-deploy.

---

## 5. Still open (unrelated to this round, carried over)

- `wa_status_delivered` WhatsApp template is still **PENDING** Meta review — not wired yet (see
  `trip.controller.js`'s `WHATSAPP_STATUS_TEMPLATES` comment).
- Immobilize still waits on Roadcast confirming it's enabled for the account
  (`GPS_IMMOBILIZE_ENABLED` unset in production).
