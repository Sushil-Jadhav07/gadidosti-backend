const { getWhatsappProvider } = require('../providers/whatsapp');
const WhatsappConversationModel = require('../models/whatsappConversation.model');
const UserModel = require('../models/user.model');
const BookingModel = require('../models/booking.model');
const NotificationModel = require('../models/notification.model');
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

const GREETING =
  "👋 Hi! It looks like we don't have automatic booking set up for your area yet, but we can " +
  'still arrange a truck for you manually.\n\n' +
  "Let's get a few details.\n\n" + askLocationText('pickup');
const RESTART_PROMPT = "Let's start again.\n\n" + askLocationText('pickup');
const ASK_TRUCK_BODY = '🚛 Which truck size do you need?';
const ASK_TRUCK_BUTTON = 'Select Truck';
const ASK_MATERIAL_BODY = '📦 What goods will you be transporting?';
const ASK_MATERIAL_BUTTON = 'Select Goods';
const ASK_MATERIAL_OTHER = 'Please tell us what the goods are.';
const ASK_NAME = '🙋 Lastly, what name should we book this under?';
const UNRECOGNIZED_REPLY = "Sorry, I didn't catch that — please reply with text, or share a location using the 📎 attachment icon.";

// Shared pickup/drop prompt text — same question shape either way, just the label swapped.
function askLocationText(which) {
  const label = which === 'pickup' ? 'pickup location' : 'drop location';
  return `📍 What's your *${label}*? Type the address, or tap the 📎 attachment icon and choose *Location* to share it directly.`;
}
const ASK_DROP = askLocationText('drop');

const provider = () => getWhatsappProvider();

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
    `🙋 Name: ${data.name}\n\n` +
    "Our team will contact you shortly to confirm pricing and arrange a driver.",
  buttons: [
    { id: 'confirm_booking', title: 'Confirm' },
    { id: 'start_over', title: 'Start Over' },
  ],
});

// Find-or-create the client account this phone number books under. Deliberately no password/
// email/KYC — this account can't log into the app with a password until the customer later sets
// one (e.g. "forgot password"), which is fine: it only needs to exist so `bookings.client_id`
// has somewhere valid to point.
const resolveClient = async (phone, name) => {
  const existing = await UserModel.findByPhone(phone);
  if (existing) return existing;
  return UserModel.create({ name, phone, passwordHash: null, role: 'client' });
};

const createLeadBooking = async (phone, data) => {
  const client = await resolveClient(phone, data.name);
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
  const { users: admins } = await UserModel.findAll({ role: 'admin', limit: 100 });
  await Promise.all((admins || []).map((admin) => NotificationModel.create({
    userId: admin.id,
    title: 'New WhatsApp booking lead',
    message: `${data.name} (${phone}) requested a truck via WhatsApp — ${data.pickup} to ${data.drop}, ${TRUCK_LABEL[data.truckCategory] || data.truckCategory}${pinNote}. No KYC/pricing done yet — needs a manual follow-up call.`,
    type: 'booking',
    meta: { booking_id: booking.id },
  })));

  return booking;
};

// Entry point — called once per incoming message from whatsapp.controller.js, fire-and-forget
// (the webhook itself already ack'd 200 before this runs). Never throws outward; any failure is
// logged and, where possible, reported back to the customer as a generic apology instead of
// leaving them stuck with no response at all.
const handleIncomingMessage = async (message) => {
  const phone = message.from;
  if (!phone) return;

  try {
    const { conversation, created } = await WhatsappConversationModel.findOrCreate(phone);
    const isFreshStart = created || conversation.step === 'completed';

    if (isFreshStart) {
      if (!created) await WhatsappConversationModel.reset(phone);
      await provider().sendText({ to: phone, body: GREETING });
      return;
    }

    const incoming = readIncoming(message);
    if (!incoming) {
      await provider().sendText({ to: phone, body: UNRECOGNIZED_REPLY });
      return;
    }

    switch (conversation.step) {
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
        await WhatsappConversationModel.save(phone, { step: 'awaiting_name', data: { material: MATERIAL_LABEL[materialKey] } });
        await provider().sendText({ to: phone, body: ASK_NAME });
        return;
      }

      case 'awaiting_material_other': {
        if (incoming.kind !== 'text') { await provider().sendText({ to: phone, body: UNRECOGNIZED_REPLY }); return; }
        await WhatsappConversationModel.save(phone, { step: 'awaiting_name', data: { material: incoming.value } });
        await provider().sendText({ to: phone, body: ASK_NAME });
        return;
      }

      case 'awaiting_name': {
        if (incoming.kind !== 'text') { await provider().sendText({ to: phone, body: UNRECOGNIZED_REPLY }); return; }
        const updated = await WhatsappConversationModel.save(phone, { step: 'awaiting_confirmation', data: { name: incoming.value } });
        await sendRecap(phone, updated.data);
        return;
      }

      case 'awaiting_confirmation': {
        if (incoming.kind !== 'reply') { await sendRecap(phone, conversation.data); return; }
        if (incoming.id === 'start_over') {
          await WhatsappConversationModel.reset(phone);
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

module.exports = { handleIncomingMessage, TRUCK_OPTIONS, MATERIAL_OPTIONS };
