const pool = require('../config/db');

// One row per sender phone number, tracking where that conversation is in the booking-request
// flow (see src/services/whatsappBookingBot.js) across separate, stateless webhook deliveries —
// each incoming WhatsApp message is its own independent POST, this is the only thing tying a
// sequence of them back together into one conversation.
class WhatsappConversationModel {
  static async findByPhone(phone) {
    const result = await pool.query(`SELECT * FROM whatsapp_conversations WHERE phone = $1`, [phone]);
    return result.rows[0] || null;
  }

  // Create-if-missing, otherwise leave the existing row untouched — callers that want to
  // advance the conversation use `save` below instead. `created` tells the caller whether this
  // is a brand new conversation (so it should send the greeting and wait for the next message
  // as the real first answer) vs. an in-progress one (process this message against `step`).
  static async findOrCreate(phone) {
    const existing = await this.findByPhone(phone);
    if (existing) return { conversation: existing, created: false };
    const result = await pool.query(
      `INSERT INTO whatsapp_conversations (phone) VALUES ($1)
       ON CONFLICT (phone) DO UPDATE SET phone = EXCLUDED.phone
       RETURNING *`,
      [phone]
    );
    return { conversation: result.rows[0], created: true };
  }

  // Advances the conversation — `data` is merged (not replaced) so each step only needs to pass
  // the one new answer it collected, never the whole history back.
  static async save(phone, { step, data, bookingId }) {
    const result = await pool.query(
      `UPDATE whatsapp_conversations
       SET step = COALESCE($2, step),
           data = data || COALESCE($3::jsonb, '{}'::jsonb),
           booking_id = COALESCE($4, booking_id),
           updated_at = NOW()
       WHERE phone = $1
       RETURNING *`,
      [phone, step || null, data ? JSON.stringify(data) : null, bookingId || null]
    );
    return result.rows[0] || null;
  }

  // Back to square one — used both for an explicit "Start Over" reply and for a sender whose
  // last conversation already completed messaging in again to start a brand new booking.
  static async reset(phone) {
    const result = await pool.query(
      `UPDATE whatsapp_conversations
       SET step = 'awaiting_pickup', data = '{}'::jsonb, booking_id = NULL, updated_at = NOW()
       WHERE phone = $1
       RETURNING *`,
      [phone]
    );
    return result.rows[0] || null;
  }

  // Pauses the bot entirely for this phone — whatsappBookingBot.js's handleIncomingMessage
  // checks this before anything else. Upserts (not just update) so an admin can take over a
  // phone that's never messaged the bot at all. Existing step/data is left untouched — pausing
  // doesn't erase whatever the bot had already collected.
  static async takeOver(phone, userId) {
    const result = await pool.query(
      `INSERT INTO whatsapp_conversations (phone, handled_by_admin, handled_by_user_id, handled_at)
       VALUES ($1, true, $2, NOW())
       ON CONFLICT (phone) DO UPDATE SET handled_by_admin = true, handled_by_user_id = $2, handled_at = NOW(), updated_at = NOW()
       RETURNING *`,
      [phone, userId]
    );
    return result.rows[0];
  }

  // Hands control back to the bot — also resets to a clean slate (same as reset()) so the next
  // customer message starts a fresh flow rather than resuming a step from before the takeover; a
  // human conversation and the bot's own scripted flow shouldn't be stitched together.
  static async release(phone) {
    const result = await pool.query(
      `UPDATE whatsapp_conversations
       SET handled_by_admin = false, handled_by_user_id = NULL, handled_at = NULL,
           step = 'awaiting_pickup', data = '{}'::jsonb, booking_id = NULL, updated_at = NOW()
       WHERE phone = $1
       RETURNING *`,
      [phone]
    );
    return result.rows[0] || null;
  }
}

module.exports = WhatsappConversationModel;
