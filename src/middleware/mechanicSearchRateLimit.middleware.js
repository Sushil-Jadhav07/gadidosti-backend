const rateLimit = require('express-rate-limit');

// GET /api/mechanics/nearby — every request that reaches the controller is a billed Google
// Places call, so this endpoint gets its own tight per-driver cap on top of the global limiter
// (which only runs in production and allows far more). Mounted after `authenticate`, so the
// key is the driver's user id; req.ip is only a fallback.
module.exports = rateLimit({
  windowMs: 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.user?.id || req.ip,
  message: { success: false, message: 'Too many mechanic searches, please try again shortly' },
});
