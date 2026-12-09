const pool = require('../config/db');

class UserModel {
  // Active staff accounts specifically granted one page_permissions entry — e.g. WhatsApp
  // "Talk to Support" notifications only going to admins + whichever staff have been granted
  // the 'support' permission via Users.jsx's existing page-access editor (not a full admin
  // dashboard page, just reused as a plain permission flag — see adminPages.js).
  static async findStaffWithPagePermission(pageKey) {
    const result = await pool.query(
      `SELECT id, name, phone FROM users
       WHERE role = 'staff' AND status <> 'inactive' AND page_permissions @> $1::jsonb`,
      [JSON.stringify([pageKey])]
    );
    return result.rows;
  }

  // Create admin user (active + verified immediately, no OTP needed)
  static async createAdmin({ name, email, phone, passwordHash, role = 'admin' }) {
    const result = await pool.query(
      `INSERT INTO users (name, email, phone, password_hash, role, status, is_phone_verified, is_email_verified)
       VALUES ($1, $2, $3, $4, $5, 'active', true, true)
       RETURNING id, name, email, phone, role, status, is_phone_verified, is_email_verified, created_at`,
      [name, email || null, phone, passwordHash, role]
    );
    return result.rows[0];
  }

  // Create new user
  // isPhoneVerified: true when the caller already confirmed this phone via a Firebase ID token
  // at registration time (see auth.controller.js's register) — false (the column default) for
  // any other path, so an account never claims a verified phone it never actually proved.
  static async create({ name, email, phone, passwordHash, role = 'client', isPhoneVerified = false }) {
    const result = await pool.query(
      `INSERT INTO users (name, email, phone, password_hash, role, status, is_email_verified, is_phone_verified)
       VALUES ($1, $2, $3, $4, $5, 'active', true, $6)
       RETURNING id, name, email, phone, role, status, is_phone_verified, is_email_verified, created_at`,
      [name, email || null, phone, passwordHash, role, isPhoneVerified]
    );
    return result.rows[0];
  }

  // Heartbeat for the single-active-session staleness check (auth.controller.js's
  // rejectIfActiveSession) — touched on every authenticated driver request (auth.middleware.js),
  // fire-and-forget, never awaited by the request itself.
  static async touchLastActive(userId) {
    await pool.query(`UPDATE users SET last_active_at = NOW() WHERE id = $1`, [userId]);
  }

  static async getLastActiveAt(userId) {
    const result = await pool.query(`SELECT last_active_at FROM users WHERE id = $1`, [userId]);
    return result.rows[0]?.last_active_at || null;
  }

  // Find by ID
  static async findById(id) {
    const result = await pool.query(
      `SELECT id, name, email, phone, role, status, is_phone_verified, is_email_verified,
              profile_image, address, company_name, kyc_status, last_login_at, created_at, updated_at,
              sessions_valid_after, page_permissions, billing_type
       FROM users WHERE id = $1`,
      [id]
    );
    return result.rows[0] || null;
  }

  // Authenticated change-password (POST /api/auth/change-password) — findById deliberately
  // never returns password_hash (every response built off it is sent straight back to the
  // client), so this is its own narrow lookup, used nowhere else.
  static async findByIdWithPassword(id) {
    const result = await pool.query(`SELECT id, password_hash FROM users WHERE id = $1`, [id]);
    return result.rows[0] || null;
  }

  // Stamped with NOW() by a force-logout (admin's own, or a broker's on their driver) — see
  // auth.middleware.js's authenticate, which rejects any access token issued before this,
  // forcing a fresh login immediately instead of waiting out the token's own ~7-day expiry.
  static async markSessionsReset(id) {
    await pool.query(`UPDATE users SET sessions_valid_after = NOW() WHERE id = $1`, [id]);
  }

  // Find by phone (includes password hash for auth)
  static async findByPhone(phone) {
    const result = await pool.query(
      `SELECT id, name, email, phone, password_hash, role, status,
              is_phone_verified, is_email_verified, last_login_at
       FROM users WHERE phone = $1`,
      [phone]
    );
    return result.rows[0] || null;
  }

  // Find by phone, safe fields only (no password_hash) — used for broker/admin lookups, not auth.
  static async findByPhonePublic(phone) {
    const result = await pool.query(
      `SELECT id, name, phone, email, role, kyc_status FROM users WHERE phone = $1`,
      [phone]
    );
    return result.rows[0] || null;
  }

  // Find by Google ID (includes password_hash and status for auth)
  static async findByGoogleId(googleId) {
    const result = await pool.query(
      `SELECT id, name, email, phone, password_hash, role, status,
              is_phone_verified, is_email_verified, google_id, auth_provider, last_login_at
       FROM users WHERE google_id = $1`,
      [googleId]
    );
    return result.rows[0] || null;
  }

  // Create a user from Google Sign-In (active immediately, no OTP needed)
  static async createGoogleUser({ name, email, googleId, profileImage, role = 'client' }) {
    const result = await pool.query(
      `INSERT INTO users (name, email, google_id, profile_image, role, status, auth_provider, is_phone_verified, is_email_verified)
       VALUES ($1, $2, $3, $4, $5, 'active', 'google', false, true)
       RETURNING id, name, email, phone, role, status, is_phone_verified, is_email_verified,
                 profile_image, google_id, auth_provider, created_at`,
      [name, email, googleId, profileImage || null, role]
    );
    return result.rows[0];
  }

  // Link a Google account to an existing phone-registered user
  static async linkGoogleAccount(id, { googleId, profileImage }) {
    const result = await pool.query(
      `UPDATE users
       SET google_id = $1,
           auth_provider = CASE WHEN auth_provider = 'phone' THEN 'both' ELSE auth_provider END,
           is_email_verified = true,
           profile_image = COALESCE(profile_image, $2),
           updated_at = NOW()
       WHERE id = $3
       RETURNING id, name, email, phone, role, status, is_phone_verified, is_email_verified,
                 profile_image, google_id, auth_provider, created_at`,
      [googleId, profileImage || null, id]
    );
    return result.rows[0] || null;
  }

  // Find by email
  static async findByEmail(email) {
    const result = await pool.query(
      `SELECT id, name, email, phone, password_hash, role, status,
              is_phone_verified, is_email_verified, last_login_at, page_permissions
       FROM users WHERE email = $1`,
      [email]
    );
    return result.rows[0] || null;
  }

  // Update last login
  static async updateLastLogin(id) {
    await pool.query(
      `UPDATE users SET last_login_at = NOW() WHERE id = $1`,
      [id]
    );
  }

  // Verify phone
  static async verifyPhone(phone) {
    const result = await pool.query(
      `UPDATE users SET is_phone_verified = true, status = 'active', updated_at = NOW()
       WHERE phone = $1
       RETURNING id, name, email, phone, role, status, is_phone_verified`,
      [phone]
    );
    return result.rows[0] || null;
  }

  // Update profile
  // phone is editable here too now — if it's actually changing (not just resubmitted as-is),
  // is_phone_verified resets to false in the same statement, since the new number hasn't gone
  // through OTP/Firebase verification yet. Same no-reverification-required pattern as email
  // changes already use (no separate confirm step), just with that one flag kept honest.
  static async updateProfile(id, { name, email, phone, profileImage, address, companyName }) {
    const result = await pool.query(
      `UPDATE users
       SET name = COALESCE($1, name),
           email = COALESCE($2, email),
           profile_image = COALESCE($3, profile_image),
           address = COALESCE($4, address),
           company_name = COALESCE($5, company_name),
           phone = COALESCE($6, phone),
           is_phone_verified = CASE WHEN $6 IS NOT NULL AND $6 <> phone THEN false ELSE is_phone_verified END,
           updated_at = NOW()
       WHERE id = $7
       RETURNING id, name, email, phone, role, status, is_phone_verified, is_email_verified,
                 profile_image, address, company_name, updated_at`,
      [name, email, profileImage, address, companyName, phone, id]
    );
    return result.rows[0] || null;
  }

  // Update password
  static async updatePassword(id, passwordHash) {
    await pool.query(
      `UPDATE users SET password_hash = $1, updated_at = NOW() WHERE id = $2`,
      [passwordHash, id]
    );
  }

  // Update status (admin)
  static async updateStatus(id, status) {
    const result = await pool.query(
      `UPDATE users SET status = $1, updated_at = NOW()
       WHERE id = $2
       RETURNING id, name, email, phone, role, status, updated_at`,
      [status, id]
    );
    return result.rows[0] || null;
  }

  // Which admin-dashboard pages a 'staff'/'gps_owner' account can use — see
  // auth.middleware.js's requireAdminPage. role guard is defensive: this column is a no-op for
  // 'admin' anyway (never checked), but should never silently get set on one by mistake.
  static async updatePagePermissions(id, pages) {
    const result = await pool.query(
      `UPDATE users SET page_permissions = $1::jsonb, updated_at = NOW()
       WHERE id = $2 AND role IN ('staff', 'gps_owner')
       RETURNING id, name, email, phone, role, page_permissions, updated_at`,
      [JSON.stringify(pages), id]
    );
    return result.rows[0] || null;
  }

  // Hard delete (admin) — actually removes the row, not just a status flip, so the same
  // email/phone is immediately free to register again (findByEmail/findByPhone simply won't find
  // a row that no longer exists). This cascades per the FK delete rules on every table that
  // references users.id — bookings.client_id, trucks.broker_id, driver_profiles/broker_profiles,
  // kyc_submissions, kyc_files, chat_threads/chat_messages, wallets, etc. are all ON DELETE
  // CASCADE — so deleting a user with real history (bookings, a fleet, chats) deletes that
  // history too, permanently. deleteUser (user.controller.js) and deleteAccountFromRequest
  // (legalPage.controller.js) — the only two callers — are both an admin's deliberate final
  // confirmation to remove an account, not a casual action, which is what makes this acceptable
  // here despite the blast radius.
  static async delete(id) {
    await pool.query(`DELETE FROM users WHERE id = $1`, [id]);
  }

  // KYC-verified, active brokers — used to broadcast a new booking's job request to
  // everyone eligible to accept it (there's no broker-selection step in the client app).
  static async findActiveBrokers() {
    const result = await pool.query(
      `SELECT id FROM users WHERE role = 'broker' AND status = 'active' AND kyc_status = 'verified'`
    );
    return result.rows.map((row) => row.id);
  }

  // List users with filters + pagination (admin)
  static async findAll({ role, status, kycStatus, search, page = 1, limit = 10 }) {
    const offset = (page - 1) * limit;
    const conditions = [];
    const params = [];
    let idx = 1;

    if (role) {
      conditions.push(`role = $${idx++}`);
      params.push(role);
    }
    if (status) {
      conditions.push(`status = $${idx++}`);
      params.push(status);
    } else {
      // 'inactive' is exclusively how deleteUser soft-deletes an account (status set to
      // 'inactive', row never actually removed) — there's no admin action anywhere that sets a
      // user to 'inactive' any other way. Without this, a "deleted" user kept reappearing in the
      // default (no status filter) list on the next fetch — looking exactly like the delete
      // hadn't done anything — since nothing ever excluded that status before. Still visible by
      // explicitly filtering to status=inactive, so nothing is actually hidden/lost.
      conditions.push(`status <> 'inactive'`);
    }
    if (kycStatus) {
      conditions.push(`kyc_status = $${idx++}`);
      params.push(kycStatus);
    }
    if (search) {
      conditions.push(`(name ILIKE $${idx} OR email ILIKE $${idx} OR phone ILIKE $${idx})`);
      params.push(`%${search}%`);
      idx++;
    }

    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

    const countResult = await pool.query(
      `SELECT COUNT(*) FROM users ${where}`,
      params
    );
    const total = parseInt(countResult.rows[0].count);

    const usersResult = await pool.query(
      `SELECT id, name, email, phone, role, status, is_phone_verified, is_email_verified,
              profile_image, kyc_status, last_login_at, created_at, updated_at, page_permissions,
              billing_type, credit_limit
       FROM users ${where}
       ORDER BY created_at DESC
       LIMIT $${idx} OFFSET $${idx + 1}`,
      [...params, limit, offset]
    );

    return {
      users: usersResult.rows,
      total,
      page: parseInt(page),
      limit: parseInt(limit),
      total_pages: Math.ceil(total / limit),
    };
  }

  // Per-person commission override (NULL = use admin_settings.commission_rate, the global
  // default) — see trip.controller.js's resolveCommissionRate, the only consumer. Not part of
  // findById's SELECT since it's only needed at trip-completion time, not on every authenticated
  // request.
  static async getCommissionRate(userId) {
    const result = await pool.query(`SELECT commission_rate FROM users WHERE id = $1`, [userId]);
    return result.rows[0]?.commission_rate ?? null;
  }

  // rate: a number to set an override, or null to clear it (fall back to the global default).
  static async setCommissionRate(userId, rate) {
    const result = await pool.query(
      `UPDATE users SET commission_rate = $1, updated_at = NOW() WHERE id = $2 AND role IN ('driver', 'broker')
       RETURNING id, name, role, commission_rate`,
      [rate, userId]
    );
    return result.rows[0] || null;
  }

  // Only queried at booking-creation time (the credit-limit check), not part of findById's hot
  // path — same reasoning as getCommissionRate above.
  static async getBillingInfo(userId) {
    const result = await pool.query(`SELECT billing_type, credit_limit FROM users WHERE id = $1`, [userId]);
    return result.rows[0] || null;
  }

  // Admin flips a client prepaid <-> postpaid, setting/clearing their credit limit in the same
  // call. creditLimit is required when switching to postpaid (the admin UI prompts for it,
  // defaulting to ₹50,000) but harmless to pass null when switching back to prepaid.
  static async setBillingType(userId, { billingType, creditLimit }) {
    const result = await pool.query(
      `UPDATE users SET billing_type = $1, credit_limit = $2, updated_at = NOW()
       WHERE id = $3 AND role = 'client'
       RETURNING id, name, billing_type, credit_limit`,
      [billingType, creditLimit ?? null, userId]
    );
    return result.rows[0] || null;
  }
}

module.exports = UserModel;
