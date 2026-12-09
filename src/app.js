require('dotenv').config();

const path = require('path');
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const morgan = require('morgan');
const rateLimit = require('express-rate-limit');
const swaggerUi = require('swagger-ui-express');

const { verifyAccessToken } = require('./utils/jwt');
const swaggerSpec   = require('./config/swagger');
const authRoutes    = require('./routes/auth.routes');
const userRoutes    = require('./routes/user.routes');
const kycRoutes     = require('./routes/kyc.routes');
const healthRoutes  = require('./routes/health.routes');
const bookingRoutes = require('./routes/booking.routes');
const pricingRoutes = require('./routes/pricing.routes');
const vehicleRoutes = require('./routes/vehicle.routes');
const brokerRoutes  = require('./routes/broker.routes');
const configRoutes  = require('./routes/config.routes');
const jobRoutes     = require('./routes/job.routes');
const driverRequestRoutes = require('./routes/driverRequest.routes');
const tripRoutes    = require('./routes/trip.routes');
const paymentRoutes = require('./routes/payment.routes');
const disputeRoutes = require('./routes/dispute.routes');
const monthlyHiringRoutes = require('./routes/monthlyHiring.routes');
const adminRoutes   = require('./routes/admin.routes');
const chatRoutes    = require('./routes/chat.routes');
const trackingRoutes = require('./routes/tracking.routes');
const announcementRoutes = require('./routes/announcement.routes');
const invoiceRoutes = require('./routes/invoice.routes');
const biltyRoutes = require('./routes/bilty.routes');
const clientPreferencesRoutes = require('./routes/clientPreferences.routes');
const webhookRoutes = require('./routes/webhook.routes');
const whatsappRoutes = require('./routes/whatsapp.routes');
const legalPageRoutes = require('./routes/legalPage.routes');
const geofenceRoutes = require('./routes/geofence.routes');
const walletRoutes = require('./routes/wallet.routes');
const payoutRoutes = require('./routes/payout.routes');
const postpaidBillRoutes = require('./routes/postpaidBill.routes');
const billingPartyRoutes = require('./routes/billingParty.routes');
const contactRoutes = require('./routes/contact.routes');
const mechanicRoutes = require('./routes/mechanic.routes');
const logisticsRoutes = require('./routes/logistics.routes');
const errorHandler  = require('./middleware/errorHandler.middleware');
const logger        = require('./utils/logger');
const allowedOrigins = require('./config/corsOrigins');

const app = express();

// Render (and most cloud platforms) sit behind a reverse proxy.
// This tells Express to trust the X-Forwarded-For header so rate-limiting
// and IP detection work correctly.
app.set('trust proxy', 1);

// ─── Android App Links verification ──────────────────────────────────────────
// Google Play's verifier (and Android itself, on first install) fetches this directly,
// unauthenticated — served before helmet/cors/rate-limiting below so it can never be blocked,
// redirected, or rate-limited by any of that. Needed for the Flutter app's DigiLocker KYC
// return link (https://apigadidosti.asynk.in/kyc/digilocker/return) to open the app instead of
// a browser. sha256_cert_fingerprints are the app's release signing certificates.
app.get('/.well-known/assetlinks.json', (req, res) => {
  res.json([
    {
      relation: ['delegate_permission/common.handle_all_urls'],
      target: {
        namespace: 'android_app',
        package_name: 'com.gadidost.play',
        sha256_cert_fingerprints: [
          '6A:EC:7D:2E:54:0E:67:78:C9:9B:D2:4B:C0:32:36:25:DF:DA:AB:71:47:FA:6D:89:4F:EF:EA:BA:94:6D:F9:BD',
          '9F:C0:FF:E1:36:5E:F3:72:50:40:44:02:B4:35:60:80:EA:52:9A:B3:80:B1:7B:E7:FA:62:81:FD:21:5F:99:B8',
          '9D:AA:B2:79:0E:E4:E8:19:AB:3A:90:01:39:1F:D4:F7:E6:1D:27:1F:39:ED:E5:62:73:04:63:E5:48:5E:EF:B8',
        ],
      },
    },
    // Second Android app, Gadidost Partner (drivers/brokers). The original 2 fingerprints are
    // the upload-key certs; the 3 added below are Play's own app-signing-key certs (+ its
    // transitive legacy ones) — needed because an app installed from the Play Store is signed
    // with Play's app signing key, not the developer's upload key, so without these Android App
    // Link verification silently fails and the DigiLocker return link opens in a browser instead
    // of the app. Keep all 5 — don't replace the original 2.
    {
      relation: ['delegate_permission/common.handle_all_urls'],
      target: {
        namespace: 'android_app',
        package_name: 'com.gadidost.partner',
        sha256_cert_fingerprints: [
          'BA:A3:BE:08:29:3C:CB:AA:8D:B7:29:D6:5F:76:80:17:4F:15:8B:2B:C6:49:21:4A:4C:02:DB:B8:5D:20:CF:23',
          '01:79:0D:9D:1C:66:13:67:0A:6B:54:02:B2:AE:BE:D0:9F:0B:0A:D3:46:78:5F:0C:B5:47:33:0B:16:BC:A9:96',
          'FE:7E:4E:8E:EA:B9:9D:93:3E:AA:16:03:E8:40:05:EB:01:49:69:EA:DB:95:70:95:CB:89:36:FF:7C:5D:BA:29',
          'B7:45:D5:30:AB:62:BE:B4:5C:62:81:86:62:A6:52:72:36:17:75:3D:DE:51:3C:30:52:B1:63:E8:B1:19:16:67',
          'F3:59:55:26:3C:74:A2:9E:7C:1D:02:61:93:4A:0D:4C:33:24:44:A2:B3:D3:69:E9:CA:3A:33:C1:DE:01:EC:01',
        ],
      },
    },
  ]);
});

// ─── Security ────────────────────────────────────────────────────────────────
app.use(helmet({
  // Allow Google Sign-In popup to postMessage back to the opener
  crossOriginOpenerPolicy: { policy: 'same-origin-allow-popups' },
}));
app.use(cors({
  origin: allowedOrigins,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization'],
}));

// ─── Rate limiting ────────────────────────────────────────────────────────────
// Skipped entirely in development — the broker dashboard alone fires 7+ GETs per
// page load, which blows through any sane limit in minutes during local testing.
if (process.env.NODE_ENV === 'production') {
  app.use(rateLimit({
    // Short window (was 15min) + a max scaled down to match, rather than a low max on a long
    // window — a burst that trips this now clears in seconds instead of leaving a user stuck
    // for up to 15 minutes, while the effective sustained rate stays comparable. max=20 is
    // comfortably above the "7+ GETs on one page load" case (see the dev-mode skip above) with
    // room for normal polling; raise both together (not just max) if this still isn't enough —
    // a low max on a long window just means a long wait once you do trip it.
    windowMs: parseInt(process.env.RATE_LIMIT_WINDOW_MS) || 5 * 1000,
    max: parseInt(process.env.RATE_LIMIT_MAX) || 20,
    standardHeaders: true,
    legacyHeaders: false,
    // Keyed by the authenticated user's id (decoded from the bearer token right here — not a
    // full `authenticate` call, no DB lookup, just enough to get a stable per-user key) instead
    // of raw IP. This is the actual fix for "too many requests hitting everyone on the VPS":
    // almost every request in this app is authenticated, and on a VPS every request passes
    // through the same nginx reverse proxy — if X-Forwarded-For isn't being forwarded exactly
    // right there (a one-line nginx config detail, easy to get wrong), IP-based keying quietly
    // collapses down to ONE shared bucket for the entire server, so any handful of active users
    // trips the limit for everyone at once. Keying by user id sidesteps that entirely, and as a
    // bonus stops the old "office wifi / mobile carrier NAT" problem this comment used to
    // describe. Only truly unauthenticated requests (login, register, health) fall back to IP,
    // which is the right scope for those anyway (brute-force protection).
    keyGenerator: (req) => {
      const authHeader = req.headers.authorization;
      if (authHeader?.startsWith('Bearer ')) {
        try {
          const decoded = verifyAccessToken(authHeader.slice(7));
          if (decoded?.id) return `user:${decoded.id}`;
        } catch {
          // Expired/invalid token — fall through to IP; the route's own `authenticate`
          // middleware will reject the request properly, this is just the rate-limit key.
        }
      }
      return req.ip;
    },
    // Driver GPS pings are frequent by design and get their own, much larger, per-driver
    // limiter instead (driverLocationRateLimit.middleware.js, applied on that route in
    // vehicle.routes.js).
    skip: (req) => req.path === '/api/vehicles/drivers/me/location',
    message: { success: false, message: 'Too many requests, please try again later' },
  }));
}

// ─── Body parsing ─────────────────────────────────────────────────────────────
// verify stashes the exact raw bytes on req.rawBody alongside the normal parsed req.body — the
// Razorpay webhook (webhook.controller.js) needs the untouched raw payload to check its HMAC
// signature; JSON.stringify(req.body) is not guaranteed to reproduce byte-for-byte what Razorpay
// actually signed (key order/whitespace), so re-parsing from req.body would make verification
// unreliable. Cheap to capture on every request, not just the webhook one.
app.use(express.json({ limit: '10mb', verify: (req, res, buf) => { req.rawBody = buf; } }));
app.use(express.urlencoded({ extended: true }));

// ─── Logging ──────────────────────────────────────────────────────────────────
app.use(morgan('combined', {
  stream: { write: (msg) => logger.info(msg.trim()) },
}));

// ─── Local file uploads (FakeLocalStorageProvider) ────────────────────────────
// NOT safe for production on platforms with an ephemeral filesystem (e.g. Render) —
// this only serves what FakeLocalStorageProvider wrote to disk. Once a real cloud
// storage provider is wired up (STORAGE_PROVIDER), this static mount becomes unused.
app.use('/uploads', express.static(path.join(__dirname, '..', 'uploads')));

// ─── Swagger UI ───────────────────────────────────────────────────────────────
app.use('/api-docs', swaggerUi.serve, swaggerUi.setup(swaggerSpec, {
  customSiteTitle: 'SSK Logistics API',
  customCss: `
    .swagger-ui .topbar { background-color: #041E42; }
    .swagger-ui .topbar .download-url-wrapper { display: none; }
    .swagger-ui .info .title { color: #041E42; }
    .swagger-ui .btn.authorize { background-color: #1976FF; border-color: #1976FF; color: #fff !important; }
    .swagger-ui .btn.authorize span { color: #fff !important; }
  `,
  swaggerOptions: {
    persistAuthorization: true,
    docExpansion: 'list',
    filter: true,
    displayRequestDuration: true,
  },
}));

// Serve raw swagger JSON
app.get('/api-docs.json', (req, res) => {
  res.setHeader('Content-Type', 'application/json');
  res.send(swaggerSpec);
});

// ─── Routes ───────────────────────────────────────────────────────────────────
app.use('/api', healthRoutes);
app.use('/api/auth', authRoutes);
app.use('/api', userRoutes);
app.use('/api', kycRoutes);
app.use('/api', bookingRoutes);
app.use('/api', pricingRoutes);
app.use('/api', vehicleRoutes);
app.use('/api', brokerRoutes);
app.use('/api', configRoutes);
app.use('/api', jobRoutes);
app.use('/api', driverRequestRoutes);
app.use('/api', tripRoutes);
app.use('/api', paymentRoutes);
app.use('/api', disputeRoutes);
app.use('/api', monthlyHiringRoutes);
app.use('/api', adminRoutes);
app.use('/api', chatRoutes);
app.use('/api', trackingRoutes);
app.use('/api', announcementRoutes);
app.use('/api', invoiceRoutes);
app.use('/api', biltyRoutes);
app.use('/api', clientPreferencesRoutes);
app.use('/api', webhookRoutes);
app.use('/api', whatsappRoutes);
app.use('/api', legalPageRoutes);
app.use('/api', geofenceRoutes);
app.use('/api', walletRoutes);
app.use('/api', payoutRoutes);
app.use('/api', postpaidBillRoutes);
app.use('/api', billingPartyRoutes);
app.use('/api', contactRoutes);
app.use('/api', mechanicRoutes);
app.use('/api', logisticsRoutes);

// 404 handler
app.use((req, res) => {
  res.status(404).json({
    success: false,
    message: `Route ${req.method} ${req.originalUrl} not found`,
  });
});

// ─── Global error handler ─────────────────────────────────────────────────────
app.use(errorHandler);

module.exports = app;
