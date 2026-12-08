/**
 * @typedef {Object} TemplateComponent - WhatsApp template component (header/body/button params) —
 * passed straight through to the Cloud API, shape depends on the template.
 *
 * @typedef {Object} SendTemplateParams
 * @property {string} to - E.164 phone number, digits only, no leading "+" (e.g. "919999999999")
 * @property {string} templateName - must already exist and be APPROVED in the WhatsApp Manager
 * @property {string} [languageCode] - defaults to 'en_US'
 * @property {TemplateComponent[]} [components]
 *
 * @typedef {Object} SendTextParams
 * @property {string} to
 * @property {string} body
 *
 * @typedef {Object} SendButtonsParams
 * @property {string} to
 * @property {string} body
 * @property {{id: string, title: string}[]} buttons - up to 3; title max 20 characters
 *
 * @typedef {Object} ListRow
 * @property {string} id
 * @property {string} title
 * @property {string} [description]
 *
 * @typedef {Object} SendListParams
 * @property {string} to
 * @property {string} body
 * @property {string} buttonText - the label on the button that opens the list
 * @property {ListRow[]} rows - up to 10 total
 *
 * @typedef {Object} SendResult
 * @property {boolean} success
 * @property {string} [messageId]
 * @property {string} [error]
 */
class WhatsappProvider {
  /**
   * A business-initiated message — the ONLY way to message someone who hasn't messaged you in
   * the last 24 hours. The template must already be created and Meta-approved; free text is
   * never accepted here (see sendText for the one case where free text IS allowed).
   * @param {SendTemplateParams} params
   * @returns {Promise<SendResult>}
   */
  async sendTemplate(params) {
    throw new Error('WhatsappProvider.sendTemplate not implemented');
  }

  /**
   * Free-form text — only deliverable within 24 hours of the customer's own last message to
   * you (Meta silently fails this outside that window). Never use this for a notification the
   * customer didn't ask for first; use sendTemplate instead.
   * @param {SendTextParams} params
   * @returns {Promise<SendResult>}
   */
  async sendText(params) {
    throw new Error('WhatsappProvider.sendText not implemented');
  }

  /**
   * Up to 3 tappable quick-reply buttons under a message — same 24-hour-window rule as sendText.
   * @param {SendButtonsParams} params
   * @returns {Promise<SendResult>}
   */
  async sendButtons(params) {
    throw new Error('WhatsappProvider.sendButtons not implemented');
  }

  /**
   * A tappable list of up to 10 options under a message — same 24-hour-window rule as sendText.
   * @param {SendListParams} params
   * @returns {Promise<SendResult>}
   */
  async sendList(params) {
    throw new Error('WhatsappProvider.sendList not implemented');
  }
}

module.exports = WhatsappProvider;
