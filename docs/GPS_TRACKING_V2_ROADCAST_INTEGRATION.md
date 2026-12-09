# GPS Tracking — Roadcast "v2" Integration (Immobilize + Alerts enrichment)

Follow-up to `GPS_TRACKING_API_GUIDE.md` (the P1/P2/P3 homegrown poller/derivation build).
Roadcast sent a new integration guide (`Roadcast_GadiDost_GPS_Pull_API_Guide.pdf`, 9 Dec 2026)
revealing they've since built native Alerts/Immobilize/Trip/Playback/etc. endpoints on a
**separate, currently beta-only host**. This round wires up the two gaps that were genuinely
unsolvable before — everything else in that guide (Travel/Trip/Stoppage/Distance/Port/Playback)
is explicitly **not** touched; our own derivation already matches the vendor's own numbers.

---

## 1. Bug fixed first: `totalDistance` is meters, not km

`gpsPollSweep.js` and `tracking.controller.js` were storing/returning the vendor's
`totalDistance` field as-is, assuming it was already km (an open, documented uncertainty).
Confirmed against the new guide's own worked example for our account's IMEI
`869727073796771` — `totalDistance / 1000` and `daily_distance / 1000` match the guide's
documented `odometer`/`today_km` values almost exactly. Both now divide by 1000; all 100,975
existing `gps_position_history.odometer_km` rows were backfilled in production (were inflated
1000x since the poller went live in June).

---

## 2. What's new: two gaps closed

### Immobilize — real engine cut/release, previously always 501

`requestImmobilize` (`tracking.controller.js`) used to unconditionally log the request and
return `501` — no vendor command API existed. There was also **no admin UI at all** for it.
Both sides are now built:

- `BoltTrackingProvider.immobilize(imei, action)` / `.getImmobilizeHistory(imei)` call Roadcast's
  new `POST .../devices/{imei}/immobilize` and `GET .../devices/{imei}/immobilize/history`.
- `gps_immobilize_commands` gained a `vendor_command_id` column, so a still-`'sent'` row can be
  reconciled against the vendor's own history on next read (lazy, request-time — not a cron).
- Admin dashboard: `TrackingDetail.jsx` now has an Immobilize/Release button next to the
  Immobilized field, with a confirmation modal, showing the backend's real success/error message.

### Alerts — merges in types snapshot-diffing can never produce

`getAlerts` only ever produced `ignition_on/off`, `overspeed`, `power_cut`, `low_battery`, `sos`
— everything our own poller can detect by diffing consecutive snapshots. Roadcast's native
`/alerts` endpoint adds `geofence_in/out`, `harsh_braking`, `tamper`, `power_off/restored`,
`harsh_acceleration/cornering`, `crash`, `fatigue`, `door`, `parking`, `vibration` — types that
only exist in the vendor's own alert log. `mergeVendorAlerts()` calls it live for the same day
being requested, filters to just those vendor-only types, and merges them in. **Not persisted**
into `gps_alerts` — read-through only, since there's no dedup/watermark machinery needed for a
report-style endpoint that isn't frequently polled.

---

## 3. Safety gating — two separate switches, not one

Immobilize is a real engine-cut command; Alerts enrichment is read-only. They are **deliberately
gated on two different env vars** so enabling one can never silently arm the other:

| Env var | Controls | Default |
|---|---|---|
| `ROADCAST_V2_BASE_URL` | Alerts enrichment (and is required for Immobilize too) | unset — both off |
| `ROADCAST_V2_USERNAME` / `ROADCAST_V2_PASSWORD` | v2 auth — falls back to `BOLT_API_USERNAME`/`PASSWORD` if unset (guide: "same credentials as the existing /pull_api") | unset |
| `GPS_IMMOBILIZE_ENABLED` | Must be the literal string `'true'`, **in addition to** `ROADCAST_V2_BASE_URL` being set, for Immobilize to actually call the vendor | unset — stays the old 501 behavior |

**Current production state**: `ROADCAST_V2_BASE_URL` is set (Alerts enrichment is live).
`GPS_IMMOBILIZE_ENABLED` is **not** set — the Immobilize button exists and is reachable, but
every request still safely returns "not connected to the GPS vendor yet" until Roadcast
confirms the command is enabled for this account and it's explicitly turned on.

---

## 4. Verification done this round

- Confirmed `getAlerts`/`getImmobilizeHistory` live against the real beta host with real account
  data (same test truck, `HR46G8875`, used throughout Roadcast's own guide).
- Did **not** exercise the actual Immobilize POST (engine cut) — Roadcast hasn't confirmed it's
  enabled for this account, and the beta host isn't production-signed-off.
- `node --check` on every touched file; full test suite (249) green throughout; admin dashboard
  `npm run build` clean.
- Unconfigured-fallback behavior (env vars unset) verified byte-identical to pre-change behavior.

---

## 5. Still open

- **Immobilize**: waiting on Roadcast to confirm the command is enabled for the GadiDost account
  before setting `GPS_IMMOBILIZE_ENABLED=true` in production.
- **Production URL**: Roadcast said the production host is "shared separately when beta
  sign-off is done" — currently running against beta for both Alerts and (when enabled)
  Immobilize.
- **Door/Seatbelt port support**: needs Roadcast to be told our device models — an account-side
  action item, not code.
- Push notifications for the newly-merged vendor-only alert types are not wired up (the existing
  `gpsPollSweep.js` push path is untouched) — a natural follow-up, not done this round.
