const FakeWhatsappProvider = require('./FakeWhatsappProvider');
const MetaWhatsappProvider = require('./MetaWhatsappProvider');
const WhatsappMessageModel = require('../../models/whatsappMessage.model');
const { getIO } = require('../../realtime/socket');
const logger = require('../../utils/logger');

// Reduces each send call's args down to a human-readable body + the type-specific extras worth
// keeping for later viewing (admin's WhatsApp conversation detail page) — one place, so every
// call site (whatsappBookingBot.js, trip.controller.js, driverRequest.controller.js) logs
// identically without needing to know this table exists at all.
const summarizeSend = (method, args) => {
  switch (method) {
    case 'sendText': return { messageType: 'text', body: args.body };
    case 'sendButtons': return { messageType: 'button', body: args.body, extra: { buttons: args.buttons } };
    case 'sendList': return { messageType: 'list', body: args.body, extra: { buttonText: args.buttonText, rows: args.rows } };
    case 'sendTemplate': return { messageType: 'template', body: `[Template: ${args.templateName}]`, extra: { templateName: args.templateName, components: args.components } };
    default: return { messageType: method, body: null, extra: null };
  }
};

// Wraps any provider so every outbound send is logged to whatsapp_messages regardless of which
// concrete provider (Fake/Meta) is active — logging happens whether or not the real send
// actually succeeded (meta.success records which), and never blocks/fails the send itself.
const withMessageLogging = (provider) => {
  const wrapped = {};
  for (const method of ['sendTemplate', 'sendText', 'sendButtons', 'sendList']) {
    wrapped[method] = async (args) => {
      const result = await provider[method](args);
      const { messageType, body, extra } = summarizeSend(method, args);
      // adminMeta: an optional extra tag a caller can pass alongside the normal args (e.g.
      // whatsapp.controller.js's sendWhatsappMessage sets { sentByAdmin, adminName }) — ignored
      // by every real provider method (they only ever destructure their own known fields), only
      // read here to distinguish a human admin's reply from the bot's own sends in the log.
      WhatsappMessageModel.logOutbound({
        phone: args.to, messageType, body, meta: { ...extra, ...args.adminMeta, success: result?.success ?? null },
      })
        .then((row) => getIO()?.to('admins').emit('whatsapp-message', { phone: args.to, message: row }))
        .catch((err) => logger.warn(`whatsapp_messages: failed to log outbound ${method} to ${args.to}: ${err.message}`));
      return result;
    };
  }
  return wrapped;
};

// WHATSAPP_PROVIDER=fake (default) — logs only, no external calls, no credentials required.
// WHATSAPP_PROVIDER=meta — sends real messages via the WhatsApp Cloud API and requires
// WHATSAPP_PHONE_NUMBER_ID + WHATSAPP_ACCESS_TOKEN set (see .env.example).
const getWhatsappProvider = () => {
  const provider = (() => {
    switch (process.env.WHATSAPP_PROVIDER) {
      case 'meta':
        return new MetaWhatsappProvider();
      default:
        return new FakeWhatsappProvider();
    }
  })();
  return withMessageLogging(provider);
};

module.exports = { getWhatsappProvider };
