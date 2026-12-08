const WhatsappProvider = require('./WhatsappProvider');
const logger = require('../../utils/logger');

// No real Cloud API call made — logs what would have been sent and reports success, so every
// call site works identically in dev/test whether or not WHATSAPP_PROVIDER=meta is configured.
class FakeWhatsappProvider extends WhatsappProvider {
  async sendTemplate({ to, templateName, languageCode = 'en_US', components }) {
    const params = (components || []).flatMap((c) => (c.parameters || []).map((p) => p.text));
    logger.info(`[FakeWhatsappProvider] Would send template "${templateName}" (${languageCode}) to ${to}${params.length ? ` with params [${params.join(', ')}]` : ''}`);
    return { success: true, messageId: 'fake' };
  }

  async sendText({ to, body }) {
    logger.info(`[FakeWhatsappProvider] Would send text to ${to}: "${body}"`);
    return { success: true, messageId: 'fake' };
  }

  async sendButtons({ to, body, buttons }) {
    logger.info(`[FakeWhatsappProvider] Would send to ${to}: "${body}" with buttons [${(buttons || []).map((b) => b.title).join(', ')}]`);
    return { success: true, messageId: 'fake' };
  }

  async sendList({ to, body, buttonText, rows }) {
    logger.info(`[FakeWhatsappProvider] Would send to ${to}: "${body}" with list "${buttonText}" [${(rows || []).map((r) => r.title).join(', ')}]`);
    return { success: true, messageId: 'fake' };
  }
}

module.exports = FakeWhatsappProvider;
