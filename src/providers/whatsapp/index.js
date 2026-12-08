const FakeWhatsappProvider = require('./FakeWhatsappProvider');
const MetaWhatsappProvider = require('./MetaWhatsappProvider');

// WHATSAPP_PROVIDER=fake (default) — logs only, no external calls, no credentials required.
// WHATSAPP_PROVIDER=meta — sends real messages via the WhatsApp Cloud API and requires
// WHATSAPP_PHONE_NUMBER_ID + WHATSAPP_ACCESS_TOKEN set (see .env.example).
const getWhatsappProvider = () => {
  switch (process.env.WHATSAPP_PROVIDER) {
    case 'meta':
      return new MetaWhatsappProvider();
    default:
      return new FakeWhatsappProvider();
  }
};

module.exports = { getWhatsappProvider };
