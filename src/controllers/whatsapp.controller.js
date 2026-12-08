const crypto = require('crypto');
const logger = require('../utils/logger');
const { handleIncomingMessage } = require('../services/whatsappBookingBot');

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
        handleIncomingMessage(m).catch((err) => logger.error(`whatsappBookingBot threw for ${m.from}: ${err.message}`));
      });
      (value.statuses || []).forEach((s) => {
        logger.info(`WhatsApp status update: message ${s.id} -> ${s.status} (recipient ${s.recipient_id})`);
      });
    }
  }
};

module.exports = { verifyWhatsappWebhook, receiveWhatsappWebhook };
