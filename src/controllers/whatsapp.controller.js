const crypto = require('crypto');
const logger = require('../utils/logger');
const { handleIncomingMessage, readIncoming } = require('../services/whatsappBookingBot');
const { getWhatsappProvider } = require('../providers/whatsapp');
const WhatsappMessageModel = require('../models/whatsappMessage.model');
const { successResponse, errorResponse } = require('../utils/response');

// A readable one-line body for the inbound log — mirrors readIncoming's own shape (text/reply/
// location) rather than duplicating that parsing here.
const summarizeInbound = (message) => {
  const incoming = readIncoming(message);
  if (!incoming) return { messageType: message.type, body: null };
  if (incoming.kind === 'text') return { messageType: 'text', body: incoming.value };
  if (incoming.kind === 'reply') return { messageType: 'interactive_reply', body: incoming.title || incoming.id };
  if (incoming.kind === 'location') return { messageType: 'location', body: incoming.label };
  return { messageType: message.type, body: null };
};

// ─── GET /api/webhooks/whatsapp ──────────────────────────────────────────────
// Meta's one-time verification handshake — run every time the Callback URL is (re)saved under
// the WhatsApp product's Configuration > Webhooks screen in the App Dashboard. Must echo back
// hub.challenge as plain text with a 200 — not JSON, not wrapped in {success, ...} — or Meta
// rejects the whole webhook and refuses to save it.
const verifyWhatsappWebhook = (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];
  const expected = process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN;

  if (!expected) {
    logger.warn('WhatsApp webhook verification requested but WHATSAPP_WEBHOOK_VERIFY_TOKEN is not set');
    return res.sendStatus(403);
  }
  if (mode === 'subscribe' && token === expected) {
    logger.info('WhatsApp webhook verified successfully');
    return res.status(200).send(challenge);
  }
  logger.warn('WhatsApp webhook verification failed — mode/token mismatch');
  return res.sendStatus(403);
};

// ─── POST /api/webhooks/whatsapp ─────────────────────────────────────────────
// Every incoming message, status update (sent/delivered/read/failed) and a handful of other
// account-level events land here, all under the same envelope shape (entry[] -> changes[] ->
// value). Acks 200 FIRST, then hands off incoming messages to whatsappBookingBot.js
// fire-and-forget — Meta expects a fast response and retries/escalates anything slower, and the
// bot's own processing (DB reads/writes, outbound Cloud API calls to send the next prompt) is
// exactly the kind of latency that would risk missing that window if awaited inline here.
const receiveWhatsappWebhook = (req, res) => {
  const appSecret = process.env.WHATSAPP_APP_SECRET;
  const signature = req.headers['x-hub-signature-256'];

  if (appSecret) {
    const expected = `sha256=${crypto.createHmac('sha256', appSecret).update(req.rawBody || Buffer.from('')).digest('hex')}`;
    // Not a constant-time-safe compare, same as this codebase's other webhook (Razorpay) — both
    // payloads are hex strings of equal fixed length, not secrets being brute-forced over this
    // channel itself.
    if (!signature || signature !== expected) {
      logger.warn('WhatsApp webhook signature mismatch — ignoring payload');
      // Still 200 — Meta retries non-2xx responses, and a forged payload is simply dropped, not
      // worth triggering a retry storm over.
      return res.sendStatus(200);
    }
  } else {
    logger.warn('WhatsApp webhook received but WHATSAPP_APP_SECRET is not set — signature not verified');
  }

  // Ack immediately — everything below runs after the response has already gone out.
  res.sendStatus(200);

  const entries = Array.isArray(req.body?.entry) ? req.body.entry : [];
  for (const entry of entries) {
    for (const change of entry.changes || []) {
      const value = change.value || {};
      (value.messages || []).forEach((m) => {
        logger.info(`WhatsApp message received from ${m.from} (type=${m.type}, id=${m.id})`);
        const { messageType, body } = summarizeInbound(m);
        WhatsappMessageModel.logInbound({ phone: m.from, messageType, body, meta: m })
          .catch((err) => logger.warn(`whatsapp_messages: failed to log inbound from ${m.from}: ${err.message}`));
        handleIncomingMessage(m).catch((err) => logger.error(`whatsappBookingBot threw for ${m.from}: ${err.message}`));
      });
      (value.statuses || []).forEach((s) => {
        logger.info(`WhatsApp status update: message ${s.id} -> ${s.status} (recipient ${s.recipient_id})`);
      });
    }
  }
};

// ─── GET /api/admin/whatsapp/conversations?search= ────────────────────────────
// Every phone number that's ever messaged the bot, newest activity first — the admin "WhatsApp"
// page's list view. gated to admin/staff-with-'support' via the route (requireAdminPage).
const listWhatsappConversations = async (req, res, next) => {
  try {
    const conversations = await WhatsappMessageModel.listConversations({ search: req.query.search, limit: 200 });
    return successResponse(res, 200, 'Conversations fetched', { conversations });
  } catch (err) {
    next(err);
  }
};

// ─── GET /api/admin/whatsapp/conversations/:phone ─────────────────────────────
// Full message-by-message transcript for one phone, oldest first.
const getWhatsappConversation = async (req, res, next) => {
  try {
    const messages = await WhatsappMessageModel.findByPhone(req.params.phone);
    if (!messages.length) return errorResponse(res, 404, 'No messages found for this number');
    return successResponse(res, 200, 'Conversation fetched', { phone: req.params.phone, messages });
  } catch (err) {
    next(err);
  }
};

// ─── POST /api/admin/whatsapp/conversations/:phone/messages ───────────────────
// Lets admin/support staff reply to the customer directly from this page, same as a human
// support agent texting them — independent of the bot's own state machine (never touches
// whatsapp_conversations). Plain sendText, so it only reliably delivers within WhatsApp's 24h
// customer-service window since the customer's last message — fine for an active conversation
// like the one this page is always opened from, but not a general-purpose outbound channel.
// Already auto-logged to whatsapp_messages by the provider's own logging wrapper, same as every
// other outbound send — nothing extra to do here for that.
const sendWhatsappMessage = async (req, res, next) => {
  try {
    const { phone } = req.params;
    const { body } = req.body;
    if (!body || !String(body).trim()) return errorResponse(res, 422, 'body is required');

    const result = await getWhatsappProvider().sendText({
      to: phone, body: String(body).trim(),
      adminMeta: { sentByAdmin: true, adminName: req.user?.name || null },
    });
    if (!result?.success) {
      return errorResponse(res, 502, result?.error || 'Failed to send WhatsApp message — the customer may be outside the 24-hour reply window.');
    }
    return successResponse(res, 200, 'Message sent');
  } catch (err) {
    next(err);
  }
};

module.exports = { verifyWhatsappWebhook, receiveWhatsappWebhook, listWhatsappConversations, getWhatsappConversation, sendWhatsappMessage };
