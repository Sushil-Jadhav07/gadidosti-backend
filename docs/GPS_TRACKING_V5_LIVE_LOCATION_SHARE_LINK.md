# GPS Tracking v5 — Live-Location Share Link

Implements the spec handed over by the GPS app team on 2026-12-19 (vehicle Share sheet's "Live
location" option, which was hitting `Route POST /api/tracking/devices/:imei/share-link not
found`). Built exactly to that contract — same endpoints, same field names, same response shape.

---

## 1. Create a link (authenticated)

`POST /api/tracking/devices/:imei/share-link`

Body: `{ "valid_minutes": 120 }` — rejected with `422` outside 1–4320 (3 days).

**Access**: identical to `GET /api/tracking/devices/imei/:imei` — same live+cache fallback, same
`gps_owner` scoping (only devices explicitly granted to them via Device Access). Anything outside
that returns a plain `404 "Device not found"`, never a `403` that would confirm the device exists
on the fleet at all.

```json
{
  "success": true,
  "data": {
    "token": "6c6d538ed609be20d25b0015ad8e8da478cbb0093db820ae",
    "shareUrl": "https://gadidostclient.asynk.in/v/6c6d538ed609be20d25b0015ad8e8da478cbb0093db820ae",
    "expiresAt": "2026-12-19T18:53:29.567Z"
  }
}
```

A **fresh token is minted on every call** — this does not reuse an existing one the way the
booking tracking link does (`BookingModel.getOrCreateTrackingShareToken`). A device can have many
live-location links outstanding at once, each with its own independent expiry, which a
lazy-reuse-one-token model can't represent.

---

## 2. Read a link (public, no login)

`GET /api/track/device/:token`

Verified live, real response for a real device:
```json
{
  "success": true,
  "data": {
    "registration": "HR46H2596",
    "latitude": 22.645741666666666,
    "longitude": 79.51820666666667,
    "speed": 7.000002548,
    "course": 131,
    "status": "online",
    "address": "JGV9+VPR, Pipariya, Madhya Pradesh 487001, India",
    "lastUpdate": "2026-12-19T16:52:35.000000+0000",
    "expiresAt": "2026-12-19T18:53:29.567Z"
  }
}
```

Exactly the fields asked for — **no IMEI, SIM number, driver phone, or history**, confirmed by
reading the handler's own payload construction (it's built field-by-field from scratch, not by
trimming down the full internal device object, so there's no field to accidentally leave in).

An expired or unknown token both return the same `404 "Tracking link not found or expired"` —
verified both cases live (a garbage token, and a token manually expired in the database).

`registration` comes from the linked truck's registration when one exists
(`TruckModel.findByGpsImei`), falling back to the vendor's own tracker name otherwise — never the
IMEI itself.

**Rate limiting**: covered by the existing global limiter (`app.js`), not a bespoke one — it's
IP-keyed for unauthenticated requests exactly like the booking equivalent
(`GET /api/track/:token`), which has never had its own dedicated limiter either.

---

## 3. Web page

`/v/:token` on `gadidosti-client` — `PublicDeviceTracking.jsx`. Polls every 15s, live map via the
existing `MapView` component, a clear "This link has expired" state when the token is invalid or
past `expiresAt`. No login, no app chrome (Sidebar/TopBar), registered outside every
`ProtectedRoute`/`PublicRoute` — same placement as the booking tracking page's `/t/:token`, for
the same reason: whoever receives the link may not have, or need, an account at all.

---

## 4. Storage

```sql
CREATE TABLE gps_share_links (
  token         TEXT PRIMARY KEY,
  device_imei   TEXT NOT NULL,
  created_by    UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at    TIMESTAMPTZ DEFAULT NOW(),
  expires_at    TIMESTAMPTZ NOT NULL
);
```

An expired row is left in place rather than cleaned up — `findValidByToken` filters on
`expires_at > NOW()`, so an expired link is functionally identical to a nonexistent one to every
caller. No separate cleanup job exists; stale rows are just inert dead weight.

---

## 5. Verification

- `node --check` on every touched file; full test suite (249) green.
- Model-level test: token format, not-yet-expired lookup succeeds, manually-expired lookup
  returns `null`, two calls mint two distinct tokens (not a reused one).
- Live end-to-end against a real device and the real production server: create → public fetch →
  correct narrow payload; the `422` (out-of-range `valid_minutes`) and `404` (garbage token)
  paths, both confirmed live.
- Both `gadidosti-backend` and `gadidosti-client` builds clean; deployed and restarted in
  production; confirmed no errors in logs.
- Test link cleaned up from the database afterward.

---

## 6. Still open

- `gadidosti-client`'s own deploy pipeline wasn't confirmed as part of this round (unlike the
  admin dashboard, which is confirmed to auto-deploy from GitHub) — worth checking that `/v/:token`
  is actually reachable on the live site, not just built successfully locally.
