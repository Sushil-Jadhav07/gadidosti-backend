const pool = require('../config/db');

// GPS owner app's GET /api/announcements — notices from the GadiDost team, newest first.
class AnnouncementModel {
  static async findAll({ limit = 50 } = {}) {
    const result = await pool.query(`SELECT * FROM announcements ORDER BY created_at DESC LIMIT $1`, [limit]);
    return result.rows;
  }

  static async create({ title, body, createdBy }) {
    const result = await pool.query(
      `INSERT INTO announcements (title, body, created_by) VALUES ($1,$2,$3) RETURNING *`,
      [title, body, createdBy || null]
    );
    return result.rows[0];
  }

  static async delete(id) {
    const result = await pool.query(`DELETE FROM announcements WHERE id = $1 RETURNING id`, [id]);
    return result.rows[0] || null;
  }
}

module.exports = AnnouncementModel;
