# GPS Tracking v3 — Flutter (GPS Owner app) Guide

For the Flutter app developer. Three fields on the device object changed/were added this round —
this is the API contract, not the backend implementation. Written without access to the current
GPS Owner app source, so read it as "what the backend now sends" rather than anything app-side
that already exists.

Applies to every endpoint that returns a device object: `GET /api/tracking/devices`,
`GET /api/tracking/devices/name/{name}`, `GET /api/tracking/devices/imei/{imei}` — same device
shape from all three.

## 1. Prefer `address` over `latitude`/`longitude` for display

The device object has always carried raw `latitude`/`longitude` (from the GPS hardware) and an
`address` field (server-side reverse-geocoded, cached). Nothing new here, but worth calling out:
**if your screens are showing raw coordinates anywhere, switch to `address` instead.**

```json
{
  "latitude": "28.770392",
  "longitude": "76.776455",
  "address": "Sampla Bus Stand, HR, India"
}
```

- `address` can be `null` if the coordinates haven't been resolved yet — fall back to showing
  nothing or the coordinates only in that case, not an empty string.
- Keep using `latitude`/`longitude` for anything that actually needs coordinates (map pin
  placement, distance math) — `address` is for human-readable display only.

## 2. New field: `voltage`

```json
{ "voltage": 12.8 }
```

- A number (volts) when a real reading is available, `null` otherwise (no external power
  connected, or no reading from the device).
- This is the vehicle's actual electrical system voltage, not a 0–100 percentage — don't confuse
  it with `fuelPct` or `batteryLevel` (the raw vendor field also present on the device object,
  unrelated to this).
- No "Good/Low" judgment is provided — the fleet mixes different vehicle electrical systems (e.g.
  12V vs 24V), so there's no single safe threshold the backend can assert for every vehicle.
  Display the raw number; if you want a health indicator, that threshold needs to come from
  somewhere that knows each vehicle's actual system voltage, not a hardcoded one here.

## 3. `odometer` may now include an admin correction

`odometer` (km, lifetime) and `today_km` (km, since midnight IST) are unchanged in shape — still
plain numbers, same meaning as before. What's new: an admin can now correct `odometer` from the
dashboard when the GPS vendor's own reading is wrong (e.g. after a device swap). When that's
happened, the device object also carries:

```json
{ "odometer": 50000, "odometerOverridden": true }
```

- `odometerOverridden` is a plain boolean — `true` once an admin has corrected this device at
  least once, `false`/absent otherwise. Use it if you want to show a small "corrected" indicator
  next to the odometer value; otherwise it's safe to ignore and just use `odometer` as-is.
- `today_km` is **not** affected by this correction either way — it was already, and remains, an
  independent same-day distance figure.

## 4. Alerts: `power_cut` detection now actually works

If your app polls `GET /api/tracking/alerts`, note that the `power_cut` alert type was
effectively never firing before this round due to a backend bug in how external power was
detected — it's fixed now. No change to the alert shape or how you should already be handling
alert types; just know that `power_cut` alerts you may not have seen before can now show up for
real.
