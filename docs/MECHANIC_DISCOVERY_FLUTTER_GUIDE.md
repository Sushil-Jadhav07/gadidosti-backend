# Mechanic Discovery — Flutter Integration Guide

How the GadiDost driver app finds repair workshops near the driver.

## What it does

The driver app sends the driver's current coordinates; the backend searches Google Maps for
repair businesses around that point and returns them nearest first. It is a live lookup:

- No active trip is needed.
- Nothing is saved — it does not create a breakdown incident or a mechanic request. The
  existing incident / mechanic dispatch flow under `/api/trips` is separate and unchanged.
- Results are **not verified by GadiDost**. Google has no "truck repair" category, so a result
  may be a car garage that does not take trucks.

## Endpoint

```
GET /api/mechanics/nearby
Authorization: Bearer <driver access token>
```

Only accounts with the `driver` role can call it.

### Query parameters

| Name | Required | Type | Rules |
|---|---|---|---|
| `latitude` | yes | number | -90 to 90 |
| `longitude` | yes | number | -180 to 180 |
| `radius_km` | no | number | 1 to 100. Default **50**. Decimals allowed. |
| `category` | no | string | One of the keys below. Default `truck_repair`. |

`radius_km` is never adjusted by the server. A value below 1 or above 100 is rejected with
HTTP 422, so the app should restrict its radius control to 1–100.

### Categories

Send the key, not the label. Free search text is not accepted.

| Key | Suggested label |
|---|---|
| `truck_repair` | Truck repair |
| `heavy_vehicle_repair` | Heavy vehicle mechanic |
| `diesel_engine_repair` | Diesel engine repair |
| `truck_tyre_repair` | Tyre repair |
| `roadside_assistance` | Breakdown / roadside assistance |

Each search covers one category. Changing the category is a new request.

## Example requests

Default search (50 km, truck repair):

```
GET /api/mechanics/nearby?latitude=21.1458&longitude=79.0882
```

75 km, tyre repair:

```
GET /api/mechanics/nearby?latitude=21.1458&longitude=79.0882&radius_km=75&category=truck_tyre_repair
```

Maximum radius:

```
GET /api/mechanics/nearby?latitude=21.1458&longitude=79.0882&radius_km=100
```

Rejected (above the maximum) — returns 422:

```
GET /api/mechanics/nearby?latitude=21.1458&longitude=79.0882&radius_km=150
```

## Success response — HTTP 200

```json
{
  "success": true,
  "message": "Nearby mechanics fetched",
  "data": {
    "center": { "latitude": 21.1458, "longitude": 79.0882 },
    "radiusKm": 50,
    "category": "truck_repair",
    "count": 2,
    "specializationVerified": false,
    "disclaimer": "Results come from Google Maps and are not verified by GadiDost. Confirm that the workshop services your vehicle before travelling.",
    "attribution": { "provider": "Google Maps", "required": true },
    "mechanics": [
      {
        "placeId": "ChIJxxxxxxxxxxxxxxxx",
        "name": "Example Truck Workshop",
        "address": "NH 44, Example Nagar, Nagpur, Maharashtra 440001, India",
        "latitude": 21.1630,
        "longitude": 79.0901,
        "distanceKm": 1.9,
        "phone": "000 0000 0000",
        "internationalPhone": "+91 00000 00000",
        "phoneAvailable": true,
        "rating": 4.4,
        "reviewCount": 128,
        "businessStatus": "OPERATIONAL",
        "openNow": true,
        "openingHours": ["Monday: 9:00 AM – 8:00 PM", "Tuesday: 9:00 AM – 8:00 PM"],
        "googlePrimaryType": "car_repair",
        "specializationVerified": false,
        "mapsUrl": "https://maps.google.com/?cid=0000000000",
        "directionsUrl": "https://www.google.com/maps/dir//...",
        "thirdPartyAttributions": []
      },
      {
        "placeId": "ChIJyyyyyyyyyyyyyyyy",
        "name": "Example Highway Garage",
        "address": "Wardha Road, Nagpur, Maharashtra, India",
        "latitude": 21.0712,
        "longitude": 79.0650,
        "distanceKm": 8.6,
        "phone": null,
        "internationalPhone": null,
        "phoneAvailable": false,
        "rating": null,
        "reviewCount": null,
        "businessStatus": "OPERATIONAL",
        "openNow": null,
        "openingHours": null,
        "googlePrimaryType": "car_repair",
        "specializationVerified": false,
        "mapsUrl": "https://maps.google.com/?cid=1111111111",
        "directionsUrl": null,
        "thirdPartyAttributions": []
      }
    ]
  }
}
```

### No results — also HTTP 200

```json
{
  "success": true,
  "message": "No mechanics found within 50 km",
  "data": { "center": { "latitude": 21.1458, "longitude": 79.0882 }, "radiusKm": 50, "category": "truck_repair",
            "count": 0, "specializationVerified": false, "disclaimer": "...",
            "attribution": { "provider": "Google Maps", "required": true }, "mechanics": [] }
}
```

Show an empty state and offer a wider radius or a different category.

## Mechanic fields

Every field is always present. "Nullable" fields are `null` when Google has no value — the
backend never fills in a guess.

| Field | Type | Nullable | Notes |
|---|---|---|---|
| `placeId` | string | no | Google place ID. Use it as the list key. |
| `name` | string | no | |
| `address` | string | yes | |
| `latitude`, `longitude` | number | no | |
| `distanceKm` | number | no | Straight-line distance from the coordinates you sent, 1 decimal. Not road distance. |
| `phone` | string | yes | The number to show: local format when Google has one, otherwise the international format. `null` only when Google has no number at all. |
| `internationalPhone` | string | yes | With country code — prefer this for the dialler when present. |
| `phoneAvailable` | bool | no | `true` exactly when `phone` is not `null`. |
| `rating` | number | yes | 1.0–5.0 |
| `reviewCount` | int | yes | |
| `businessStatus` | string | yes | `OPERATIONAL` or `CLOSED_TEMPORARILY`. Permanently closed places are removed by the server. |
| `openNow` | bool | yes | `null` means unknown, not closed. |
| `openingHours` | string[] | yes | One line per weekday, ready to display. |
| `googlePrimaryType` | string | yes | Google's own category, e.g. `car_repair`. Informational only. |
| `specializationVerified` | bool | no | Always `false`. |
| `mapsUrl` | string | yes | Opens the place in Google Maps. |
| `directionsUrl` | string | yes | Opens directions in Google Maps. |
| `thirdPartyAttributions` | `{provider, providerUri}`[] | no | Usually empty. If not, see "Display rules". |

Results are sorted nearest first. At most 20 are returned and there is no pagination — a
narrower radius or a different category is the way to see other results.

## Display rules

These are required, not optional polish.

1. **Google Maps attribution.** Wherever results are shown outside a Google map (a list, a
   card, a detail screen), show the text "Google Maps" or the Google Maps logo with them. The
   response carries `attribution.required = true` as a reminder. Do not restyle or translate
   the words "Google Maps".
2. **Third-party attributions.** If a mechanic's `thirdPartyAttributions` is not empty, show
   each `provider` (linked to `providerUri` when present) with that result.
3. **Disclaimer.** Show `data.disclaimer` on the results screen. Use the text from the response
   rather than a hardcoded copy.
4. **Unverified.** Do not show a "verified", "truck specialist" or similar badge.
   `specializationVerified` is always `false`.
5. **Ratings.** Label ratings as Google ratings, show them only when `rating` is not `null`,
   and do not mix them with any GadiDost rating.
6. **Do not store results.** Do not save names, addresses, phone numbers, ratings or opening
   hours to local storage, a local database or a cache that outlives the screen. Keep them in
   memory for the current session only and fetch again when the screen is reopened. Saving a
   `placeId` (for example a "recently viewed" list) is allowed.

## Handling missing values

| Situation | What to do |
|---|---|
| `phoneAvailable` is `false` | Hide or disable the Call button. Still show the result — offer "Open in Google Maps" / "Directions" instead. |
| `rating` is `null` | Show no rating. Not "0" and not "No rating yet" stars. |
| `openNow` is `null` | Show nothing, or "Hours not available". Do not show "Closed". |
| `openingHours` is `null` | Hide the hours section. |
| `businessStatus` is `CLOSED_TEMPORARILY` | Show a "Temporarily closed" label. |
| `directionsUrl` is `null` | Build directions from `latitude` / `longitude`, or fall back to `mapsUrl`. |
| `mapsUrl` is `null` | Open the map at `latitude` / `longitude`. |
| `address` is `null` | Show the distance only. |

To call: launch `tel:` with `internationalPhone`, falling back to `phone`.

## Errors

All errors use the standard envelope: `{ "success": false, "message": "..." }`. Validation
errors also include an `errors` array.

| HTTP | When | Message | App behaviour |
|---|---|---|---|
| 401 | Missing, invalid or expired token | `Access token required` / `Access token expired` / … | Usual token refresh / re-login flow. |
| 403 | Logged in but not a driver | `Access denied. Required role: driver` | Should not happen in the driver app; hide the feature for other roles. |
| 422 | Bad `latitude`, `longitude`, `radius_km` or `category` | `Validation failed` | A bug in the request — fix the input; do not retry as is. |
| 429 | More than 10 searches in a minute | `Too many mechanic searches, please try again shortly` | Tell the driver to wait; retry after the `RateLimit-Reset` header (seconds). |
| 503 | Search is switched off, or Google could not be reached | `Mechanic search is temporarily unavailable. Please try again.` | Show the message with a Retry button. Do not retry automatically in a loop. |

Example 422 body:

```json
{
  "success": false,
  "message": "Validation failed",
  "errors": [
    { "type": "field", "value": "150", "msg": "radius_km must be a number between 1 and 100", "path": "radius_km", "location": "query" }
  ]
}
```

## Rate limit

10 searches per minute per driver. Each search is a paid request to Google, so:

- Search when the screen opens and when the driver changes the radius or category or pulls to
  refresh — not on every map move or location tick.
- Debounce the radius slider; send the request when the driver lets go.
- Do not poll.

The response includes `RateLimit-Limit`, `RateLimit-Remaining` and `RateLimit-Reset` headers.

## Location

Send a fresh device location. If location permission is denied or no fix is available, ask
the driver to enable location instead of sending a stale or default position — the results
and distances are only as good as the coordinates sent.

## Backend availability

The feature is switched off by default on every environment and answers 503 until the backend
has been given a Google Places key. For app development against a local backend, setting
`PLACES_PROVIDER=fake` on that backend returns six made-up sample workshops around whatever
coordinates are sent (one without a phone, one without rating or hours, one temporarily
closed), which is enough to build and test every state of the screen.
