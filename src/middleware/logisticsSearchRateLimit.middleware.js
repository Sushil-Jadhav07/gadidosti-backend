const rateLimit = require('express-rate-limit');

// GET /api/logistics/nearby — each request makes one or two billed Google Places calls (one
// per category searched), so it gets the same per-driver cap as mechanic search, counted
// separately from it. Mounted after `authenticate`, so the key is the driver's user id; req.ip
// is only a fallback.
module.exports = rateLimit({
  windowMs: 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.user?.id || req.ip,
  message: { success: false, message: 'Too many logistics searches, please try again shortly' },
});
