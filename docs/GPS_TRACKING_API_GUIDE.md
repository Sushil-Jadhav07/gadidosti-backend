# GPS Tracking — Backend API Guide (P1/P2/P3)

Everything built for the GPS owner app's "Remaining Backend APIs" spec: a real position
history/alerts store (there wasn't one), 6 new device fields, and the 16 endpoints the app
needs for Trip Report, Playback, Alerts, Travel Summary, Stoppage Report, Distance Report, Port
Report, Expiry, Announcements, Change Password, push registration, and Immobilize.

---

## 1. The core problem this solves

The GPS vendor (Roadcast, wrapped by `src/providers/tracking/BoltTrackingProvider.js`) is
**live-snapshot only** — `getAllDevices()`/`getDeviceByName()`/`getDeviceByImei()` all hit the
same Pull API endpoint and return a device's *current* reading. No history/trip/alert endpoint
on the vendor's side is called anywhere in this codebase. The only pre-existing local storage,
`tracking_last_known` (`src/models/trackingLastKnown.model.js`), is a single row per device,
**overwritten** on every poll — its own migration comment says explicitly: "not a history log."

So Trip Report, Playback, Stoppage Report, Travel Summary, and Alerts all had **no data to read
from** until this work — they needed an actual time series, built and owned by this app.

---

## 2. The poller — `src/cron/gpsPollSweep.js`

A `node-cron` job (same library every other cron in `src/cron/` already uses), running every
`GPS_POLL_INTERVAL_SEC` seconds (default 20, uses node-cron v3's optional seconds field:
`*/20 * * * * *`). Each tick:

1. Calls `provider.getAllDevices()` — one vendor call for every device, same as the admin
   dashboard's own `GET /api/tracking/devices` already does.
2. Inserts one row per device into `gps_position_history` (new table — see below). Also still
   upserts `tracking_last_known`, unchanged, so the existing cached-fallback behavior on
   `GET /api/tracking/devices*` keeps working exactly as before.
3. Diffs the new reading against an **in-memory** `Map<imei, lastReading>` (process-local — a
   restart just means one possible missed transition right after, not worth persisting
   separately) to detect:
   - `ignition_on` / `ignition_off`
   - `overspeed` — only on the crossing from ≤`GPS_OVERSPEED_LIMIT_KMPH` (default 80) into
     above it, not every tick while still speeding (avoids alert spam)
   - `power_cut` — `external_power` dropping
   - `low_battery` — `batteryLevel` crossing below `GPS_LOW_BATTERY_THRESHOLD` (default 20)
   - `sos` — the vendor's `alarm` field going from empty/`"null"` to a real value (semantics
     beyond that one sample value are unconfirmed)
4. Each detected transition is inserted into `gps_alerts` and fans out a push notification
   (`NotificationModel.create`, which already triggers real FCM delivery — see §9) to every
   `gps_owner` granted that device (`GpsOwnerDeviceModel.findOwnersForImei`, the reverse of the
   existing `findGrantedImeis`).

**Not derivable yet**: `harsh_braking`, `tamper`, `geofence_in`, `geofence_out`. A live check
against the real account found `harshAccelerationHistory`/`harshBrakingHistory` empty for every
device — nothing to source these from today.

### New tables

```sql
gps_position_history (device_imei, recorded_at, latitude, longitude, speed, course, ignition,
                       odometer_km, external_power, battery_level)
gps_alerts           (device_imei, type, occurred_at, latitude, longitude, value)
geocode_cache        (lat_rounded, lng_rounded, address)   -- see §4
```

**⚠️ Unit caveat**: `odometer_km` is populated directly from the vendor's `totalDistance`
field. A live sample returned values like `34094685.91`, too large to plausibly be km for a
truck's lifetime odometer — this might actually be **meters**, needing a `/1000`. Not yet
confirmed; check real odometer/today's-km numbers in the app once live, and if they look
~1000x too large, fix it in `gpsPollSweep.js`'s `odometerKm` line.

---

## 3. Shared derivation — `src/services/gpsTripDerivation.js`

One module, three functions, used everywhere a report needs trips/stops/aggregates so none of
them can quietly disagree about what counts as a "trip" or a "stop":

- **`findStops(positions)`** — walks a time-ordered position list once, returning every
  stationary interval (speed ≤ `IDLE_SPEED_KMPH`, default 5) lasting at least `MIN_STOP_SEC`
  (120s, "stops shorter than 2 minutes can be left out" per spec), each carrying the km/running
  time covered since the previous stop.
- **`deriveTripsAndStops(positions, alerts)`** — splits the list into trips at every stop ≥
  `DEFAULT_TRIP_BREAK_SEC` (10 min — the spec's own trip-break definition: "ignition on ... to
  the next stop longer than the trip-break threshold"), computing per-trip km/running/idle
  time/avg+max speed/overspeed count/alert count. Powers Trip Report and Playback.
- **`aggregatePositions(positions, from, to)`** — a flat whole-range summary (no trip
  segmentation): km, running/idle/stop/**inactive** seconds (inactive = whatever's left over
  against the *requested* range bounds, catching real signal gaps), start/end odometer and
  location. Powers Travel Summary and Distance Report.
- **`derivePortEvents(positions, field)`** — segments a boolean field (`ignition` or
  `external_power`) into on/off runs. Powers Port Report — **scoped to IGN and Power only**;
  `gps_position_history` doesn't capture AC/Door/Seatbelt/GPS at all (the vendor sample had no
  such fields), so those ports return no events, never fabricated ones.

---

## 4. Reverse geocoding — `src/services/addressCache.js`

`GoogleMapsLocationProvider.reverseGeocode({lat, lng})` already existed (unused, until now).
`getCachedAddress(lat, lng)` rounds to 3 decimal places (~111m grid, per the spec's own
suggestion) and checks `geocode_cache` before calling Google, to keep billing down for a truck
sitting in roughly the same spot across many polls. `FakeLocationProvider` got a matching stub
so dev/test runs never need a real key.

---

## 5. New device fields

Every `GET /api/tracking/devices*` response (`tracking.controller.js`'s `withLinkedTruck`) now
includes, alongside the raw vendor fields:

| Field | Source |
|---|---|
| `odometer` | vendor's `totalDistance` (unit unconfirmed — see §2) |
| `todayKm` | last − first `odometer_km` in `gps_position_history` since IST 00:00 |
| `fuelPct` | vendor's `fuel`/`soc`, only if numeric (empty on every device today — no fuel sensors fitted yet) |
| `address` | `getCachedAddress` |
| `driver` | `{ name, phone }` — via `TruckModel.findByGpsImei`'s extended join |
| `immobilized` | `true` only if the most recent `gps_immobilize_commands` row is `action='on'` + `status='confirmed'` — always `false` today, honestly, since nothing ever sets `confirmed` (§8) |

---

## 6. Endpoint reference

All under `/api/tracking/...` unless noted, `authenticate` + `authorize('admin','staff',
'gps_owner')` + `requireAdminPage('tracking')`, same gps_owner scoping as the existing
`GET /api/tracking/devices` (`getAllowedImeis`/`listAllowedImeis` in `tracking.controller.js`).
`from`/`to` are ISO-8601, default today 00:00 IST → now, capped at 31 days
(`parseDateRange`).

| Method & path | Returns |
|---|---|
| `GET /tracking/reports/trips?from=&to=` | One summary row per allowed vehicle (trip count, km, running/idle sec, overspeed/alert counts) |
| `GET /tracking/reports/trips/:imei?from=&to=` | One entry per derived trip for that vehicle |
| `GET /tracking/alerts?date=` | `gps_alerts` for one IST day, allowed devices only |
| `GET /tracking/devices/:imei/history?from=&to=&interval_sec=` | Playback — raw points (thinned to `interval_sec`) + stops/trips/km/alerts totals |
| `GET /tracking/reports/travel?from=&to=` | Travel Summary — one row per vehicle |
| `GET /tracking/reports/travel/:imei/days?from=&to=` | Travel Summary, one row per IST day |
| `GET /tracking/reports/stoppage?from=&to=` | Stoppage summary per vehicle |
| `GET /tracking/reports/stoppage/:imei?from=&to=` | Stop list (index 0 = range's own starting point) |
| `GET /tracking/reports/distance?from=&to=` | Total + per-day km per vehicle |
| `GET /tracking/reports/ports?date=` | IGN/Power on/off counts+durations per vehicle (see §3) |
| `GET /tracking/reports/ports/:imei?date=&port=IGN\|Power` | Each on/off interval with locations |
| `GET /tracking/expiry` | `{ imei, truckRegistration, expires_at, status }` — status computed from `trucks.gps_expiry_date` |
| `PATCH /admin/tracking/devices/:imei/expiry` (admin/staff) | Sets `expires_at` |
| `POST /tracking/devices/:imei/immobilize` (admin/staff) | **Always 501** — see §8 |
| `GET /tracking/devices/:imei/immobilize/history` | Every past attempt, always `status: 'failed'` today |
| `GET /api/announcements` (any role) | Newest-first notices |
| `POST /api/admin/announcements` (admin/staff) | `{ title, body }` |
| `DELETE /api/admin/announcements/:id` (admin/staff) | — |
| `POST /api/auth/change-password` | `{ old_password, new_password }` → `{ accessToken, refreshToken }` |
| `POST`/`DELETE /api/users/devices` | FCM registration, `{ fcm_token, platform }` — see §9 |

---

## 7. Travel Summary / Distance Report / Port Report specifics

- **Travel Summary** distinguishes `idle_sec` (speed ≤ idle threshold, **ignition on** — e.g.
  idling in traffic) from `stop_sec` (speed ≤ idle threshold, **ignition off** — parked), and
  `inactive_sec` (no signal / outside the data we have) — three genuinely different concepts,
  not the same number repeated.
- **Trip Report**'s per-trip `idle_sec`/`stop_sec` *are* the same value (`t.idleSec` for both) —
  `deriveTripsAndStops` has no separate "ignition off but not yet a trip-break" concept inside
  one trip, so there's nothing more precise to report there. Documented inline in the code.
- **Distance Report**'s per-day breakdown walks IST calendar days via `istDayRanges` —
  re-queries `gps_position_history` once per day in the range, so a 31-day query does 31 small
  range queries per vehicle, not one huge one.

---

## 8. Immobilize — deliberately not a working command, by design

`POST /tracking/devices/:imei/immobilize` cuts/restores the engine through the device relay,
per the spec. **No vendor command/relay API is integrated anywhere in this codebase** —
`BoltTrackingProvider` only ever calls Roadcast's read-only Pull API. Building a fake "success"
response here would be actively dangerous: someone could believe a truck's engine was cut when
it genuinely wasn't.

So every call:
1. Inserts a `gps_immobilize_commands` row with `status: 'failed'` and an explanatory `note`.
2. Returns **HTTP 501**, not 200 — `{ success: false, message: "Immobilize isn't connected to
   the GPS vendor yet — this truck's engine was NOT affected.", errors: { command_id, status,
   sent_at } }`.
3. Logs a warning server-side.

`GET .../immobilize/history` shows the real (failed) attempts. The device list's `immobilized`
field stays `false` throughout — correct, since nothing has ever actually immobilized anything.

**To make this real**: get Roadcast's command/relay API documentation, add a
`BoltTrackingProvider.immobilize(imei, action)` method calling it, and change
`requestImmobilize` in `tracking.controller.js` to call that instead of unconditionally writing
`status: 'failed'` — the schema and history endpoint need no changes.

---

## 9. Push notifications — already fully working, nothing new needed

`NotificationModel.create` → `sendPush` → `FirebasePushProvider` (`PUSH_PROVIDER=firebase`) is a
real, working FCM pipeline, used by every role already. `POST /api/users/devices` (+ `DELETE`)
is a thin alias in `user.routes.js` remapping the spec's `fcm_token` field to the existing
`POST /api/users/device-token`'s `token` field — same `DeviceTokenModel`, zero duplicated logic.

---

## 10. Change Password — two endpoints, on purpose

- `PATCH /api/users/change-password` (pre-existing) — `current_password`/`new_password`, no
  token refresh. Other apps already call this; untouched.
- `POST /api/auth/change-password` (new) — the GPS app's own exact contract
  (`old_password`/`new_password`), returns a fresh access/refresh token pair instead of
  force-logging-out other sessions (the simpler of the spec's two allowed behaviors —
  `sessions_valid_after` would also invalidate the very session making the request).

---

## 11. Admin dashboard

`gadidosti-admin-dashboard/src/pages/Tracking.jsx` (list) and `TrackingDetail.jsx` (detail) now
surface the new device fields from §5: a **Driver** and **Today's KM** column plus an
"Immobilized" tag on the list; a **Fleet Data** card (address, driver, immobilized, today's
distance, odometer, fuel level) on the detail page. No separate Trip Report / Alerts / Playback
admin screens exist yet — those endpoints are consumed by the GPS owner mobile app only, for
now.

---

## 12. Deployment

Migrations are appended to `src/config/migrate.js` (no separate `db/*.sql` files for this
batch) and run automatically on every `npm start`/server boot, same as every other migration in
this project. New env vars, all optional with defaults: `GPS_POLL_INTERVAL_SEC` (20),
`GPS_OVERSPEED_LIMIT_KMPH` (80), `GPS_LOW_BATTERY_THRESHOLD` (20).
