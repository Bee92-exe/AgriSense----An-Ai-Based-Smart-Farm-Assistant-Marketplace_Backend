import prisma from '../config/db';

/**
 * In-app notifications.
 *
 * These are not emails or pushes: they are the rows behind the bell each account
 * carries in its header, so a farmer learns that an expert answered, a vendor
 * learns that an order arrived, and an expert learns that someone wants a call —
 * without polling every screen.
 *
 * Writing one must never fail the action that caused it. An order that was
 * placed is placed whether or not its notification was stored, so a failure here
 * is logged and swallowed rather than turned into a 500 for the caller.
 */

export const NOTIFICATION_KINDS = [
  'call_request',
  'order',
  'question',
  'diagnosis',
  /// Produce auction: a lot sold, a lot expired, or a bid was overtaken.
  'auction',
] as const;

export type NotificationKind = (typeof NOTIFICATION_KINDS)[number];

export interface NotifyInput {
  userId: string;
  kind: NotificationKind;
  titleBn: string;
  bodyBn: string;
}

export async function notify(input: NotifyInput): Promise<void> {
  try {
    await prisma.notification.create({
      data: {
        userId: input.userId,
        kind: input.kind,
        titleBn: input.titleBn.slice(0, 180),
        bodyBn: input.bodyBn.slice(0, 1000),
      },
    });
  } catch (error) {
    console.error(
      '[notifications] could not store a notification:',
      error instanceof Error ? error.message : error,
    );
  }
}

export function toWireNotification(row: {
  id: string;
  kind: string;
  titleBn: string;
  bodyBn: string;
  readAt: Date | null;
  createdAt: Date;
}) {
  return {
    id: row.id,
    kind: row.kind,
    title_bn: row.titleBn,
    body_bn: row.bodyBn,
    read: row.readAt !== null,
    created_at: row.createdAt.toISOString(),
  };
}
