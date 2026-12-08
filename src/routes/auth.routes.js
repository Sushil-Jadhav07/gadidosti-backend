const express = require('express');
const router = express.Router();
const rateLimit = require('express-rate-limit');

const {
  register,
  registerDriverWithTruck,
  registerAdmin,
  login,
  googleSignIn,
  firebasePhoneLogin,
  sendOtp,
  verifyOtp,
  refreshToken,
  logout,
  forgotPassword,
  resetPassword,
  changePassword,
  getMe,
} = require('../controllers/auth.controller');
const { authenticate, authorize } = require('../middleware/auth.middleware');
const validate = require('../middleware/validate.middleware');
const {
  registerValidation,
  registerDriverWithTruckValidation,
  registerAdminValidation,
  loginValidation,
  googleSignInValidation,
  sendOtpValidation,
  verifyOtpValidation,
  refreshTokenValidation,
  forgotPasswordValidation,
  resetPasswordValidation,
  authChangePasswordValidation,
} = require('../validations/auth.validation');

// Keyed by IP + the account identifier being acted on (email/phone), not IP alone — a single
// account still can't be brute-forced more than `max` times per window from one IP, but
// several different real users/accounts sharing an IP (office wifi, mobile carrier NAT) no
// longer drain one shared budget between them. Falls back to IP-only when no identifier is in
// the body yet (validation hasn't run) so malformed requests still get rate-limited.
const accountKeyGenerator = (req) => {
  const identifier = String(req.body?.email || req.body?.phone || '').trim().toLowerCase();
  return identifier ? `${req.ip}:${identifier}` : req.ip;
};

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: accountKeyGenerator,
  message: { success: false, message: 'Too many requests, please try again later' },
});

const otpLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: accountKeyGenerator,
  message: { success: false, message: 'Too many OTP requests, please wait 10 minutes' },
});

// ─── LOGIN (all roles) ───────────────────────────────────────────────────────

/**
 * @swagger
 * /api/auth/login:
 *   post:
 *     tags: [Auth]
 *     summary: Login (all roles)
 *     description: |
 *       Unified login for **all roles** — admin, broker, driver, client.
 *
 *       - All roles log in with **email + password**.
 *       - The `role` field in the response tells the frontend which portal to load.
 *
 *       **Seeded demo accounts** (password for all is `Admin@123456`):
 *       | Role   | Email                      |
 *       |--------|----------------------------|
 *       | admin  | admin@ssklogistics.in       |
 *       | client | client@ssklogistics.in      |
 *       | broker | broker@ssklogistics.in      |
 *       | driver | driver@ssklogistics.in      |
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [email, password]
 *             properties:
 *               email:
 *                 type: string
 *                 format: email
 *               password:
 *                 type: string
 *                 format: password
 *           examples:
 *             admin:
 *               summary: Admin login
 *               value:
 *                 email: "admin@ssklogistics.in"
 *                 password: "Admin@123456"
 *             client:
 *               summary: Client login
 *               value:
 *                 email: "client@ssklogistics.in"
 *                 password: "Admin@123456"
 *             broker:
 *               summary: Broker login
 *               value:
 *                 email: "broker@ssklogistics.in"
 *                 password: "Admin@123456"
 *             driver:
 *               summary: Driver login
 *               value:
 *                 email: "driver@ssklogistics.in"
 *                 password: "Admin@123456"
 *     responses:
 *       200:
 *         description: Login successful
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/AuthResponse'
 *             example:
 *               success: true
 *               message: "Login successful"
 *               data:
 *                 user:
 *                   id: "a1b2c3d4-e5f6-7890-abcd-ef1234567890"
 *                   name: "SSK Admin"
 *                   email: "admin@ssklogistics.in"
 *                   phone: "9000000001"
 *                   role: "admin"
 *                   status: "active"
 *                   is_phone_verified: true
 *                 tokens:
 *                   access_token: "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9..."
 *                   refresh_token: "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9..."
 *                   token_type: "Bearer"
 *                   expires_in: "7d"
 *       401:
 *         description: Invalid credentials
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       403:
 *         description: Account blocked or inactive
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       422:
 *         description: Validation errors
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
router.post('/login', authLimiter, loginValidation, validate, login);

// ─── REGISTER (client / broker / driver) ─────────────────────────────────────

/**
 * @swagger
 * /api/auth/register:
 *   post:
 *     tags: [Auth]
 *     summary: Register (client, broker, or driver)
 *     description: |
 *       Creates a new user account. The account is **immediately active** — no OTP verification required.
 *       After registration, log in directly using `POST /api/auth/login` with email + password.
 *
 *       **Roles:**
 *       - `client` (default) — Client Portal user
 *       - `broker` — Broker/Driver Portal fleet owner
 *       - `driver` — Broker/Driver Portal truck driver
 *
 *       Admin accounts **cannot** be created here — use `POST /api/auth/admin/register` (requires admin token).
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [name, email, password]
 *             properties:
 *               name:
 *                 type: string
 *                 minLength: 2
 *                 maxLength: 100
 *               email:
 *                 type: string
 *                 format: email
 *                 description: Required — used to sign in
 *               phone:
 *                 type: string
 *                 description: Optional — 10-digit Indian mobile number
 *                 nullable: true
 *               password:
 *                 type: string
 *                 format: password
 *                 description: Min 6 characters
 *               role:
 *                 type: string
 *                 enum: [client, broker, driver]
 *                 default: client
 *           examples:
 *             client:
 *               summary: Register as Client
 *               value:
 *                 name: "Rajesh Kumar"
 *                 email: "rajesh@example.com"
 *                 phone: "9876543210"
 *                 password: "mypassword"
 *                 role: "client"
 *             broker:
 *               summary: Register as Broker
 *               value:
 *                 name: "Suresh Transport Co."
 *                 email: "suresh@transport.in"
 *                 phone: "9876543211"
 *                 password: "mypassword"
 *                 role: "broker"
 *             driver:
 *               summary: Register as Driver
 *               value:
 *                 name: "Ramesh Singh"
 *                 email: "ramesh@driver.com"
 *                 password: "mypassword"
 *                 role: "driver"
 *     responses:
 *       201:
 *         description: Registration successful — account is active, login immediately
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/RegisterResponse'
 *             example:
 *               success: true
 *               message: "Registration successful. You can now log in."
 *               data:
 *                 user:
 *                   id: "a1b2c3d4-e5f6-7890-abcd-ef1234567890"
 *                   name: "Rajesh Kumar"
 *                   email: "rajesh@example.com"
 *                   role: "client"
 *                   status: "active"
 *                   is_email_verified: true
 *       409:
 *         description: Email already registered
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       422:
 *         description: Validation errors
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
router.post('/register', authLimiter, registerValidation, validate, register);

/**
 * @swagger
 * /api/auth/register/driver:
 *   post:
 *     tags: [Auth]
 *     summary: Self-register as a driver with your own truck (public)
 *     description: |
 *       For an independent owner-operator driver signing up directly, with no broker involved — one call creates the user account, a driver profile, and a fully-detailed truck together, and links them (the new truck is immediately available, with this driver assigned).
 *
 *       trucks.broker_id / driver_profiles.broker_id are NOT NULL platform-wide — every truck/driver belongs to some broker's fleet. Since this form has no broker selection, the new driver is set as their **own** broker_id on both rows (a one-person fleet), not left null.
 *
 *       registration/category/capacity are required (same as broker-driven POST /api/vehicles/trucks); make/year/insurance_expiry are optional. KYC starts at "pending" as usual, so this truck won't appear in GET /api/vehicles/trucks/nearby until KYC is verified.
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [name, phone, email, registration, category, capacity, password, confirm_password]
 *             properties:
 *               name: { type: string, example: "Ramesh Singh" }
 *               phone: { type: string, example: "9876543210" }
 *               email: { type: string, example: "ramesh@driver.com" }
 *               registration: { type: string, example: "MH-12-AB-1234" }
 *               category: { type: string, enum: [small, medium, large, part], description: "Shown as \"Truck Type\" on the signup form" }
 *               capacity: { type: string, example: "10 Tons" }
 *               make: { type: string, example: "Tata 1109" }
 *               year: { type: integer, example: 2020 }
 *               insurance_expiry: { type: string, format: date }
 *               password: { type: string, example: "mypassword" }
 *               confirm_password: { type: string, example: "mypassword" }
 *     responses:
 *       201:
 *         description: Registration successful — account and truck created, login separately
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/SuccessResponse' }
 *       409:
 *         description: Phone/email already registered, or a truck with this registration already exists
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 *       422:
 *         description: Validation errors — missing/invalid field, or passwords don't match
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 */
router.post('/register/driver', authLimiter, registerDriverWithTruckValidation, validate, registerDriverWithTruck);

// ─── ADMIN REGISTER (protected) ──────────────────────────────────────────────

/**
 * @swagger
 * /api/auth/admin/register:
 *   post:
 *     tags: [Auth]
 *     summary: Create admin account (admin only)
 *     description: |
 *       Creates a new **admin** account. Requires an existing admin's Bearer token.
 *
 *       - Admin accounts are immediately **active** and **verified** (no OTP needed).
 *       - Email is **required** for admin accounts.
 *     security:
 *       - BearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/AdminRegisterRequest'
 *           example:
 *             name: "Operations Manager"
 *             phone: "9000000099"
 *             email: "manager@ssklogistics.in"
 *             password: "Manager123"
 *     responses:
 *       201:
 *         description: Admin account created
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/RegisterResponse'
 *       401:
 *         description: Not authenticated
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       403:
 *         description: Admin role required
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       409:
 *         description: Phone or email already registered
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       422:
 *         description: Validation errors
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
router.post('/admin/register', authenticate, authorize('admin'), registerAdminValidation, validate, registerAdmin);

// ─── GOOGLE SIGN-IN ──────────────────────────────────────────────────────────

/**
 * @swagger
 * /api/auth/google:
 *   post:
 *     tags: [Auth]
 *     summary: Sign in / Sign up with Google
 *     description: |
 *       Authenticates a user using a Google ID token (credential) from the frontend.
 *
 *       **Behaviour:**
 *       - If the Google account is already linked → login
 *       - If the email matches an existing phone account → link Google + login
 *       - If no account exists → create a new account with the given role
 *
 *       Admin accounts **cannot** use Google Sign-In.
 *
 *       **Response flags:**
 *       - `is_new_user` — true if the account was just created
 *       - `needs_phone` — true if the user has no phone number yet (prompt them to add one)
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/GoogleSignInRequest'
 *           examples:
 *             client:
 *               summary: Google sign-in as client
 *               value:
 *                 id_token: "eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9..."
 *                 role: "client"
 *             broker:
 *               summary: Google sign-in as broker
 *               value:
 *                 id_token: "eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9..."
 *                 role: "broker"
 *     responses:
 *       200:
 *         description: Returning user logged in
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/AuthResponse'
 *       201:
 *         description: New account created via Google
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/AuthResponse'
 *       401:
 *         description: Invalid or expired Google token
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       403:
 *         description: Email not verified, account blocked, or admin role attempted
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       422:
 *         description: Validation errors
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
router.post('/google', authLimiter, googleSignInValidation, validate, googleSignIn);

// ─── FIREBASE PHONE LOGIN ────────────────────────────────────────────────────

/**
 * @swagger
 * /api/auth/firebase-login:
 *   post:
 *     tags: [Auth]
 *     summary: Phone + OTP login via Firebase Phone Authentication
 *     description: |
 *       The client/broker-driver apps send and verify the OTP entirely via Firebase's own SDK
 *       (signInWithPhoneNumber + reCAPTCHA), outside this backend. This endpoint verifies the
 *       resulting Firebase ID token and issues a normal session on top of it — same shape as
 *       every other login path here.
 *
 *       Login-only — 404s if no account exists with the verified phone number (does not
 *       register a new account).
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [id_token]
 *             properties:
 *               id_token: { type: string, example: "eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9..." }
 *     responses:
 *       200:
 *         description: Login successful
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/AuthResponse'
 *       401:
 *         description: Invalid/expired Firebase token, or no verified phone number on it
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       404:
 *         description: No account found with this phone number
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       422:
 *         description: id_token missing
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
router.post('/firebase-login', authLimiter, firebasePhoneLogin);

// ─── OTP ─────────────────────────────────────────────────────────────────────

/**
 * @swagger
 * /api/auth/otp/send:
 *   post:
 *     tags: [Auth]
 *     summary: Send OTP
 *     description: |
 *       Sends a 6-digit OTP to the phone number. Rate limited to 3 per 10 minutes.
 *
 *       **Purpose values:**
 *       - `login` — OTP-based login
 *       - `password_reset` — for forgot-password flow
 *
 *       In development mode the OTP is returned as `dev_otp`.
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [phone]
 *             properties:
 *               phone:
 *                 type: string
 *                 example: "9876543210"
 *               purpose:
 *                 type: string
 *                 enum: [login, password_reset]
 *                 default: login
 *           examples:
 *             password_reset:
 *               summary: Forgot password OTP
 *               value:
 *                 phone: "9876543210"
 *                 purpose: "password_reset"
 *             otp_login:
 *               summary: OTP-based login
 *               value:
 *                 phone: "9876543210"
 *                 purpose: "login"
 *     responses:
 *       200:
 *         description: OTP sent
 *         content:
 *           application/json:
 *             schema:
 *               allOf:
 *                 - $ref: '#/components/schemas/SuccessResponse'
 *                 - type: object
 *                   properties:
 *                     data:
 *                       type: object
 *                       properties:
 *                         phone:              { type: string }
 *                         purpose:            { type: string }
 *                         expires_in_minutes: { type: integer, example: 10 }
 *                         dev_otp:            { type: string, description: "Dev mode only" }
 *       429:
 *         description: Too many OTP requests
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
router.post('/otp/send', otpLimiter, sendOtpValidation, validate, sendOtp);

/**
 * @swagger
 * /api/auth/otp/verify:
 *   post:
 *     tags: [Auth]
 *     summary: Verify OTP
 *     description: |
 *       Verifies the OTP sent to a phone number.
 *
 *       - `login` — returns auth tokens on success
 *       - `password_reset` — validates OTP for reset flow
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [phone, otp]
 *             properties:
 *               phone:
 *                 type: string
 *                 example: "9876543210"
 *               otp:
 *                 type: string
 *                 example: "482619"
 *               purpose:
 *                 type: string
 *                 enum: [login, password_reset]
 *                 default: login
 *           examples:
 *             otp_login:
 *               summary: OTP-based login
 *               value:
 *                 phone: "9876543210"
 *                 otp: "482619"
 *                 purpose: "login"
 *             password_reset:
 *               summary: Password reset OTP verify
 *               value:
 *                 phone: "9876543210"
 *                 otp: "482619"
 *                 purpose: "password_reset"
 *     responses:
 *       200:
 *         description: OTP verified
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/AuthResponse'
 *       400:
 *         description: Invalid or expired OTP
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
router.post('/otp/verify', otpLimiter, verifyOtpValidation, validate, verifyOtp);

// ─── FORGOT / RESET PASSWORD ─────────────────────────────────────────────────

/**
 * @swagger
 * /api/auth/forgot-password:
 *   post:
 *     tags: [Auth]
 *     summary: Request password reset OTP
 *     description: |
 *       Sends OTP to the registered phone for password reset.
 *
 *       **Flow:** call this → then `POST /api/auth/reset-password` with OTP + new password.
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/ForgotPasswordRequest'
 *           example:
 *             phone: "9876543210"
 *     responses:
 *       200:
 *         description: OTP sent
 *         content:
 *           application/json:
 *             schema:
 *               allOf:
 *                 - $ref: '#/components/schemas/SuccessResponse'
 *                 - type: object
 *                   properties:
 *                     data:
 *                       type: object
 *                       properties:
 *                         phone:              { type: string }
 *                         expires_in_minutes: { type: integer, example: 10 }
 *                         dev_otp:            { type: string, description: "Dev mode only" }
 *       404:
 *         description: No account found
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       429:
 *         description: Too many requests
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
router.post('/forgot-password', otpLimiter, forgotPasswordValidation, validate, forgotPassword);

/**
 * @swagger
 * /api/auth/reset-password:
 *   post:
 *     tags: [Auth]
 *     summary: Reset password with OTP
 *     description: |
 *       Resets password using the OTP from `POST /api/auth/forgot-password`.
 *       After success, login with the new password.
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/ResetPasswordRequest'
 *           example:
 *             phone: "9876543210"
 *             otp: "482619"
 *             new_password: "NewPass123"
 *     responses:
 *       200:
 *         description: Password reset successful
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/SuccessResponse'
 *       400:
 *         description: Invalid or expired OTP
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 *       404:
 *         description: No account found
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
router.post('/reset-password', otpLimiter, resetPasswordValidation, validate, resetPassword);

/**
 * @swagger
 * /api/auth/change-password:
 *   post:
 *     tags: [Auth]
 *     summary: Change password while logged in (old_password + new_password) — GPS owner app's own contract
 *     description: |
 *       Distinct from PATCH /api/users/change-password (current_password, no token refresh,
 *       already used elsewhere) — this one matches the GPS API spec exactly and returns a fresh
 *       access/refresh token pair instead of force-logging out other devices.
 *     security:
 *       - BearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [old_password, new_password]
 *             properties:
 *               old_password: { type: string }
 *               new_password: { type: string }
 *     responses:
 *       200:
 *         description: Password changed successfully
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/SuccessResponse' }
 *       400:
 *         description: Current password is incorrect
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 */
router.post('/change-password', authenticate, authChangePasswordValidation, validate, changePassword);

// ─── TOKEN MANAGEMENT ────────────────────────────────────────────────────────

/**
 * @swagger
 * /api/auth/refresh-token:
 *   post:
 *     tags: [Auth]
 *     summary: Refresh access token
 *     description: |
 *       Issues new tokens using a valid refresh token. The old refresh token is invalidated (rotation).
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [refresh_token]
 *             properties:
 *               refresh_token:
 *                 type: string
 *                 example: "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9..."
 *     responses:
 *       200:
 *         description: Tokens refreshed
 *         content:
 *           application/json:
 *             schema:
 *               allOf:
 *                 - $ref: '#/components/schemas/SuccessResponse'
 *                 - type: object
 *                   properties:
 *                     data:
 *                       type: object
 *                       properties:
 *                         tokens:
 *                           $ref: '#/components/schemas/AuthTokens'
 *       401:
 *         description: Invalid or expired refresh token
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
router.post('/refresh-token', refreshTokenValidation, validate, refreshToken);

/**
 * @swagger
 * /api/auth/logout:
 *   post:
 *     tags: [Auth]
 *     summary: Logout
 *     description: |
 *       Revokes the refresh token. Pass `all_devices: true` to logout everywhere.
 *     security:
 *       - BearerAuth: []
 *     requestBody:
 *       required: false
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               refresh_token:
 *                 type: string
 *               all_devices:
 *                 type: boolean
 *                 default: false
 *           examples:
 *             single:
 *               summary: Logout this device
 *               value:
 *                 refresh_token: "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9..."
 *                 all_devices: false
 *             all:
 *               summary: Logout all devices
 *               value:
 *                 all_devices: true
 *     responses:
 *       200:
 *         description: Logged out
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/SuccessResponse'
 *       401:
 *         description: Not authenticated
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
router.post('/logout', authenticate, logout);

/**
 * @swagger
 * /api/auth/me:
 *   get:
 *     tags: [Auth]
 *     summary: Get current authenticated user
 *     description: Returns the authenticated user's own record (as resolved by the auth middleware).
 *     security:
 *       - BearerAuth: []
 *     responses:
 *       200:
 *         description: Current user fetched
 *         content:
 *           application/json:
 *             schema:
 *               allOf:
 *                 - $ref: '#/components/schemas/SuccessResponse'
 *                 - type: object
 *                   properties:
 *                     data:
 *                       type: object
 *                       properties:
 *                         user:
 *                           $ref: '#/components/schemas/User'
 *       401:
 *         description: Not authenticated
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/ErrorResponse'
 */
router.get('/me', authenticate, getMe);

module.exports = router;
