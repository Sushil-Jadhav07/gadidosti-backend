const express = require('express');
const router = express.Router();

const { listAnnouncements, createAnnouncement, deleteAnnouncement } = require('../controllers/announcement.controller');
const { authenticate, authorize } = require('../middleware/auth.middleware');

/**
 * @swagger
 * /api/announcements:
 *   get:
 *     tags: [Announcements]
 *     summary: Notices from the GadiDost team, newest first (GPS owner app's own screen, open to any authenticated role)
 *     security:
 *       - BearerAuth: []
 *     responses:
 *       200:
 *         description: Announcements fetched
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/SuccessResponse' }
 */
router.get('/announcements', authenticate, listAnnouncements);

/**
 * @swagger
 * /api/admin/announcements:
 *   post:
 *     tags: [Announcements]
 *     summary: Post a new announcement (admin only)
 *     security:
 *       - BearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [title, body]
 *             properties:
 *               title: { type: string }
 *               body: { type: string }
 *     responses:
 *       201:
 *         description: Announcement created
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/SuccessResponse' }
 */
router.post('/admin/announcements', authenticate, authorize('admin', 'staff'), createAnnouncement);

/**
 * @swagger
 * /api/admin/announcements/{id}:
 *   delete:
 *     tags: [Announcements]
 *     summary: Delete an announcement (admin only)
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string, format: uuid }
 *     responses:
 *       200:
 *         description: Announcement deleted
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/SuccessResponse' }
 *       404:
 *         description: Announcement not found
 *         content:
 *           application/json:
 *             schema: { $ref: '#/components/schemas/ErrorResponse' }
 */
router.delete('/admin/announcements/:id', authenticate, authorize('admin', 'staff'), deleteAnnouncement);

module.exports = router;
