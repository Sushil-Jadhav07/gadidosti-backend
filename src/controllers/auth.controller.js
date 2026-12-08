const bcrypt = require('bcryptjs');
const { getFirebaseAdminApp } = require('../config/firebaseAdmin');
const { verifyGoogleIdToken } = require('../utils/googleClient');
const UserModel = require('../models/user.model');
const TruckModel = require('../models/truck.model');
const OtpModel = require('../models/otp.model');
const RefreshTokenModel = require('../models/refreshToken.model');
const AuditLogModel = require('../models/auditLog.model');
const { generateAccessToken, generateRefreshToken, verifyRefreshToken, hashToken, generateOTP } = require('../utils/jwt');
const { successResponse, errorResponse } = require('../utils/response');
const logger = require('../utils/logger');
const { getSmsProvider } = require('../providers/sms');
const { getIO } = require('../realtime/socket');
const pool = require('../config/db');
const { notifyAdminOfNewAccount, sendWelcomeEmailIfFirstLogin } = require('../utils/accountEmails');

const smsProvider = getSmsProvider();

// Single-active-session enforcement — driver accounts only — final design (fourth pass).
// v1 blocked the second login with a 409 and did nothing else; its problem was purely
// operational (an abandoned old session with no clean logout could lock an account out of
// logging in anywhere for up to 30 days — see forceLogoutUser/the SQL note in
// DRIVER_SESSION_AND_OFFLINE_RULES.md for the escape hatches that exist because of that). v2
// flipped it around entirely — new login always succeeds, old session gets silently kicked out
// — but that's the wrong shape for this: the FIRST device is the legitimate one and shouldn't
// ever be force-logged-out by someone else attempting to log in. v3 added the real-time alert
// below but still covered broker accounts too, which brokers routinely hit in normal use
// (switching between a laptop and a phone) with no fleet/truck-sharing reason a driver has to
// only ever be logged in once — scoped down to drivers only here.
//
// The second login attempt is BLOCKED (nothing about the existing session changes, no token
// revoked, no forced logout), and the existing session gets a real-time, single-acknowledgment
// security alert that someone just tried. It's purely informational — "someone tried to use
// your account from elsewhere" — not an action the first device needs to respond to.
//
// v4 (this pass) adds a staleness window: the old session only actually blocks a new login if
// it's been active — made an authenticated request (see auth.middleware.js's touchLastActive
// call) — within the last STALE_SESSION_MS. A driver who closed the app, lost their phone, or
// just went out of signal range stops blocking their own re-login elsewhere after a minute,
// instead of needing to wait out the refresh token's full 30-day life or contact support.
const SINGLE_SESSION_ROLES = ['driver'];
const STALE_SESSION_MS = 60 * 1000;
const ACTIVE_SESSION_MESSAGE =
  'This account is already logged in on another device. Log out there first, or contact support to reset your session.';

// Returns true if this login attempt should be blocked (and, as a side effect, alerts the
// existing session if so). Returns a boolean rather than throwing for the same reason as
// before — the global error handler swaps thrown errors' messages for a generic "Internal
// server error" in production (see errorHandler.middleware.js), which would swallow this
// specific, safe-to-show message.
const rejectIfActiveSession = async (user) => {
  // Off outside production — local/staging testing routinely needs the same driver account
  // logged in on more than one device at once (two browser tabs, an emulator plus a real
  // phone, etc.), and this block has no useful purpose there. Same NODE_ENV convention already
  // used for dev_otp below.
  if (process.env.NODE_ENV !== 'production') return false;
  if (!SINGLE_SESSION_ROLES.includes(user.role)) return false;
  const active = await RefreshTokenModel.findActiveForUser(user.id);
  if (!active) return false;

  const lastActive = await UserModel.getLastActiveAt(user.id);
  const staleMs = lastActive ? Date.now() - new Date(lastActive).getTime() : Infinity;
  if (staleMs > STALE_SESSION_MS) return false;

  getIO()?.to(`user:${user.id}`).emit('login-attempt-alert', {
    message: 'Someone just tried to log in to your account from another device. If this wasn\'t you, please contact support.',
  });
  logger.info(`Blocked login for ${user.role} ${user.id} — already has an active session`);
  return true;
};

// Mandatory for every client/broker/driver registration — the same Firebase Phone Auth flow
// already used for OTP login (see firebasePhoneLogin below), just required UP FRONT here
// instead of optional. Verifies the ID token proves ownership of EXACTLY the phone number being
// registered — a token for a different number is rejected, not silently swapped in, so someone
// can't verify their own phone and then register a different one on the strength of it. Returns
// null on success, or an [status, message, errorData] tuple to pass straight to errorResponse.
const verifyRegistrationPhone = async (idToken, submittedPhone) => {
  if (!idToken) {
    return [422, 'Phone verification is required to register', { code: 'PHONE_VERIFICATION_REQUIRED' }];
  }
  let decoded;
  try {
    decoded = await getFirebaseAdminApp().auth().verifyIdToken(idToken);
  } catch (err) {
    logger.warn(`Registration Firebase token verification failed: ${err.message}`);
    return [401, 'Invalid or expired phone verification', { code: 'PHONE_VERIFICATION_INVALID' }];
  }
  const verifiedPhone = decoded.phone_number?.replace(/^\+91/, '');
  if (!verifiedPhone || verifiedPhone !== submittedPhone) {
    return [422, 'The verified phone number does not match the phone number entered', { code: 'PHONE_VERIFICATION_MISMATCH' }];
  }
  return null;
};

// ─── POST /api/auth/register ─────────────────────────────────────────────────
const register = async (req, res, next) => {
  try {
    const { name, phone, email, password, role = 'client', id_token } = req.body;

    const phoneError = await verifyRegistrationPhone(id_token, phone);
    if (phoneError) return errorResponse(res, ...phoneError);

    const existingPhone = await UserModel.findByPhone(phone);
    if (existingPhone) return errorResponse(res, 409, 'Phone number already registered');

    if (email) {
      const existingEmail = await UserModel.findByEmail(email);
      if (existingEmail) return errorResponse(res, 409, 'Email address already registered');
    }

    const passwordHash = await bcrypt.hash(password, 12);
    const user = await UserModel.create({ name, phone, email, passwordHash, role, isPhoneVerified: true });
    notifyAdminOfNewAccount(user);

    await AuditLogModel.log({
      userId: user.id,
      action: 'USER_REGISTER',
      entity: 'users',
      entityId: user.id,
      meta: { role, phone },
      ipAddress: req.ip,
    });

    logger.info(`New user registered: ${phone} [${role}]`);
    return successResponse(res, 201, 'Registration successful. You can now log in.', { user });
  } catch (err) {
    next(err);
  }
};

// ─── POST /api/auth/register/driver ──────────────────────────────────────────
// Self-service signup for an independent owner-operator driver — one call creates the user
// account, their driver profile, and their own truck (full details, not just the
// registration number) together. trucks.broker_id and driver_profiles.broker_id are NOT NULL
// platform-wide (every truck/driver belongs to some broker's fleet), so a driver signing up
// with no broker context is modeled as their own one-person fleet: broker_id on both new rows
// is set to the new user's own id, not left null or requiring a broker selection on this form.
const registerDriverWithTruck = async (req, res, next) => {
  try {
    const {
      name, phone, email, password, registration,
      category, capacity, make, year, insurance_expiry, id_token,
    } = req.body;

    const phoneError = await verifyRegistrationPhone(id_token, phone);
    if (phoneError) return errorResponse(res, ...phoneError);

    const existingPhone = await UserModel.findByPhone(phone);
    if (existingPhone) return errorResponse(res, 409, 'Phone number already registered');

    const existingEmail = await UserModel.findByEmail(email);
    if (existingEmail) return errorResponse(res, 409, 'Email address already registered');

    const existingTruck = await TruckModel.findByRegistration(registration);
    if (existingTruck) return errorResponse(res, 409, 'A truck with this registration already exists');

    const passwordHash = await bcrypt.hash(password, 12);

    const client = await pool.connect();
    let user;
    let truck;
    try {
      await client.query('BEGIN');

      const userResult = await client.query(
        `INSERT INTO users (name, email, phone, password_hash, role, status, is_email_verified, is_phone_verified)
         VALUES ($1, $2, $3, $4, 'driver', 'active', true, true)
         RETURNING id, name, email, phone, role, status, kyc_status, created_at`,
        [name, email, phone, passwordHash]
      );
      user = userResult.rows[0];

      const truckResult = await client.query(
        `INSERT INTO trucks (broker_id, driver_id, registration, category, capacity, make, year, insurance_expiry)
         VALUES ($1, $1, $2, $3, $4, $5, $6, $7)
         RETURNING id, registration, category, capacity, make, year, insurance_expiry, status, created_at`,
        [user.id, registration, category, capacity, make || null, year || null, insurance_expiry || null]
      );
      truck = truckResult.rows[0];

      await client.query(
        `INSERT INTO driver_profiles (user_id, broker_id, truck_id) VALUES ($1, $1, $2)`,
        [user.id, truck.id]
      );

      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
    notifyAdminOfNewAccount(user);

    await AuditLogModel.log({
      userId: user.id,
      action: 'DRIVER_SELF_REGISTERED',
      entity: 'users',
      entityId: user.id,
      meta: { phone, registration, category },
      ipAddress: req.ip,
    });

    logger.info(`Driver self-registered with own truck: ${user.id} (${registration})`);
    return successResponse(res, 201, 'Registration successful. You can now log in.', {
      user,
      truck,
    });
  } catch (err) {
    next(err);
  }
};

// ─── POST /api/auth/login (unified — all roles) ─────────────────────────────
const login = async (req, res, next) => {
  try {
    const { email, phone, password } = req.body;

    let user;
    if (email) {
      user = await UserModel.findByEmail(email);
    } else if (phone) {
      user = await UserModel.findByPhone(phone);
    }

    if (!user) return errorResponse(res, 401, 'Invalid credentials');

    if (user.status === 'blocked')  return errorResponse(res, 403, 'Your account has been blocked. Contact support.');
    if (user.status === 'inactive') return errorResponse(res, 403, 'Account is inactive');

    const isPasswordValid = await bcrypt.compare(password, user.password_hash);
    if (!isPasswordValid) return errorResponse(res, 401, 'Invalid credentials');

    if (await rejectIfActiveSession(user)) return errorResponse(res, 409, ACTIVE_SESSION_MESSAGE);

    const tokenPayload = { id: user.id, role: user.role, phone: user.phone };
    const accessToken  = generateAccessToken(tokenPayload);
    const refreshToken = generateRefreshToken(tokenPayload);
    const tokenHash    = hashToken(refreshToken);

    await RefreshTokenModel.create({
      userId: user.id,
      tokenHash,
      userAgent: req.headers['user-agent'],
      ipAddress: req.ip,
    });

    sendWelcomeEmailIfFirstLogin(user);
    await UserModel.updateLastLogin(user.id);

    await AuditLogModel.log({
      userId: user.id,
      action: user.role === 'admin' ? 'ADMIN_LOGIN' : 'USER_LOGIN',
      entity: 'users',
      entityId: user.id,
      meta: { role: user.role },
      ipAddress: req.ip,
    });

    const { password_hash, ...safeUser } = user;
    logger.info(`Login: ${email || phone} [${user.role}]`);

    return successResponse(res, 200, 'Login successful', {
      user: safeUser,
      tokens: {
        access_token:  accessToken,
        refresh_token: refreshToken,
        token_type:    'Bearer',
        expires_in:    process.env.JWT_EXPIRES_IN || '7d',
      },
    });
  } catch (err) {
    next(err);
  }
};

// ─── POST /api/auth/admin/register ───────────────────────────────────────────
const registerAdmin = async (req, res, next) => {
  try {
    const { name, phone, email, password, role = 'admin' } = req.body;

    const existingPhone = await UserModel.findByPhone(phone);
    if (existingPhone) return errorResponse(res, 409, 'Phone number already registered');

    if (email) {
      const existingEmail = await UserModel.findByEmail(email);
      if (existingEmail) return errorResponse(res, 409, 'Email address already registered');
    }

    const passwordHash = await bcrypt.hash(password, 12);

    // Admin/staff/gps_owner accounts are created as active + verified immediately (no OTP
    // needed). 'staff' and 'gps_owner' are both page-permission-scoped the same way (see
    // requireAdminPage) — gps_owner has no deeper mechanical difference from staff, it's just
    // the label an admin picks when they intend to only ever grant the 'tracking' page.
    const result = await UserModel.createAdmin({ name, phone, email, passwordHash, role });
    notifyAdminOfNewAccount(result);

    const roleLabel = role === 'staff' ? 'Staff' : role === 'gps_owner' ? 'GPS Owner' : 'Admin';
    await AuditLogModel.log({
      userId: req.user.id,
      action: role === 'staff' ? 'STAFF_CREATED' : role === 'gps_owner' ? 'GPS_OWNER_CREATED' : 'ADMIN_CREATED',
      entity: 'users',
      entityId: result.id,
      meta: { created_by: req.user.email, role, new_user_email: email, new_user_phone: phone },
      ipAddress: req.ip,
    });

    logger.info(`New ${role} created by ${req.user.email}: ${email || phone}`);
    return successResponse(res, 201, `${roleLabel} account created successfully`, { user: result });
  } catch (err) {
    next(err);
  }
};

// ─── POST /api/auth/otp/send ─────────────────────────────────────────────────
const sendOtp = async (req, res, next) => {
  try {
    const { phone, purpose = 'login' } = req.body;

    const recentCount = await OtpModel.countRecent(phone, purpose, 10);
    if (recentCount >= 3) {
      return errorResponse(res, 429, 'Too many OTP requests. Please wait 10 minutes before trying again.');
    }

    if (purpose === 'login' || purpose === 'password_reset') {
      const user = await UserModel.findByPhone(phone);
      if (!user) return errorResponse(res, 404, 'No account found with this phone number');
      if (user.status === 'blocked') return errorResponse(res, 403, 'Account is blocked');
    }

    const otpCode = generateOTP();
    const expiryMinutes = parseInt(process.env.OTP_EXPIRY_MINUTES) || 10;
    await OtpModel.create({ phone, otpCode, purpose, expiryMinutes });

    await smsProvider.send({ phone, message: `Your SSK Logistics OTP for ${purpose} is ${otpCode}. Valid for ${expiryMinutes} minutes.` });

    return successResponse(res, 200, `OTP sent to ${phone}. Valid for ${expiryMinutes} minutes.`, {
      phone,
      purpose,
      expires_in_minutes: expiryMinutes,
      ...(process.env.NODE_ENV !== 'production' && { dev_otp: otpCode }),
    });
  } catch (err) {
    next(err);
  }
};

// ─── POST /api/auth/otp/verify ────────────────────────────────────────────────
const verifyOtp = async (req, res, next) => {
  try {
    const { phone, otp, purpose = 'login' } = req.body;

    const otpRecord = await OtpModel.findValid({ phone, otpCode: otp, purpose });
    if (!otpRecord) {
      await OtpModel.incrementAttempt(phone, purpose);
      return errorResponse(res, 400, 'Invalid or expired OTP');
    }

    await OtpModel.markUsed(otpRecord.id);

    const user = await UserModel.verifyPhone(phone);
    if (!user) return errorResponse(res, 404, 'User not found');

    if (purpose === 'login') {
      if (await rejectIfActiveSession(user)) return errorResponse(res, 409, ACTIVE_SESSION_MESSAGE);

      const tokenPayload = { id: user.id, role: user.role, phone: user.phone };
      const accessToken  = generateAccessToken(tokenPayload);
      const refreshToken = generateRefreshToken(tokenPayload);
      const tokenHash    = hashToken(refreshToken);

      await RefreshTokenModel.create({
        userId: user.id,
        tokenHash,
        userAgent: req.headers['user-agent'],
        ipAddress: req.ip,
      });

      await UserModel.updateLastLogin(user.id);
      await AuditLogModel.log({ userId: user.id, action: 'OTP_LOGIN', entity: 'users', entityId: user.id, ipAddress: req.ip });

      return successResponse(res, 200, 'OTP verified. Login successful.', {
        user,
        tokens: {
          access_token:  accessToken,
          refresh_token: refreshToken,
          token_type:    'Bearer',
          expires_in:    process.env.JWT_EXPIRES_IN || '7d',
        },
      });
    }

    await AuditLogModel.log({ userId: user.id, action: 'PHONE_VERIFIED', entity: 'users', entityId: user.id, ipAddress: req.ip });
    return successResponse(res, 200, 'Phone number verified successfully', { user });
  } catch (err) {
    next(err);
  }
};

// ─── POST /api/auth/forgot-password ──────────────────────────────────────────
const forgotPassword = async (req, res, next) => {
  try {
    const { phone } = req.body;

    const user = await UserModel.findByPhone(phone);
    if (!user) return errorResponse(res, 404, 'No account found with this phone number');
    if (user.status === 'blocked') return errorResponse(res, 403, 'Account is blocked. Contact support.');

    const recentCount = await OtpModel.countRecent(phone, 'password_reset', 10);
    if (recentCount >= 3) {
      return errorResponse(res, 429, 'Too many OTP requests. Please wait 10 minutes before trying again.');
    }

    const otpCode = generateOTP();
    const expiryMinutes = parseInt(process.env.OTP_EXPIRY_MINUTES) || 10;
    await OtpModel.create({ phone, otpCode, purpose: 'password_reset', expiryMinutes });

    // TODO: Integrate SMS provider (Twilio / MSG91 / Fast2SMS)
    logger.info(`Password reset OTP for ${phone}: ${otpCode}`);

    return successResponse(res, 200, `OTP sent to ${phone}. Valid for ${expiryMinutes} minutes.`, {
      phone,
      expires_in_minutes: expiryMinutes,
      ...(process.env.NODE_ENV !== 'production' && { dev_otp: otpCode }),
    });
  } catch (err) {
    next(err);
  }
};

// ─── POST /api/auth/reset-password ───────────────────────────────────────────
const resetPassword = async (req, res, next) => {
  try {
    const { phone, otp, new_password } = req.body;

    const otpRecord = await OtpModel.findValid({ phone, otpCode: otp, purpose: 'password_reset' });
    if (!otpRecord) {
      await OtpModel.incrementAttempt(phone, 'password_reset');
      return errorResponse(res, 400, 'Invalid or expired OTP');
    }

    const user = await UserModel.findByPhone(phone);
    if (!user) return errorResponse(res, 404, 'No account found with this phone number');

    await OtpModel.markUsed(otpRecord.id);

    const passwordHash = await bcrypt.hash(new_password, 12);
    await UserModel.updatePassword(user.id, passwordHash);

    // Revoke all existing refresh tokens for security
    await RefreshTokenModel.revokeAllForUser(user.id);

    await AuditLogModel.log({
      userId: user.id,
      action: 'PASSWORD_RESET',
      entity: 'users',
      entityId: user.id,
      ipAddress: req.ip,
    });

    logger.info(`Password reset successful for ${phone}`);
    return successResponse(res, 200, 'Password reset successful. Please login with your new password.');
  } catch (err) {
    next(err);
  }
};

// ─── POST /api/auth/change-password ───────────────────────────────────────────
// Authenticated (any role, including gps_owner — the GPS API spec's own request for this).
// Deliberately the simpler of the spec's two allowed behaviors ("or returns new tokens") rather
// than force-logging-out other devices via sessions_valid_after — that column rejects any
// token issued before the stamp (auth.middleware.js), which would also invalidate the very
// session making this request.
const changePassword = async (req, res, next) => {
  try {
    const { old_password, new_password } = req.body;
    if (!old_password || !new_password) return errorResponse(res, 400, 'old_password and new_password are required');
    if (String(new_password).length < 6) return errorResponse(res, 400, 'New password must be at least 6 characters');

    const user = await UserModel.findByIdWithPassword(req.user.id);
    if (!user?.password_hash) return errorResponse(res, 400, 'This account has no password set — use "Forgot password" instead');

    const isValid = await bcrypt.compare(old_password, user.password_hash);
    if (!isValid) return errorResponse(res, 400, 'Current password is incorrect');

    const passwordHash = await bcrypt.hash(new_password, 12);
    await UserModel.updatePassword(user.id, passwordHash);

    const tokenPayload = { id: req.user.id, role: req.user.role, phone: req.user.phone };
    const accessToken = generateAccessToken(tokenPayload);
    const refreshToken = generateRefreshToken(tokenPayload);
    await RefreshTokenModel.create({
      userId: req.user.id, tokenHash: hashToken(refreshToken),
      userAgent: req.headers['user-agent'], ipAddress: req.ip,
    });

    await AuditLogModel.log({ userId: req.user.id, action: 'PASSWORD_CHANGED', entity: 'users', entityId: req.user.id, ipAddress: req.ip });
    logger.info(`Password changed for user ${req.user.id}`);

    return successResponse(res, 200, 'Password changed successfully', { accessToken, refreshToken });
  } catch (err) {
    next(err);
  }
};

// ─── POST /api/auth/refresh-token ─────────────────────────────────────────────
const refreshToken = async (req, res, next) => {
  try {
    const { refresh_token } = req.body;

    let decoded;
    try {
      decoded = verifyRefreshToken(refresh_token);
    } catch {
      return errorResponse(res, 401, 'Invalid or expired refresh token');
    }

    const tokenHash = hashToken(refresh_token);
    const storedToken = await RefreshTokenModel.findValid(tokenHash);
    if (!storedToken) return errorResponse(res, 401, 'Refresh token revoked or not found');

    if (storedToken.status === 'blocked') return errorResponse(res, 403, 'Account is blocked');

    await RefreshTokenModel.revoke(tokenHash);

    const tokenPayload = { id: decoded.id, role: decoded.role, phone: decoded.phone };
    const newAccessToken  = generateAccessToken(tokenPayload);
    const newRefreshToken = generateRefreshToken(tokenPayload);
    const newTokenHash    = hashToken(newRefreshToken);

    await RefreshTokenModel.create({
      userId: decoded.id,
      tokenHash: newTokenHash,
      userAgent: req.headers['user-agent'],
      ipAddress: req.ip,
    });

    return successResponse(res, 200, 'Tokens refreshed', {
      tokens: {
        access_token:  newAccessToken,
        refresh_token: newRefreshToken,
        token_type:    'Bearer',
        expires_in:    process.env.JWT_EXPIRES_IN || '7d',
      },
    });
  } catch (err) {
    next(err);
  }
};

// ─── POST /api/auth/logout ────────────────────────────────────────────────────
const logout = async (req, res, next) => {
  try {
    const { refresh_token, all_devices = false } = req.body;

    if (all_devices) {
      await RefreshTokenModel.revokeAllForUser(req.user.id);
      await AuditLogModel.log({ userId: req.user.id, action: 'LOGOUT_ALL_DEVICES', entity: 'users', entityId: req.user.id, ipAddress: req.ip });
      return successResponse(res, 200, 'Logged out from all devices');
    }

    if (refresh_token) {
      const tokenHash = hashToken(refresh_token);
      await RefreshTokenModel.revoke(tokenHash);
    }

    await AuditLogModel.log({ userId: req.user.id, action: 'USER_LOGOUT', entity: 'users', entityId: req.user.id, ipAddress: req.ip });
    return successResponse(res, 200, 'Logged out successfully');
  } catch (err) {
    next(err);
  }
};

// ─── POST /api/auth/google ────────────────────────────────────────────────────
const googleSignIn = async (req, res, next) => {
  try {
    const { id_token, role = 'client' } = req.body;

    if (role === 'admin') {
      return errorResponse(res, 403, 'Admin accounts cannot use Google Sign-In');
    }

    let payload;
    try {
      payload = await verifyGoogleIdToken(id_token);
    } catch (err) {
      logger.warn(`Google token verification failed: ${err.message}`);
      return errorResponse(res, 401, 'Invalid or expired Google token');
    }

    const { googleId, email, emailVerified, name, picture } = payload;

    if (!emailVerified) {
      return errorResponse(res, 403, 'Your Google email is not verified');
    }

    let user;
    let isNewUser = false;

    user = await UserModel.findByGoogleId(googleId);

    if (!user && email) {
      const existing = await UserModel.findByEmail(email);
      if (existing) {
        user = await UserModel.linkGoogleAccount(existing.id, { googleId, profileImage: picture });
        await AuditLogModel.log({
          userId: user.id,
          action: 'GOOGLE_ACCOUNT_LINKED',
          entity: 'users',
          entityId: user.id,
          meta: { googleId, email },
          ipAddress: req.ip,
        });
      }
    }

    if (!user) {
      user = await UserModel.createGoogleUser({ name, email, googleId, profileImage: picture, role });
      isNewUser = true;
      notifyAdminOfNewAccount(user);
      await AuditLogModel.log({
        userId: user.id,
        action: 'GOOGLE_REGISTER',
        entity: 'users',
        entityId: user.id,
        meta: { role, googleId, email },
        ipAddress: req.ip,
      });
    }

    if (user.status === 'blocked') return errorResponse(res, 403, 'Your account has been blocked. Contact support.');
    if (user.status === 'inactive') return errorResponse(res, 403, 'Account is inactive');
    if (await rejectIfActiveSession(user)) return errorResponse(res, 409, ACTIVE_SESSION_MESSAGE);

    const tokenPayload = { id: user.id, role: user.role, phone: user.phone };
    const accessToken  = generateAccessToken(tokenPayload);
    const refreshTkn   = generateRefreshToken(tokenPayload);
    const tokenHash    = hashToken(refreshTkn);

    await RefreshTokenModel.create({
      userId: user.id,
      tokenHash,
      userAgent: req.headers['user-agent'],
      ipAddress: req.ip,
    });

    sendWelcomeEmailIfFirstLogin(user);
    await UserModel.updateLastLogin(user.id);

    await AuditLogModel.log({
      userId: user.id,
      action: 'GOOGLE_LOGIN',
      entity: 'users',
      entityId: user.id,
      meta: { role: user.role, googleId },
      ipAddress: req.ip,
    });

    const { password_hash, ...safeUser } = user;
    logger.info(`Google ${isNewUser ? 'register' : 'login'}: ${email} [${user.role}]`);

    return successResponse(res, isNewUser ? 201 : 200, isNewUser ? 'Account created via Google' : 'Login successful', {
      user: safeUser,
      is_new_user: isNewUser,
      needs_phone: !user.phone,
      tokens: {
        access_token:  accessToken,
        refresh_token: refreshTkn,
        token_type:    'Bearer',
        expires_in:    process.env.JWT_EXPIRES_IN || '7d',
      },
    });
  } catch (err) {
    next(err);
  }
};

// ─── POST /api/auth/firebase-login ────────────────────────────────────────────
// Phone + OTP login via Firebase Phone Authentication — the client/broker-driver apps call
// Firebase's own SDK directly (signInWithPhoneNumber + reCAPTCHA) to send and verify the OTP,
// entirely outside this backend; this endpoint only verifies the resulting Firebase ID token
// (proof the phone number really was confirmed) and issues our own session on top of it,
// exactly like every other login path here. Login-only, same as the existing OTP-login flow —
// 404s rather than creating an account if no user has this phone number yet.
const firebasePhoneLogin = async (req, res, next) => {
  try {
    const { id_token } = req.body;
    if (!id_token) return errorResponse(res, 422, 'id_token is required');

    let decoded;
    try {
      decoded = await getFirebaseAdminApp().auth().verifyIdToken(id_token);
    } catch (err) {
      logger.warn(`Firebase ID token verification failed: ${err.message}`);
      return errorResponse(res, 401, 'Invalid or expired verification token');
    }

    if (!decoded.phone_number) {
      return errorResponse(res, 401, 'This verification token has no verified phone number');
    }

    // Firebase returns E.164 (+91XXXXXXXXXX) — this app stores plain 10-digit Indian numbers
    // everywhere else (registration, OTP login, password reset), so strip the country code to
    // match the same column every other auth path looks up against.
    const phone = decoded.phone_number.replace(/^\+91/, '');

    const user = await UserModel.findByPhone(phone);
    if (!user) return errorResponse(res, 404, 'No account found with this phone number');
    if (user.status === 'blocked') return errorResponse(res, 403, 'Your account has been blocked. Contact support.');
    if (user.status === 'inactive') return errorResponse(res, 403, 'Account is inactive');

    if (await rejectIfActiveSession(user)) return errorResponse(res, 409, ACTIVE_SESSION_MESSAGE);

    // Firebase already proved ownership of this number — same effect as a successful local OTP
    // verify (see verifyOtp's login branch), just via a different delivery/verification path.
    await UserModel.verifyPhone(phone);

    const tokenPayload = { id: user.id, role: user.role, phone: user.phone };
    const accessToken  = generateAccessToken(tokenPayload);
    const refreshTkn   = generateRefreshToken(tokenPayload);
    const tokenHash    = hashToken(refreshTkn);

    await RefreshTokenModel.create({
      userId: user.id,
      tokenHash,
      userAgent: req.headers['user-agent'],
      ipAddress: req.ip,
    });

    sendWelcomeEmailIfFirstLogin(user);
    await UserModel.updateLastLogin(user.id);

    await AuditLogModel.log({
      userId: user.id,
      action: 'FIREBASE_OTP_LOGIN',
      entity: 'users',
      entityId: user.id,
      meta: { role: user.role },
      ipAddress: req.ip,
    });

    const { password_hash, ...safeUser } = user;
    logger.info(`Firebase OTP login: ${phone} [${user.role}]`);

    return successResponse(res, 200, 'Login successful', {
      user: safeUser,
      tokens: {
        access_token:  accessToken,
        refresh_token: refreshTkn,
        token_type:    'Bearer',
        expires_in:    process.env.JWT_EXPIRES_IN || '7d',
      },
    });
  } catch (err) {
    next(err);
  }
};

// ─── GET /api/auth/me ─────────────────────────────────────────────────────────
const getMe = async (req, res) => {
  return successResponse(res, 200, 'Current user fetched', { user: req.user });
};

module.exports = { register, registerDriverWithTruck, registerAdmin, login, googleSignIn, firebasePhoneLogin, sendOtp, verifyOtp, refreshToken, logout, forgotPassword, resetPassword, changePassword, getMe };
