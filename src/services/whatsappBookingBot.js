const { getWhatsappProvider } = require('../providers/whatsapp');
const { getLocationProvider } = require('../providers/location');
const WhatsappConversationModel = require('../models/whatsappConversation.model');
const UserModel = require('../models/user.model');
const BookingModel = require('../models/booking.model');
const TripModel = require('../models/trip.model');
const PricingModel = require('../models/pricing.model');
const NotificationModel = require('../models/notification.model');
// One-way only: this file depends on trip.controller.js, never the reverse — trip.controller.js/
// driverRequest.controller.js talk to getWhatsappProvider() directly instead of through here, so
// there's no require cycle.
const { applyPodVerified, applyPodRejected } = require('../controllers/trip.controller');
const logger = require('../utils/logger');

// Lets a customer whose pincode isn't on the admin's geofence whitelist still request a truck —
// by chatting with the WhatsApp number instead of the app, which blocks them outright
// (booking.controller.js's checkGeofence, 422 PINCODE_NOT_SERVICEABLE). Deliberately bypasses
// two guardrails that exist everywhere else in this app, on purpose, for this one path only:
//   - No KYC — a WhatsApp chat can't realistically run the DigiLocker flow inline. The resulting
//     booking is tagged source='whatsapp' so admin knows this one skipped it.
//   - No automatic driver-matching — the booking is just created `status: 'pending'` and left
//     for admin to manually price and assign (same Assign Bookings queue every other
//     not-yet-matched booking already lands in; see AssignBookings.jsx).
// Conversation state lives in `whatsapp_conversations` (one row per phone) since each webhook
// delivery is its own stateless HTTP request — see whatsappConversation.model.js.
//
// Also doubles as the destination for the WhatsApp Business "Icebreakers"/"Commands" shortcuts
// configured in Meta Business Manager (Book a truck / Get a price estimate / Track my shipment /
// Talk to support) — tapping one just sends its label text as a normal message, so detectIntent()
// below is how those are routed; there's no separate API for them.

// A curated subset of src/constants/truckTypes.js's TRUCK_TYPES — enough range for a manual
// lead, short enough to stay well under WhatsApp's 10-row list cap.
const TRUCK_OPTIONS = [
  { value: '3_wheeler', label: '3 Wheeler', capacity: '500 kg' },
  { value: 'tata_ace', label: 'Tata Ace', capacity: '750 kg' },
  { value: 'pickup_8ft', label: 'Pickup 8ft', capacity: '1 Ton' },
  { value: '14ft', label: '14ft Truck', capacity: '3.7 Ton' },
  { value: '17ft', label: '17ft Truck', capacity: '4.5 Ton' },
  { value: '19ft', label: '19ft Truck', capacity: '6 Ton' },
  { value: '22ft', label: '22ft Truck', capacity: '7 Ton' },
];
const TRUCK_LABEL = Object.fromEntries(TRUCK_OPTIONS.map((t) => [t.value, t.label]));

// A quick-pick list for the common cases — "Other" drops into one follow-up free-text question
// rather than forcing every possible good into this list.
const MATERIAL_OPTIONS = [
  { value: 'general_goods', label: 'General Goods', description: 'Household items, boxes, etc.' },
  { value: 'construction', label: 'Construction Material', description: 'Cement, sand, bricks, steel' },
  { value: 'agricultural', label: 'Agricultural Produce', description: 'Grains, vegetables, fruits' },
  { value: 'industrial', label: 'Industrial Equipment', description: 'Machinery, tools' },
  { value: 'furniture', label: 'Furniture' },
  { value: 'electronics', label: 'Electronics / Appliances' },
  { value: 'other', label: 'Other', description: "Tell us what it is" },
];
const MATERIAL_LABEL = Object.fromEntries(MATERIAL_OPTIONS.map((m) => [m.value, m.label]));

// Friendlier than the raw booking_status enum value for a customer reading it in chat.
const STATUS_LABELS = {
  pending: 'Pending — awaiting admin assignment',
  confirmed: 'Confirmed',
  assigned: 'Driver Assigned',
  en_route_pickup: 'Driver En Route to Pickup',
  picked_up: 'Picked Up',
  in_transit: 'In Transit',
  delivered: 'Delivered',
  completed: 'Completed',
  cancelled: 'Cancelled',
  no_broker_available: 'No Driver Available Yet',
};

// Friendlier than the raw payment_status enum value — used by "Track my shipment"'s richer
// booking-details reply, folding "what's my status" and "what are my booking details" into one
// answer rather than a separate menu item for each.
const PAYMENT_STATUS_LABELS = {
  paid: 'Paid',
  pending: 'Payment Pending',
  partial: 'Partially Paid',
  to_be_billed: 'To Be Billed',
  billed: 'Billed',
  refunded: 'Refunded',
};

// Shared pickup/drop prompt text — same question shape either way, just the label swapped.
function askLocationText(which) {
  const label = which === 'pickup' ? 'pickup location' : 'drop location';
  return `📍 What's your *${label}*? Type the address, or tap the 📎 attachment icon and choose *Location* to share it directly.`;
}
const ASK_DROP = askLocationText('drop');

const GREETING =
  "👋 Hi! It looks like we don't have automatic booking set up for your area yet, but we can " +
  'still arrange a truck for you manually.\n\n' +
  "Let's get a few details.\n\n" + askLocationText('pickup');
const RESTART_PROMPT = "Let's start again.\n\n" + askLocationText('pickup');
const QUOTE_GREETING = "💰 Let's get you a price estimate.\n\n" + askLocationText('pickup');
const ASK_TRUCK_BODY = '🚛 Which truck size do you need?';
const ASK_TRUCK_BUTTON = 'Select Truck';
const ASK_MATERIAL_BODY = '📦 What goods will you be transporting?';
const ASK_MATERIAL_BUTTON = 'Select Goods';
const ASK_MATERIAL_OTHER = 'Please tell us what the goods are.';
const ASK_NAME = '🙋 What name should we book this under?';
const ASK_EMAIL = '📧 What\'s your email address? (optional — reply "skip" if you\'d rather not share one)';
const ASK_PHONE = '📞 What\'s the best phone number to reach you on for this booking? Reply "same" to use this WhatsApp number.';
const UNRECOGNIZED_REPLY = "Sorry, I didn't catch that — please reply with text, or share a location using the 📎 attachment icon.";
const NO_BOOKING_FOUND = "You don't have any bookings with us yet. Want to book a truck? Just say \"Book a truck\".";

const provider = () => getWhatsappProvider();

// Very small keyword router for the four WhatsApp Icebreakers/Commands configured in Meta
// Business Manager — these just send their label text as a plain message, so this is the only
// place that text is ever interpreted. A generic/unrecognized first message (a plain "Hi",
// anything that doesn't match a keyword) returns 'menu' — rather than silently assuming
// 'book' and launching straight into the pickup question — so the customer picks explicitly
// from a list of the same 4 options instead.
const detectIntent = (text) => {
  const t = (text || '').toLowerCase();
  if (t.includes('track')) return 'track';
  if (t.includes('support') || t.includes('help')) return 'support';
  if (t.includes('price') || t.includes('estimate') || t.includes('quote')) return 'quote';
  if (t.includes('book')) return 'book';
  return 'menu';
};

const MENU_BODY = "👋 Hi! Welcome to GadiDost. What would you like to do?";
const MENU_BUTTON = 'Choose an option';
const MENU_ROWS = [
  { id: 'menu_book', title: '📦 Book a truck' },
  { id: 'menu_quote', title: '💰 Get a price estimate' },
  { id: 'menu_track', title: '📍 Track my shipment' },
  { id: 'menu_support', title: '🤙 Talk to support' },
];

// Reads whatever a WhatsApp message actually carries — free text, a tap on a button/list reply,
// or a shared location pin — as one normalized shape. null for anything else this bot doesn't
// handle (image, audio, document, etc.), so the caller can fall back to a nudge instead of
// silently losing the customer's turn.
const readIncoming = (message) => {
  if (message.type === 'text' && message.text?.body) {
    return { kind: 'text', value: message.text.body.trim() };
  }
  if (message.type === 'interactive') {
    const reply = message.interactive?.button_reply || message.interactive?.list_reply;
    if (reply?.id) return { kind: 'reply', id: reply.id, title: reply.title };
  }
  if (message.type === 'location' && message.location) {
    const { latitude, longitude, name, address } = message.location;
    // A live/current-location share often has no name/address at all, just coordinates — fall
    // back to a plain "Shared location (lat, lng)" label so there's always something readable to
    // store/display, while the real lat/lng are kept separately for an exact map pin.
    const label = [name, address].filter(Boolean).join(', ') || `Shared location (${latitude}, ${longitude})`;
    return { kind: 'location', label, latitude, longitude };
  }
  return null;
};

// Accepts either a typed address (kind: 'text') or a shared pin (kind: 'location') for a
// pickup/drop answer — returns the {text, lat, lng} to store, or null if this message isn't
// either of those shapes.
const readLocationAnswer = (incoming) => {
  if (incoming.kind === 'text') return { text: incoming.value, lat: null, lng: null };
  if (incoming.kind === 'location') return { text: incoming.label, lat: incoming.latitude, lng: incoming.longitude };
  return null;
};

const truckListRows = () => TRUCK_OPTIONS.map((t) => ({ id: `truck_${t.value}`, title: t.label, description: t.capacity }));
const materialListRows = () => MATERIAL_OPTIONS.map((m) => ({ id: `material_${m.value}`, title: m.label, description: m.description }));

const sendRecap = async (to, data) => provider().sendButtons({
  to,
  body:
    'Please confirm these details:\n\n' +
    `📍 Pickup: ${data.pickup}\n` +
    `📍 Drop: ${data.drop}\n` +
    `🚛 Truck: ${TRUCK_LABEL[data.truckCategory] || data.truckCategory}\n` +
    `📦 Goods: ${data.material}\n` +
    `🙋 Name: ${data.name}\n` +
    (data.email ? `📧 Email: ${data.email}\n` : '') +
    `📞 Contact Number: ${data.contactPhone}\n` +
    '\n' +
    "Our team will contact you shortly to confirm pricing and arrange a driver.",
  buttons: [
    { id: 'confirm_booking', title: 'Confirm' },
    { id: 'start_over', title: 'Start Over' },
  ],
});

// An existing app/WhatsApp client account for this phone, if any — lets a returning customer
// skip straight to the trip questions instead of re-asking name/email every time.
const findRegisteredClient = async (phone) => {
  const user = await UserModel.findByPhone(phone);
  return user && user.role === 'client' ? user : null;
};

// Find-or-create the client account this phone number books under. Deliberately no password/
// KYC — this account can't log into the app with a password until the customer later sets
// one (e.g. "forgot password"), which is fine: it only needs to exist so `bookings.client_id`
// has somewhere valid to point. Email is optional and best-effort: a collision with another
// account's email (unique constraint) just drops it rather than failing the whole booking.
const resolveClient = async (phone, name, email) => {
  const existing = await UserModel.findByPhone(phone);
  if (existing) return existing;
  try {
    return await UserModel.create({ name, phone, email: email || null, passwordHash: null, role: 'client' });
  } catch (err) {
    if (err.code === '23505') {
      logger.warn(`whatsappBookingBot: email "${email}" already in use — creating client ${phone} without it`);
      return UserModel.create({ name, phone, email: null, passwordHash: null, role: 'client' });
    }
    throw err;
  }
};

const createLeadBooking = async (phone, data) => {
  const client = await resolveClient(phone, data.name, data.email);
  const booking = await BookingModel.create({
    clientId: client.id,
    pickupLocation: data.pickup,
    pickupLat: data.pickupLat,
    pickupLng: data.pickupLng,
    dropLocation: data.drop,
    dropLat: data.dropLat,
    dropLng: data.dropLng,
    truckType: TRUCK_LABEL[data.truckCategory] || data.truckCategory,
    truckCategory: data.truckCategory,
    material: data.material,
    // Reasonable default — these are by definition far/unlisted areas, closer in spirit to an
    // inter-city trip than a same-city one. Distance/amount are left null for admin to fill in
    // once they've actually priced it by phone.
    transportType: 'inter',
    source: 'whatsapp',
  });

  const pinNote = data.pickupLat != null && data.dropLat != null ? ' (exact pins shared for both ends)' : '';
  // Only called out separately when it differs from the WhatsApp sender's own number — e.g.
  // someone booking on a company phone but giving the actual on-ground contact's number.
  const altContactNote = data.contactPhone && data.contactPhone !== phone ? ` Contact number for this booking: ${data.contactPhone}.` : '';
  const { users: admins } = await UserModel.findAll({ role: 'admin', limit: 100 });
  await Promise.all((admins || []).map((admin) => NotificationModel.create({
    userId: admin.id,
    title: 'New WhatsApp booking lead',
    message: `${data.name} (${phone}) requested a truck via WhatsApp — ${data.pickup} to ${data.drop}, ${TRUCK_LABEL[data.truckCategory] || data.truckCategory}${pinNote}.${altContactNote} No KYC/pricing done yet — needs a manual follow-up call.`,
    type: 'booking',
    meta: { booking_id: booking.id },
  })));

  return booking;
};

// "Track my shipment" — read-only, answered immediately with no multi-step conversation.
const handleTrackShipment = async (phone) => {
  const user = await UserModel.findByPhone(phone);
  if (!user) {
    await provider().sendText({ to: phone, body: NO_BOOKING_FOUND });
    return;
  }
  const { bookings } = await BookingModel.findAll({ role: 'client', userId: user.id, sort: 'desc', page: 1, limit: 1 });
  const booking = bookings?.[0];
  if (!booking) {
    await provider().sendText({ to: phone, body: NO_BOOKING_FOUND });
    return;
  }
  const driverLine = booking.driver_name
    ? `🚚 Driver: ${booking.driver_name}${booking.driver_phone ? ` (${booking.driver_phone})` : ''}\n`
    : '🚚 Driver: not assigned yet\n';
  const amountLine = booking.amount != null
    ? `💰 Amount: ₹${booking.amount} (${PAYMENT_STATUS_LABELS[booking.payment_status] || booking.payment_status})\n`
    : '💰 Amount: to be priced by our team\n';
  const bookedOn = booking.created_at
    ? new Date(booking.created_at).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' })
    : null;
  await provider().sendText({
    to: phone,
    body:
      `📦 Booking #${booking.booking_number}\n` +
      `Status: ${STATUS_LABELS[booking.status] || booking.status}\n` +
      `📍 ${booking.pickup_location} → ${booking.drop_location}\n` +
      `🚛 Truck: ${booking.truck_type || booking.truck_category}\n` +
      `📦 Goods: ${booking.material || '—'}\n` +
      amountLine +
      driverLine +
      (bookedOn ? `📅 Booked on: ${bookedOn}\n` : ''),
  });
};

const ASK_SUPPORT_ISSUE = '🙋 Sure — what can we help you with? Please describe your issue in a few words.';

// "Talk to support", step 1 — ask what the issue actually is, rather than notifying admin with
// nothing but a phone number. No live-agent handoff exists (no human-takeover UI in this app),
// so this is still just "flag it for a manual callback", but now with real context for that call.
const startSupportFlow = async (phone) => {
  await WhatsappConversationModel.save(phone, { step: 'awaiting_support_issue', data: {} });
  await provider().sendText({ to: phone, body: ASK_SUPPORT_ISSUE });
};

// "Talk to support", step 2 — the customer described their issue. Acknowledges them, then
// notifies admin with that issue text plus whatever else we already know about this customer
// (name, latest booking if any) so the callback isn't starting from zero context.
const finalizeSupportRequest = async (phone, issueText) => {
  await provider().sendText({
    to: phone,
    body: '🙋 Got it — our support team will call you back on this number shortly.',
  });

  const client = await UserModel.findByPhone(phone);
  let context = '';
  if (client?.name) context += ` Name: ${client.name}.`;
  if (client?.id) {
    const { bookings } = await BookingModel.findAll({ role: 'client', userId: client.id, sort: 'desc', page: 1, limit: 1 });
    if (bookings?.[0]) context += ` Latest booking: #${bookings[0].booking_number} (${STATUS_LABELS[bookings[0].status] || bookings[0].status}).`;
  }

  // Admins always see everything, same as every other WhatsApp notification — plus whichever
  // staff have specifically been granted the 'support' permission (Users.jsx's page-access
  // editor), who otherwise get none of these at all. Scoped to just this notification, not
  // booking leads/pricing-needed alerts, which stay admin-only.
  const [{ users: admins }, supportStaff] = await Promise.all([
    UserModel.findAll({ role: 'admin', limit: 100 }),
    UserModel.findStaffWithPagePermission('support'),
  ]);
  const recipients = [...(admins || []), ...supportStaff];
  await Promise.all(recipients.map((recipient) => NotificationModel.create({
    userId: recipient.id,
    title: 'WhatsApp support request',
    message: `${phone} needs help via WhatsApp: "${issueText}".${context} Please call them back.`,
    type: 'support',
  })));
};

// "Get a price estimate" — computes a real fare (distance via the location provider, then
// PricingModel.estimate, same engine the app's own quote screen uses) with no booking/lead
// created and no admin notified. Best-effort: a distance-lookup or pricing failure just asks the
// customer to book instead rather than leaving them with no reply at all.
const sendPriceEstimate = async (phone, data) => {
  try {
    const from = data.pickupLat != null ? `${data.pickupLat},${data.pickupLng}` : data.pickup;
    const to = data.dropLat != null ? `${data.dropLat},${data.dropLng}` : data.drop;
    const distanceResult = await getLocationProvider().getDistance({ from, to });
    if (!distanceResult) {
      await provider().sendText({
        to: phone,
        body: "Sorry, we couldn't work out the distance for that route automatically. Say \"Book a truck\" to go ahead anyway — our team will confirm the price with you directly.",
      });
      return;
    }
    const breakdown = await PricingModel.estimate({
      truckCategory: data.truckCategory,
      transportType: 'inter',
      distance: distanceResult.distanceKm,
      durationMin: distanceResult.durationMin,
      durationInTrafficMin: distanceResult.durationInTrafficMin,
      pickupLat: data.pickupLat,
      pickupLng: data.pickupLng,
      pickupLocation: data.pickup,
      dropLocation: data.drop,
    });
    await provider().sendText({
      to: phone,
      body:
        `💰 Estimated price for ${TRUCK_LABEL[data.truckCategory] || data.truckCategory}:\n` +
        `📍 ${data.pickup} → ${data.drop}\n` +
        `📏 Distance: ~${Math.round(distanceResult.distanceKm)} km\n\n` +
        `Estimated Total: ₹${breakdown.total}\n\n` +
        'This is an estimate — the final price is confirmed when you book. Say "Book a truck" to go ahead.',
    });
  } catch (err) {
    logger.error(`whatsapp price estimate failed for ${phone}: ${err.message}`);
    await provider().sendText({
      to: phone,
      body: 'Sorry, something went wrong calculating your price. Say "Book a truck" to go ahead anyway and our team will quote you directly.',
    });
  }
};

// Entry point — called once per incoming message from whatsapp.controller.js, fire-and-forget
// (the webhook itself already ack'd 200 before this runs). Never throws outward; any failure is
// logged and, where possible, reported back to the customer as a generic apology instead of
// leaving them stuck with no response at all.
// Exact-match only (not a prefix test) — a loose "starts with no/yes" match would risk
// misreading an unrelated reply (a material named "No specific brand", someone named "Noah") as
// a POD decision. This still can't be made fully collision-free against freeform text — accepted
// residual risk, scoped down by only ever intercepting when a pending POD genuinely exists for
// this phone (see below).
const POD_CONFIRM_RE = /^(confirm|yes|approve)$/i;
const POD_REJECT_RE = /^(reject|no|decline)$/i;

// Checked before anything else, independent of whatsapp_conversations.step entirely — a customer
// replying to a "please review your delivery photos" message has no relationship to whatever
// booking/quote flow they happen to be sitting in. Only intercepts when a pending POD genuinely
// exists for this phone; otherwise falls through to the normal flow completely unchanged. A tap
// on the bot's own "Confirm" button elsewhere arrives as `kind: 'reply'`, never `kind: 'text'`,
// so there's no collision with that existing flow.
const tryHandlePodReply = async (phone, message) => {
  const incoming = readIncoming(message);
  if (incoming?.kind !== 'text') return false;
  const text = incoming.value.trim();
  const isConfirm = POD_CONFIRM_RE.test(text);
  const isReject = POD_REJECT_RE.test(text);
  if (!isConfirm && !isReject) return false;

  const trip = await TripModel.findPendingPodForPhone(phone);
  if (!trip) return false;

  const client = await UserModel.findByPhone(phone);
  if (isConfirm) {
    await applyPodVerified(trip, client?.id || null);
    await provider().sendText({ to: phone, body: '✅ Thanks! Delivery confirmed — we\'ll wrap up your booking shortly.' });
  } else {
    await applyPodRejected(trip, 'Rejected via WhatsApp', client?.id || null);
    await provider().sendText({ to: phone, body: 'Got it — we\'ve asked your driver to re-upload the delivery photos. Our team will follow up if needed.' });
  }
  return true;
};

// A brand-new booking request — reset() is a harmless no-op on an already-fresh conversation
// row (defaults are already step='awaiting_pickup'/data={}), so this needs no `created` flag;
// called both directly (intent='book' matched on the opening message) and from the menu-choice
// handler below (customer tapped "📦 Book a truck" after seeing the menu).
const startBookingIntent = async (phone) => {
  await WhatsappConversationModel.reset(phone);
  const existingClient = await findRegisteredClient(phone);
  if (existingClient) {
    await WhatsappConversationModel.save(phone, {
      step: 'awaiting_pickup',
      data: { name: existingClient.name, email: existingClient.email || null, contactPhone: phone, registered: true },
    });
    await provider().sendText({
      to: phone,
      body: `👋 Welcome back, ${existingClient.name}! Let's get your truck booked.\n\n${askLocationText('pickup')}`,
    });
  } else {
    await provider().sendText({ to: phone, body: GREETING });
  }
};

const startQuoteIntent = async (phone) => {
  await WhatsappConversationModel.save(phone, { step: 'quote_awaiting_pickup', data: {} });
  await provider().sendText({ to: phone, body: QUOTE_GREETING });
};

const sendMenu = async (phone) => {
  await WhatsappConversationModel.save(phone, { step: 'awaiting_menu_choice', data: {} });
  await provider().sendList({ to: phone, body: MENU_BODY, buttonText: MENU_BUTTON, rows: MENU_ROWS });
};

const handleIncomingMessage = async (message) => {
  const phone = message.from;
  if (!phone) return;

  try {
    // An admin actively replying by hand from the WhatsApp admin page takes full control —
    // checked before anything else, including the POD confirm/reject intercept below. Without
    // this, the bot kept processing every inbound message even mid-human-conversation, and a
    // customer's free-text reply to an admin's own question could accidentally match a bot
    // keyword (e.g. "booking id" contains "book") and hijack the chat into a fresh auto-flow.
    // The message itself is still logged by the webhook controller regardless — only the bot's
    // own reactions are skipped here.
    const existingConversation = await WhatsappConversationModel.findByPhone(phone);
    if (existingConversation?.handled_by_admin) {
      logger.info(`whatsappBookingBot: ${phone} is being handled by admin — skipping bot processing`);
      return;
    }

    if (await tryHandlePodReply(phone, message)) return;

    const { conversation, created } = await WhatsappConversationModel.findOrCreate(phone);
    const isFreshStart = created || conversation.step === 'completed';

    if (isFreshStart) {
      const freshIncoming = readIncoming(message);
      const intent = detectIntent(freshIncoming?.kind === 'text' ? freshIncoming.value : '');

      if (intent === 'track') {
        await handleTrackShipment(phone);
        await WhatsappConversationModel.save(phone, { step: 'completed', data: {} });
        return;
      }
      if (intent === 'support') {
        await startSupportFlow(phone);
        return;
      }
      if (intent === 'quote') {
        await startQuoteIntent(phone);
        return;
      }
      if (intent === 'book') {
        await startBookingIntent(phone);
        return;
      }

      // Unrecognized opening message (a plain "Hi", etc.) — show the menu instead of guessing.
      await sendMenu(phone);
      return;
    }

    const incoming = readIncoming(message);
    if (!incoming) {
      await provider().sendText({ to: phone, body: UNRECOGNIZED_REPLY });
      return;
    }

    switch (conversation.step) {
      case 'awaiting_menu_choice': {
        if (incoming.kind !== 'reply') {
          await provider().sendList({ to: phone, body: `Please pick one from the list.\n\n${MENU_BODY}`, buttonText: MENU_BUTTON, rows: MENU_ROWS });
          return;
        }
        if (incoming.id === 'menu_track') { await handleTrackShipment(phone); await WhatsappConversationModel.save(phone, { step: 'completed', data: {} }); return; }
        if (incoming.id === 'menu_support') { await startSupportFlow(phone); return; }
        if (incoming.id === 'menu_quote') { await startQuoteIntent(phone); return; }
        if (incoming.id === 'menu_book') { await startBookingIntent(phone); return; }
        await provider().sendList({ to: phone, body: `Please pick one from the list.\n\n${MENU_BODY}`, buttonText: MENU_BUTTON, rows: MENU_ROWS });
        return;
      }

      case 'awaiting_support_issue': {
        if (incoming.kind !== 'text') { await provider().sendText({ to: phone, body: UNRECOGNIZED_REPLY }); return; }
        await finalizeSupportRequest(phone, incoming.value.trim());
        await WhatsappConversationModel.save(phone, { step: 'completed', data: {} });
        return;
      }

      case 'awaiting_pickup': {
        const location = readLocationAnswer(incoming);
        if (!location) { await provider().sendText({ to: phone, body: UNRECOGNIZED_REPLY }); return; }
        await WhatsappConversationModel.save(phone, {
          step: 'awaiting_drop',
          data: { pickup: location.text, pickupLat: location.lat, pickupLng: location.lng },
        });
        await provider().sendText({ to: phone, body: ASK_DROP });
        return;
      }

      case 'awaiting_drop': {
        const location = readLocationAnswer(incoming);
        if (!location) { await provider().sendText({ to: phone, body: UNRECOGNIZED_REPLY }); return; }
        await WhatsappConversationModel.save(phone, {
          step: 'awaiting_truck_type',
          data: { drop: location.text, dropLat: location.lat, dropLng: location.lng },
        });
        await provider().sendList({ to: phone, body: ASK_TRUCK_BODY, buttonText: ASK_TRUCK_BUTTON, rows: truckListRows() });
        return;
      }

      case 'awaiting_truck_type': {
        const truckCategory = incoming.kind === 'reply' ? incoming.id.replace(/^truck_/, '') : null;
        if (!truckCategory || !TRUCK_LABEL[truckCategory]) {
          await provider().sendList({ to: phone, body: `Please pick one from the list.\n\n${ASK_TRUCK_BODY}`, buttonText: ASK_TRUCK_BUTTON, rows: truckListRows() });
          return;
        }
        await WhatsappConversationModel.save(phone, { step: 'awaiting_material', data: { truckCategory } });
        await provider().sendList({ to: phone, body: ASK_MATERIAL_BODY, buttonText: ASK_MATERIAL_BUTTON, rows: materialListRows() });
        return;
      }

      case 'awaiting_material': {
        const materialKey = incoming.kind === 'reply' ? incoming.id.replace(/^material_/, '') : null;
        if (!materialKey || !MATERIAL_LABEL[materialKey]) {
          await provider().sendList({ to: phone, body: `Please pick one from the list.\n\n${ASK_MATERIAL_BODY}`, buttonText: ASK_MATERIAL_BUTTON, rows: materialListRows() });
          return;
        }
        if (materialKey === 'other') {
          await WhatsappConversationModel.save(phone, { step: 'awaiting_material_other' });
          await provider().sendText({ to: phone, body: ASK_MATERIAL_OTHER });
          return;
        }
        if (conversation.data.registered) {
          const updated = await WhatsappConversationModel.save(phone, { step: 'awaiting_confirmation', data: { material: MATERIAL_LABEL[materialKey] } });
          await sendRecap(phone, updated.data);
        } else {
          await WhatsappConversationModel.save(phone, { step: 'awaiting_name', data: { material: MATERIAL_LABEL[materialKey] } });
          await provider().sendText({ to: phone, body: ASK_NAME });
        }
        return;
      }

      case 'awaiting_material_other': {
        if (incoming.kind !== 'text') { await provider().sendText({ to: phone, body: UNRECOGNIZED_REPLY }); return; }
        if (conversation.data.registered) {
          const updated = await WhatsappConversationModel.save(phone, { step: 'awaiting_confirmation', data: { material: incoming.value } });
          await sendRecap(phone, updated.data);
        } else {
          await WhatsappConversationModel.save(phone, { step: 'awaiting_name', data: { material: incoming.value } });
          await provider().sendText({ to: phone, body: ASK_NAME });
        }
        return;
      }

      case 'awaiting_name': {
        if (incoming.kind !== 'text') { await provider().sendText({ to: phone, body: UNRECOGNIZED_REPLY }); return; }
        await WhatsappConversationModel.save(phone, { step: 'awaiting_email', data: { name: incoming.value } });
        await provider().sendText({ to: phone, body: ASK_EMAIL });
        return;
      }

      case 'awaiting_email': {
        if (incoming.kind !== 'text') { await provider().sendText({ to: phone, body: UNRECOGNIZED_REPLY }); return; }
        const raw = incoming.value.trim();
        let email = null;
        if (raw.toLowerCase() !== 'skip') {
          if (!/^\S+@\S+\.\S+$/.test(raw)) {
            await provider().sendText({ to: phone, body: 'That doesn\'t look like a valid email — please enter a valid email, or reply "skip".' });
            return;
          }
          email = raw;
        }
        await WhatsappConversationModel.save(phone, { step: 'awaiting_phone', data: { email } });
        await provider().sendText({ to: phone, body: ASK_PHONE });
        return;
      }

      case 'awaiting_phone': {
        if (incoming.kind !== 'text') { await provider().sendText({ to: phone, body: UNRECOGNIZED_REPLY }); return; }
        const raw = incoming.value.trim();
        let contactPhone;
        if (raw.toLowerCase() === 'same') {
          contactPhone = phone;
        } else {
          const digits = raw.replace(/[^\d]/g, '');
          if (digits.length < 7 || digits.length > 15) {
            await provider().sendText({ to: phone, body: 'That doesn\'t look like a valid phone number — please enter a valid number, or reply "same" to use this WhatsApp number.' });
            return;
          }
          contactPhone = digits;
        }
        const updated = await WhatsappConversationModel.save(phone, { step: 'awaiting_confirmation', data: { contactPhone } });
        await sendRecap(phone, updated.data);
        return;
      }

      case 'awaiting_confirmation': {
        if (incoming.kind !== 'reply') { await sendRecap(phone, conversation.data); return; }
        if (incoming.id === 'start_over') {
          await WhatsappConversationModel.reset(phone);
          const existingClient = await findRegisteredClient(phone);
          if (existingClient) {
            await WhatsappConversationModel.save(phone, {
              data: { name: existingClient.name, email: existingClient.email || null, contactPhone: phone, registered: true },
            });
          }
          await provider().sendText({ to: phone, body: RESTART_PROMPT });
          return;
        }
        if (incoming.id === 'confirm_booking') {
          const booking = await createLeadBooking(phone, conversation.data);
          await WhatsappConversationModel.save(phone, { step: 'completed', bookingId: booking.id });
          await provider().sendText({
            to: phone,
            body: `✅ Thank you, ${conversation.data.name}! Your request has been received (Booking #${booking.booking_number}). Our team will reach out shortly to confirm pricing and arrange your truck.`,
          });
          return;
        }
        await sendRecap(phone, conversation.data);
        return;
      }

      // ── Price-estimate sub-flow (separate from the booking flow above: no name/email, no
      // booking/lead created, no admin notified — just a computed number) ──────────────────────
      case 'quote_awaiting_pickup': {
        const location = readLocationAnswer(incoming);
        if (!location) { await provider().sendText({ to: phone, body: UNRECOGNIZED_REPLY }); return; }
        await WhatsappConversationModel.save(phone, {
          step: 'quote_awaiting_drop',
          data: { pickup: location.text, pickupLat: location.lat, pickupLng: location.lng },
        });
        await provider().sendText({ to: phone, body: ASK_DROP });
        return;
      }

      case 'quote_awaiting_drop': {
        const location = readLocationAnswer(incoming);
        if (!location) { await provider().sendText({ to: phone, body: UNRECOGNIZED_REPLY }); return; }
        await WhatsappConversationModel.save(phone, {
          step: 'quote_awaiting_truck',
          data: { drop: location.text, dropLat: location.lat, dropLng: location.lng },
        });
        await provider().sendList({ to: phone, body: ASK_TRUCK_BODY, buttonText: ASK_TRUCK_BUTTON, rows: truckListRows() });
        return;
      }

      case 'quote_awaiting_truck': {
        const truckCategory = incoming.kind === 'reply' ? incoming.id.replace(/^truck_/, '') : null;
        if (!truckCategory || !TRUCK_LABEL[truckCategory]) {
          await provider().sendList({ to: phone, body: `Please pick one from the list.\n\n${ASK_TRUCK_BODY}`, buttonText: ASK_TRUCK_BUTTON, rows: truckListRows() });
          return;
        }
        const updated = await WhatsappConversationModel.save(phone, { step: 'completed', data: { truckCategory } });
        await sendPriceEstimate(phone, updated.data);
        return;
      }

      default: {
        // Unrecognized step (shouldn't happen) — safest recovery is a clean restart.
        await WhatsappConversationModel.reset(phone);
        await provider().sendText({ to: phone, body: GREETING });
      }
    }
  } catch (err) {
    logger.error(`whatsappBookingBot failed for ${phone}: ${err.message}`);
    try {
      await provider().sendText({ to: phone, body: 'Sorry, something went wrong on our end. Please try again in a moment.' });
    } catch { /* best-effort only */ }
  }
};

module.exports = { handleIncomingMessage, readIncoming, TRUCK_OPTIONS, MATERIAL_OPTIONS };
