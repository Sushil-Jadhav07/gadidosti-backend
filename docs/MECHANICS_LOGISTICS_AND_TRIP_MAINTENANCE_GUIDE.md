# Mechanic Discovery, Logistics Discovery & Trip "Under Maintenance" — Reference

Three features, covered together because they share one underlying mechanism (a live Google
Places search) and one entry point (a driver's active trip):

1. **Mechanic Discovery** — find a repair workshop near a point. Driver-facing (standalone page
   + mid-trip modal) and now also admin/staff-facing (its own admin page).
2. **Logistics Discovery** — find goods-transport brokers / logistics companies. Was briefly
   broker-facing; now admin/staff-only.
3. **Trip "Under Maintenance"** — a driver-toggleable flag on an active trip, independent of the
   trip's real status, that notifies the client and every admin.

All endpoints are on the backend (`https://apigadidosti.asynk.in`). Every response is
`{ success, message, data }`.

---

## 1. Mechanic Discovery

### API

```
GET /api/mechanics/nearby?latitude=..&longitude=..&radius_km=..&category=..
Authorization: Bearer <token>
```

Allowed roles: **driver**, **admin**, **staff** (staff additionally needs the `mechanics` admin
page permission — see §4). Backed by Google Places Text Search (New); disabled (503) unless the
server has `PLACES_PROVIDER=google` + `GOOGLE_PLACES_API_KEY` set. Full parameter/response/error
reference, category list, display rules and rate limit (10/min per caller):
**`docs/MECHANIC_DISCOVERY_FLUTTER_GUIDE.md`** — unchanged by this doc except for the role list
above (that guide still says "driver only"; admin/staff were added afterward).

### Driver app (`gadidosti-broker-driver`)

- **Standalone page** — `src/pages/driver/Mechanics.jsx`, route `/driver/mechanics`. Category
  chips (Truck Repair / Heavy Vehicle / Diesel Engine / Tyre Repair / Roadside Assistance),
  radius buttons (10/25/50/100 km), gets a live GPS fix, lists results with distance/rating/
  open-now/call/directions. Reachable from the sidebar ("Nearby Mechanics") and a quick-action
  card on the Home dashboard.
- **Persistent map icon** — a floating "Find a Mechanic Nearby" icon over the trip map on
  `MyTrip.jsx`, available the whole time a trip is active, not just after reporting a breakdown.
  Opens the same `/driver/mechanics` page.
- **Breakdown flow entry points** — both pre-filter the results to `roadside_assistance`:
  - `ReportBreakdownSheet.jsx`'s "Find a Mechanic Near Me Now" button.
  - The breakdown-status banner shown once an incident is reported (`activeIncident.reason ===
    "breakdown"`), with a "Find a mechanic near me" link.
- **"Find Technician" modal** — `src/components/driver/FindTechnicianModal.jsx`, opened from the
  Under Maintenance row on `MyTrip.jsx` once the flag is on (see §3). Same radius/category search
  as the standalone page (defaults to `roadside_assistance`, 25 km) rendered inline as a modal so
  the driver doesn't leave the trip view, plus a second tab — **Enter Manually** — for a
  technician the driver already knows: name + 10-digit phone, with a direct `tel:` call button.
  This tab never calls the backend at all; it's just a quick-dial shortcut.

### Admin dashboard (`gadidosti-admin-dashboard`)

- **Page** — `src/pages/Mechanics.jsx`, route `/mechanics`, sidebar "Mechanics" (Operations
  section). Admin works from a desk, not a moving vehicle, so the search center comes from an
  address typed into `PlacesAutocompleteInput` (the app's own custom-styled autocomplete,
  `src/components/PlacesAutocompleteInput.jsx`) instead of device GPS. Same category chips and
  radius buttons as the driver page, results paginated 10 at a time (shared `Pagination` export
  from this same file, reused by Logistics Discovery below).
- Gated by the `mechanics` admin page permission — granted like any other staff page permission
  (Users → the account → Page Access). Admin itself always has it; staff needs it explicitly
  granted.

---

## 2. Logistics Discovery

### API

```
GET /api/logistics/nearby?city=..                                   (city mode)
GET /api/logistics/nearby?latitude=..&longitude=..&radius_km=..      (location mode)
  &category=goods_transport_broker|logistics_company                (optional, both if omitted)
Authorization: Bearer <token>
```

Exactly one mode — `city`, or `latitude`+`longitude` — must be used; mixing them or supplying
neither is a 422. City results keep Google's own relevance order and have no distance; location
results are limited to `radius_km` (1–100, default 50) and sorted nearest first. Omitting
`category` searches both and merges/dedupes the results (a place found by both categories keeps
every category it matched in `matchedCategories`, with `category` set to whichever ranked it
higher). Same disclaimer/attribution/rate-limit (10/min) conventions as Mechanic Discovery;
`categoryVerified` is always `false` — a text match is a suggestion, not a verified business type.

Allowed roles: **driver**, **admin**, **staff** (staff needs the `logistics_discovery` admin page
permission). **Not broker** — an earlier version briefly opened this to broker for a
broker-side page; that page was removed in favor of the admin-only one below, so the backend role
list was changed back.

### Admin dashboard only

- **Page** — `src/pages/LogisticsDiscovery.jsx`, route `/logistics-discovery`, sidebar
  "Logistics Discovery" (Operations section), gated by the `logistics_discovery` page permission.
- **By City** / **Near Address** toggle — city mode is a plain text input (e.g. "Nagpur");
  location mode reuses the same `PlacesAutocompleteInput` as the Mechanics page, fixed at 50 km.
- **Category** — a themed dropdown (`CategorySelect`, defined in this file) offering Both /
  Goods Transport Brokers / Logistics Companies.
- Results are goods-transport businesses found on Google — **not** GadiDost's own broker
  accounts, and say nothing about available loads. Paginated the same way as Mechanics.

There is currently no driver- or broker-facing UI for this endpoint at all; only admin/staff can
reach it.

---

## 3. Trip "Under Maintenance"

A driver-toggleable overlay flag on an **active** trip (`confirmed` / `en_route_pickup` /
`picked_up` / `in_transit`) — deliberately **not** a new value in the trip status flow. Turning
it on never advances or changes `trips.status`; turning it back off just clears the flag, so the
trip's real status (never touched) is what shows again. There is no "previous status" to restore
because nothing about the real status ever changed.

### API

```
PATCH /api/trips/:id/maintenance
Authorization: Bearer <driver's token>
{ "under_maintenance": true }
```

- Driver-only, and only the trip's own driver (`trip.driver_id !== req.user.id` → 403).
- 409 if the trip isn't in one of the active statuses above.
- On success, sets `trips.under_maintenance` + `trips.maintenance_since` (cleared back to
  `NULL` when toggled off), then:
  - **Turning ON**: notifies the client (`NotificationModel`, type `maintenance`) and **every
    admin** (`UserModel.findAll({ role: 'admin' })`, one notification each, including the
    driver's phone number in the message text for easy contact).
  - **Turning OFF**: notifies the client only ("back on the way") — admins don't get a second
    alert for the all-clear.
  - Every notification is in-app **and** push automatically (`NotificationModel.create`'s own
    fire-and-forget push, same as any other notification in this app).
  - Emits the existing `trip-status-updated` Socket.IO event (to the client's and every admin's
    socket room) with the trip's full `projectTrip` payload — **no new event name** was needed;
    `underMaintenance`/`maintenanceSince` just ride along on the same payload every other live
    trip update already uses.
- The flag is also surfaced on `GET /api/bookings/:id`'s `underMaintenance`/`maintenanceSince`
  fields (`projectBooking`) and on the tracking poll (`GET /api/bookings/:id/track`'s
  `buildTrackingPayload`) — both admin's booking detail and the client's tracking screen read it
  from there, not from a separate call.

### Driver app

On `MyTrip.jsx`, always visible on an active trip (not gated behind having reported an incident
first) — a row showing:
- A **Wrench** icon + "Under Maintenance" label, amber/orange when on.
- A status line: "Let the client and admin know your truck needs attention" when off, or "On
  since HH:MM · client & admin notified" when on.
- A **Find Technician** button, shown only while the flag is on — opens `FindTechnicianModal`
  (§1).
- The toggle switch itself:
  - **Turning ON** opens a `ConfirmDialog` first ("The client and your admin will both be
    notified right away...") — the one state change in this flow that warrants a confirm, since
    it fans out to multiple people.
  - **Turning OFF** needs no confirm — it only clears the flag, nothing destructive to walk back.
- A small "Under Maintenance" pill also appears in the trip's status-badge row whenever the flag
  is on, next to the existing "Breakdown Reported"/"Issue Reported" pills (a different, unrelated
  signal — see below).

**Not the same thing as reporting an incident/breakdown.** `trip_incidents` (reason=
`'breakdown'`, reported via `ReportBreakdownSheet`) is the broker-arranged-mechanic-dispatch flow
that already existed; "Under Maintenance" is a separate, simpler self-service flag with its own
notification fan-out. A trip can have either, both, or neither active at once — they're shown as
two independent pills/banners, not merged.

### Client app (`gadidosti-client`)

`TrackShipment.jsx`'s live tracking card shows an orange "Shipment Under Maintenance" banner
("Your driver has marked this shipment under maintenance since HH:MM. We'll update you once it's
back on the way.") whenever the active booking's `underMaintenance` is true — updates instantly
over the existing `trip-status-updated` socket listener, no polling needed. The notification
itself (type `maintenance`) was added to `src/lib/notificationMeta.js`
(Wrench icon, "operations" tab — same treatment as `incident`) and
`src/lib/notificationRoutes.js` (deep-links to `/bookings/:bookingId`).

### Admin dashboard

- `ViewBooking.jsx` shows an orange "Under Maintenance" banner right under the deleted-booking
  badge (before the status timeline) when `booking.underMaintenance` is true, including the
  `maintenanceSince` timestamp and a **Call Driver** button (`tel:` link using
  `booking.driverPhone`). Updates automatically via the page's existing
  `trip-status-updated` → silent-refetch socket handler — no new socket wiring needed.
- `NotificationBell.jsx` — clicking any notification that carries a `meta.booking_id` (the new
  maintenance alert, plus booking leads/incidents that already had one) now navigates to
  `/bookings/:id` instead of only marking it read.

### Full flow, start to finish

| # | Actor | Action | API |
|---|---|---|---|
| 1 | Driver | Taps the toggle on an active trip | (confirm dialog shown) |
| 2 | Driver | Confirms | `PATCH /api/trips/:id/maintenance { under_maintenance: true }` |
| 3 | Backend | Sets the flag, notifies client + every admin, emits the live update | — |
| 4 | Client | Sees the orange banner on Track Shipment instantly + gets a push notification | — |
| 5 | Admin | Sees the banner + Call Driver button on that booking's detail page + gets a notification that deep-links there | — |
| 6 | Driver | Optionally taps **Find Technician** to search/call a nearby workshop | `GET /api/mechanics/nearby` |
| 7 | Driver | Taps the toggle off (no confirm needed) | `PATCH /api/trips/:id/maintenance { under_maintenance: false }` |
| 8 | Backend | Clears the flag, notifies the client only, emits the live update | — |
| 9 | Everyone | Banners disappear; the trip's real status (never touched) is what's shown | — |

---

## 4. Page permissions reference (admin dashboard)

Two new keys, same pattern as every other staff-gated page (`monthly_hiring`, `enquiries`, etc.):

| Key | Page | Admin | Staff |
|---|---|---|---|
| `mechanics` | Mechanics (`/mechanics`) | Always allowed | Needs it granted (Users → account → Page Access) |
| `logistics_discovery` | Logistics Discovery (`/logistics-discovery`) | Always allowed | Needs it granted |

Both are enforced on the backend too (`requireAdminPage('mechanics')` /
`requireAdminPage('logistics_discovery')` on the respective routes), not just hidden in the UI —
a staff token without the grant gets a real 403 if it calls either endpoint directly.
