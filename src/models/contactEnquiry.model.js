const pool = require('../config/db');

class ContactEnquiryModel {
  static async create({ fullName, email, phone, companyName, enquiryType, message }) {
    const result = await pool.query(
      `INSERT INTO contact_enquiries (full_name, email, phone, company_name, enquiry_type, message)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING *`,
      [fullName, email, phone, companyName || null, enquiryType, message]
    );
    return result.rows[0];
  }

  static async findById(id) {
    const result = await pool.query(`SELECT * FROM contact_enquiries WHERE id = $1`, [id]);
    return result.rows[0] || null;
  }

  // Admin-only listing — newest first so a fresh lead is never buried under old ones.
  static async findAll({ status, page = 1, limit = 20 } = {}) {
    const params = [];
    let where = '';
    if (status) {
      params.push(status);
      where = `WHERE status = $${params.length}`;
    }
    const offset = (page - 1) * limit;
    const listParams = [...params, limit, offset];
    const [items, count] = await Promise.all([
      pool.query(
        `SELECT * FROM contact_enquiries ${where} ORDER BY created_at DESC LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
        listParams
      ),
      pool.query(`SELECT COUNT(*) FROM contact_enquiries ${where}`, params),
    ]);
    return { items: items.rows, total: parseInt(count.rows[0].count, 10) };
  }

  static async updateStatus(id, status) {
    const result = await pool.query(
      `UPDATE contact_enquiries SET status = $1, updated_at = NOW() WHERE id = $2 RETURNING *`,
      [status, id]
    );
    return result.rows[0] || null;
  }
}

module.exports = ContactEnquiryModel;
