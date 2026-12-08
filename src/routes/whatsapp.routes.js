const express = require('express');
const router = express.Router();

const { verifyWhatsappWebhook, receiveWhatsappWebhook } = require('../controllers/whatsapp.controller');

/**
 * @swagger
 * /api/webhooks/whatsapp:
 *   get:
 *     tags: [Webhooks]
 *     summary: Meta's WhatsApp webhook verification handshake (public)
 *     description: |
 *       Configure this URL as the Callback URL in the Meta App Dashboard's WhatsApp product ->
 *       Configuration -> Webhooks (Manual setup). WHATSAPP_WEBHOOK_VERIFY_TOKEN must be set and
 *       match exactly what's typed into the "Verify token" field there.
 *     parameters:
 *       - in: query
 *         name: hub.mode
 *         schema: { type: string }
 *       - in: query
 *         name: hub.verify_token
 *         schema: { type: string }
 *       - in: query
 *         name: hub.challenge
 *         schema: { type: string }
 *     responses:
 *       200: { description: Echoes hub.challenge back as plain text }
 *       403: { description: Token mismatch or not configured }
 *   post:
 *     tags: [Webhooks]
 *     summary: WhatsApp message/status event receiver (public — called by Meta, not the app's own clients)
 *     description: |
 *       Verifies the X-Hub-Signature-256 header against WHATSAPP_APP_SECRET (the Meta app's App
 *       Secret, from Settings -> Basic) when set. Logs incoming messages/status updates; no
 *       auto-reply or routing logic yet.
 *     responses:
 *       200: { description: Always 200 — Meta retries non-2xx responses }
 */
router.get('/webhooks/whatsapp', verifyWhatsappWebhook);
router.post('/webhooks/whatsapp', receiveWhatsappWebhook);

module.exports = router;
