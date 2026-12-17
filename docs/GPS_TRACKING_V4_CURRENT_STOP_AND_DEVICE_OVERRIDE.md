# GPS Tracking v4 — Current Stop Display, Admin Name/Phone Correction

Follow-up to `GPS_TRACKING_V3_VOLTAGE_ODOMETER_LOCATION.md`. Two requests this round: show where
a truck is currently stopped, and let admin correct a tracker's display name/phone when the
vendor's own value is wrong or inconsistently formatted.

---

## 1. Where to find it

**Live Tracking** (`/tracking`) → click into any device → detail page:

- **Current stop banner**: appears automatically, right under the header, whenever the vehicle
  is presently idle — "Stopped at `<address>` since `<time>`". Nothing to click; it's absent
  entirely while the vehicle is moving.
- **Name/phone correction**: a small **Edit** link next to the device name (the big heading at
  the top). Opens a dialog with Display Name and Phone Number fields, pre-filled with current
  values — fill in just the one you need to fix, leave the other blank.

**Trucks page** (`/trucks`) → Edit Truck (for any truck with a linked GPS device) → a new **GPS
Tracker** section near the top of the dialog, same two fields, same backend endpoint. Added here
specifically so whoever manages a truck's record doesn't have to separately go find it on Live
Tracking.

Both are admin/staff only.

---

## 2. Current stop — and a real bug found while building it

First attempt reused `findStops` (the same derivation Trip Report/Playback already use) — reuse
seemed right, since everything else in this codebase that needs "is this vehicle stopped" logic
goes through it. It came back empty for a truck that was visibly parked (`HR46H2596`, speed 0,
`vehicle_status: "Stop"`).

Root cause, confirmed by reading its own `gps_position_history` rows directly: once ignition is
off, the vendor can keep reporting the **exact same `deviceFixTime`** across many consecutive
polls — the GPS module sleeps instead of taking a fresh fix while parked. Several of our own
rows for this device ended up with an identical `recorded_at`. `findStops`'s duration math is a
delta between a run's first and last timestamp; against frozen, non-advancing timestamps that
collapses to ~0, which falls under its 2-minute minimum-stop-length cutoff, and the whole stop
gets silently discarded — a real, live vehicle sitting still at a real address, reported as "not
stopped."

Fixed by **not** depending on `findStops` for this at all. `getCurrentStopInfo`
(`tracking.controller.js`) instead walks backward from the latest reading while speed stays at
or below `IDLE_SPEED_KMPH_FOR_CURRENT_STOP` (5 km/h, matching the existing idle threshold), with
no minimum-duration cutoff — a vehicle that only just stopped still shows something. "Since" is
the earliest timestamp seen in that unbroken idle run. A frozen vendor timestamp can only ever
make the reported duration an **underestimate** now, never a dropped result entirely — verified
live: `HR46H2596` correctly returned a real address with `durationSec: 0` (honest — the frozen
fix time genuinely doesn't let us claim a specific non-zero duration, so it doesn't).

Deliberately **not** computed for the fleet list endpoint (`GET /api/tracking/devices`) — it's a
position-history query per device, too expensive to run for ~25+ devices on every 15s list poll.
Only the single-device endpoints (`.../devices/name/:name`, `.../devices/imei/:imei`) compute it,
via a new `includeCurrentStop` option on the shared `withLinkedTruck` helper.

Response shape (on the device object, only present when stopped):
```json
{
  "currentStop": {
    "address": "QQCG+2HX, Sampla, Haryana 124501, India",
    "lat": 28.770247, "lng": 76.776282,
    "since": "2026-12-17T05:38:20.000Z",
    "durationSec": 0
  }
}
```

---

## 3. Admin name/phone correction

New table `gps_device_overrides (device_imei PK, display_name, display_phone, set_by, set_at)` —
a plain text **replacement**, unlike the odometer correction's offset (there's nothing numeric to
add on top of a name). Either field can be set alone; the other is left untouched
(`COALESCE` on upsert), so correcting the name doesn't blow away a phone correction set earlier.

New endpoint: `PATCH /api/tracking/devices/:imei/override`, body `{ display_name, display_phone }`
(admin/staff only). Applied in `withLinkedTruck` — the override value wins outright over
whatever the vendor currently sends for `name`/`phone`, same way odometer's offset gets applied
on every read.

Gated on **either** the `tracking` or `trucks` admin-dashboard page permission (not just
`tracking`), specifically so a staff account that only has Trucks access isn't blocked from
using it there.

`device.nameOverridden` / `device.phoneOverridden` (booleans) are also on the device object, for
a UI that wants to show a small indicator that a value has been corrected.

---

## 4. Verification

- `node --check` on every touched file; full test suite (249) green.
- Model-level test (round-trip, partial update preserves the other field, re-upsert replaces
  rather than duplicating) before shipping.
- `getCurrentStopInfo` verified live against a real parked device before and after the
  `findStops`-dependency fix — confirmed the before-fix version genuinely returned `null` for a
  visibly parked truck, and the after-fix version returns a real address.
- Both admin dashboard changes (`TrackingDetail.jsx`, `Trucks.jsx`) build clean; `Trucks.jsx`'s
  `mapTruck` was also found to be silently dropping `gpsDeviceImei`/`gpsDeviceName` even though
  the backend already returned them — fixed as part of this round, since the new GPS Tracker
  section depends on it.
- Deployed and restarted in production; confirmed no errors in logs.
