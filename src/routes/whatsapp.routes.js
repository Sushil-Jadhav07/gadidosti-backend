const express = require('express');
const router = express.Router();

const {
  verifyWhatsappWebhook, receiveWhatsappWebhook, listWhatsappConversations, getWhatsappConversation,
  takeOverWhatsappConversation, releaseWhatsappConversation, sendWhatsappMessage,
} = require('../controllers/whatsapp.controller');
const { authenticate, authorize, requireAdminPage } = require('../middleware/auth.middleware');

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

/**
 * @swagger
 * /api/admin/whatsapp/conversations:
 *   get:
 *     tags: [WhatsApp]
 *     summary: Every phone number that's messaged the bot, newest activity first (admin/staff with 'support')
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: query
 *         name: search
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Conversations fetched
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/SuccessResponse' }
 */
router.get('/admin/whatsapp/conversations', authenticate, authorize('admin', 'staff'), requireAdminPage('support'), listWhatsappConversations);

/**
 * @swagger
 * /api/admin/whatsapp/conversations/{phone}:
 *   get:
 *     tags: [WhatsApp]
 *     summary: Full message transcript for one phone number, oldest first (admin/staff with 'support')
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: path
 *         name: phone
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Conversation fetched
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/SuccessResponse' }
 *       404:
 *         description: No messages found for this number
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 */
router.get('/admin/whatsapp/conversations/:phone', authenticate, authorize('admin', 'staff'), requireAdminPage('support'), getWhatsappConversation);

/**
 * @swagger
 * /api/admin/whatsapp/conversations/{phone}/messages:
 *   post:
 *     tags: [WhatsApp]
 *     summary: Reply to a customer directly from the admin WhatsApp page (admin/staff with 'support')
 *     description: |
 *       Plain text send, independent of the bot's own conversation state. Only reliably delivers
 *       within WhatsApp's 24h customer-service window since the customer's last message.
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: path
 *         name: phone
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [body]
 *             properties:
 *               body: { type: string }
 *     responses:
 *       200:
 *         description: Message sent
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/SuccessResponse' }
 *       502:
 *         description: Failed to send (e.g. outside the 24h window)
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 */
router.post('/admin/whatsapp/conversations/:phone/messages', authenticate, authorize('admin', 'staff'), requireAdminPage('support'), sendWhatsappMessage);

/**
 * @swagger
 * /api/admin/whatsapp/conversations/{phone}/takeover:
 *   post:
 *     tags: [WhatsApp]
 *     summary: Pause the bot for this phone — admin is handling it by hand (admin/staff with 'support')
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: path
 *         name: phone
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Conversation taken over
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/SuccessResponse' }
 */
router.post('/admin/whatsapp/conversations/:phone/takeover', authenticate, authorize('admin', 'staff'), requireAdminPage('support'), takeOverWhatsappConversation);

/**
 * @swagger
 * /api/admin/whatsapp/conversations/{phone}/release:
 *   post:
 *     tags: [WhatsApp]
 *     summary: Hand the conversation back to the bot and reset it to a clean slate (admin/staff with 'support')
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: path
 *         name: phone
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Conversation released back to the bot
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/SuccessResponse' }
 */
router.post('/admin/whatsapp/conversations/:phone/release', authenticate, authorize('admin', 'staff'), requireAdminPage('support'), releaseWhatsappConversation);

module.exports = router;
