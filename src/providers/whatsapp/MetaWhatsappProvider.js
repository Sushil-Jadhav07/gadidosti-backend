const WhatsappProvider = require('./WhatsappProvider');
const logger = require('../../utils/logger');

// Real send via Meta's WhatsApp Cloud API — needs WHATSAPP_PHONE_NUMBER_ID and
// WHATSAPP_ACCESS_TOKEN set (see .env.example). The phone number ID identifies which of this
// WhatsApp Business Account's numbers sends the message; the access token is a System User
// token (Business Settings -> Users -> System Users), not the 24-hour temporary one Meta's own
// quickstart page shows by default — that one expires and silently breaks this in a day.
const DEFAULT_API_VERSION = 'v22.0';

class MetaWhatsappProvider extends WhatsappProvider {
  constructor() {
    super();
    if (!process.env.WHATSAPP_PHONE_NUMBER_ID || !process.env.WHATSAPP_ACCESS_TOKEN) {
      logger.warn('MetaWhatsappProvider: WHATSAPP_PHONE_NUMBER_ID/WHATSAPP_ACCESS_TOKEN not configured — every call will fail');
    }
  }

  async _post(body) {
    const version = process.env.WHATSAPP_API_VERSION || DEFAULT_API_VERSION;
    const phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID;
    const url = `https://graph.facebook.com/${version}/${phoneNumberId}/messages`;
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${process.env.WHATSAPP_ACCESS_TOKEN}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ messaging_product: 'whatsapp', ...body }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        logger.error(`MetaWhatsappProvider send failed (HTTP ${res.status}): ${JSON.stringify(data.error || data)}`);
        return { success: false, error: data.error?.message || `HTTP ${res.status}` };
      }
      return { success: true, messageId: data.messages?.[0]?.id };
    } catch (err) {
      logger.error(`MetaWhatsappProvider request threw: ${err.message}`);
      return { success: false, error: err.message };
    }
  }

  async sendTemplate({ to, templateName, languageCode = 'en_US', components }) {
    return this._post({
      to,
      type: 'template',
      template: {
        name: templateName,
        language: { code: languageCode },
        ...(components ? { components } : {}),
      },
    });
  }

  async sendText({ to, body }) {
    return this._post({ to, type: 'text', text: { body } });
  }

  async sendButtons({ to, body, buttons }) {
    return this._post({
      to,
      type: 'interactive',
      interactive: {
        type: 'button',
        body: { text: body },
        action: {
          buttons: (buttons || []).slice(0, 3).map((b) => ({ type: 'reply', reply: { id: b.id, title: b.title } })),
        },
      },
    });
  }

  async sendList({ to, body, buttonText, rows }) {
    return this._post({
      to,
      type: 'interactive',
      interactive: {
        type: 'list',
        body: { text: body },
        action: {
          button: buttonText,
          sections: [{ rows: (rows || []).slice(0, 10).map((r) => ({ id: r.id, title: r.title, description: r.description })) }],
        },
      },
    });
  }
}

module.exports = MetaWhatsappProvider;
