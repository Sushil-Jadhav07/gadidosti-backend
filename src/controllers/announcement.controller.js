const AnnouncementModel = require('../models/announcement.model');
const AuditLogModel = require('../models/auditLog.model');
const { successResponse, errorResponse } = require('../utils/response');
const logger = require('../utils/logger');

// ─── GET /api/announcements ────────────────────────────────────────────────────
// Any authenticated role — notices from the GadiDost team, newest first (GPS owner app's own
// screen, but nothing here is GPS-specific, so no role restriction).
const listAnnouncements = async (req, res, next) => {
  try {
    const announcements = await AnnouncementModel.findAll({ limit: 50 });
    return successResponse(res, 200, 'Announcements fetched', {
      announcements: announcements.map((a) => ({ id: a.id, title: a.title, body: a.body, created_at: a.created_at })),
    });
  } catch (err) {
    next(err);
  }
};

// ─── POST /api/admin/announcements ────────────────────────────────────────────
const createAnnouncement = async (req, res, next) => {
  try {
    const { title, body } = req.body;
    if (!title || !String(title).trim()) return errorResponse(res, 422, 'title is required');
    if (!body || !String(body).trim()) return errorResponse(res, 422, 'body is required');

    const announcement = await AnnouncementModel.create({
      title: String(title).trim(), body: String(body).trim(), createdBy: req.user.id,
    });
    await AuditLogModel.log({
      userId: req.user.id, action: 'ANNOUNCEMENT_CREATED', entity: 'announcements', entityId: announcement.id, ipAddress: req.ip,
    });
    logger.info(`Announcement "${announcement.title}" created by ${req.user.id}`);
    return successResponse(res, 201, 'Announcement created', { announcement });
  } catch (err) {
    next(err);
  }
};

// ─── DELETE /api/admin/announcements/:id ──────────────────────────────────────
const deleteAnnouncement = async (req, res, next) => {
  try {
    const deleted = await AnnouncementModel.delete(req.params.id);
    if (!deleted) return errorResponse(res, 404, 'Announcement not found');
    await AuditLogModel.log({
      userId: req.user.id, action: 'ANNOUNCEMENT_DELETED', entity: 'announcements', entityId: req.params.id, ipAddress: req.ip,
    });
    return successResponse(res, 200, 'Announcement deleted');
  } catch (err) {
    next(err);
  }
};

module.exports = { listAnnouncements, createAnnouncement, deleteAnnouncement };
