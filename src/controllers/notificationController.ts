import { Response } from 'express';
import prisma from '../config/db';
import { AppError } from '../lib/errors';
import type { AuthRequest } from '../middleware/authMiddleware';
import { toWireNotification } from '../services/notifications';

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function userId(req: AuthRequest): string {
  if (!req.user) throw new AppError(401, 'unauthenticated', 'Authentication required');
  return req.user.id;
}

/**
 * GET /notifications — the bell's list, newest first, plus the badge count.
 *
 * `unread` is a total, not the length of the returned page: the badge must not
 * shrink to 30 just because older unread rows fell off the page.
 */
export const listNotifications = async (req: AuthRequest, res: Response): Promise<void> => {
  const me = userId(req);

  const [items, unread] = await Promise.all([
    prisma.notification.findMany({
      where: { userId: me },
      orderBy: { createdAt: 'desc' },
      take: 40,
    }),
    prisma.notification.count({ where: { userId: me, readAt: null } }),
  ]);

  res.status(200).json({
    success: true,
    unread,
    notifications: items.map(toWireNotification),
  });
};

/** POST /notifications/:id/read — marks one as seen. Someone else's is a 404. */
export const markNotificationRead = async (
  req: AuthRequest,
  res: Response,
): Promise<void> => {
  const me = userId(req);
  const id = String(req.params.id);
  if (!UUID_PATTERN.test(id)) {
    throw new AppError(404, 'not_found', 'Notification not found');
  }

  const existing = await prisma.notification.findFirst({
    where: { id, userId: me },
    select: { id: true, readAt: true },
  });
  if (!existing) {
    throw new AppError(404, 'not_found', 'Notification not found');
  }

  if (!existing.readAt) {
    await prisma.notification.update({
      where: { id },
      data: { readAt: new Date() },
    });
  }

  res.status(200).json({ success: true, status: 'read' });
};

/** POST /notifications/read-all — clears the badge in one tap. */
export const markAllNotificationsRead = async (
  req: AuthRequest,
  res: Response,
): Promise<void> => {
  const me = userId(req);
  const result = await prisma.notification.updateMany({
    where: { userId: me, readAt: null },
    data: { readAt: new Date() },
  });

  res.status(200).json({ success: true, cleared: result.count });
};
