const pool = require('../config/db');

// Message-by-message log — see migrate.js's comment. Written by two places only: the inbound
// webhook (src/controllers/whatsapp.controller.js) and the outbound logging wrapper around
// every provider send (src/providers/whatsapp/index.js) — nowhere else needs to touch this.
class WhatsappMessageModel {
  static async logInbound({ phone, messageType, body, meta }) {
    return this._insert({ phone, direction: 'inbound', messageType, body, meta });
  }

  static async logOutbound({ phone, messageType, body, meta }) {
    return this._insert({ phone, direction: 'outbound', messageType, body, meta });
  }

  static async _insert({ phone, direction, messageType, body, meta }) {
    const result = await pool.query(
      `INSERT INTO whatsapp_messages (phone, direction, message_type, body, meta)
       VALUES ($1,$2,$3,$4,$5) RETURNING *`,
      [phone, direction, messageType || null, body || null, meta ? JSON.stringify(meta) : null]
    );
    return result.rows[0];
  }

  // Full transcript for one phone, oldest first (how a chat thread reads top to bottom).
  static async findByPhone(phone, { limit = 500 } = {}) {
    const result = await pool.query(
      `SELECT * FROM whatsapp_messages WHERE phone = $1 ORDER BY created_at ASC LIMIT $2`,
      [phone, limit]
    );
    return result.rows;
  }

  // Admin conversation list — one row per phone that's ever messaged, newest activity first,
  // with a client account's name joined in when the phone matches a registered user (same
  // convention as every other WhatsApp-facing lookup in this app — matched by phone, not FK).
  static async listConversations({ search, limit = 100 } = {}) {
    const params = [];
    let searchClause = '';
    if (search) {
      params.push(`%${search}%`);
      searchClause = `WHERE sub.phone ILIKE $${params.length} OR sub.client_name ILIKE $${params.length}`;
    }
    params.push(limit);

    const result = await pool.query(
      `SELECT sub.* FROM (
         SELECT DISTINCT ON (wm.phone)
           wm.phone, wm.body AS last_message, wm.direction AS last_direction,
           wm.message_type AS last_message_type, wm.created_at AS last_message_at,
           u.name AS client_name,
           wc.handled_by_admin, admin_u.name AS handled_by_name,
           (SELECT COUNT(*) FROM whatsapp_messages w2 WHERE w2.phone = wm.phone) AS message_count
         FROM whatsapp_messages wm
         LEFT JOIN users u ON u.phone = wm.phone
         LEFT JOIN whatsapp_conversations wc ON wc.phone = wm.phone
         LEFT JOIN users admin_u ON admin_u.id = wc.handled_by_user_id
         ORDER BY wm.phone, wm.created_at DESC
       ) sub
       ${searchClause}
       ORDER BY sub.last_message_at DESC
       LIMIT $${params.length}`,
      params
    );
    return result.rows;
  }
}

module.exports = WhatsappMessageModel;
