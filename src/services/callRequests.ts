import prisma from '../config/db';
import { AppError } from '../lib/errors';

/**
 * "Please call me" requests between two accounts.
 *
 * The app has no audio transport, so a call button cannot place a call. A button
 * that pretends to is worse than none: it tells the user someone will ring when
 * nobody will. This queue is what the buttons actually do — record the intent,
 * show it to the other side, and let them close it once handled.
 *
 * Two entry points use it (an expert on a booked consultation, a vendor on a CRM
 * customer), which is why the context is data rather than three near-identical
 * tables.
 */

export const CALL_CHANNELS = ['call', 'message'] as const;
export type CallChannel = (typeof CALL_CHANNELS)[number];

export const CALL_CONTEXTS = ['booking', 'customer', 'question'] as const;
export type CallContext = (typeof CALL_CONTEXTS)[number];

export function pickChannel(value: unknown): CallChannel {
  const candidate = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return (CALL_CHANNELS as readonly string[]).includes(candidate)
    ? (candidate as CallChannel)
    : 'call';
}

export type CallRequestRow = {
  id: string;
  requesterId: string;
  targetId: string;
  context: string;
  contextId: string | null;
  channel: string;
  note: string | null;
  status: string;
  createdAt: Date;
  doneAt: Date | null;
};

export function toWireCallRequest(
  row: CallRequestRow,
  parties: {
    requesterName?: string;
    requesterRole?: string;
    targetName?: string;
    targetRole?: string;
  } = {},
) {
  return {
    id: row.id,
    context: row.context,
    context_id: row.contextId,
    channel: row.channel,
    note: row.note,
    status: row.status.toLowerCase(),
    created_at: row.createdAt.toISOString(),
    done_at: row.doneAt?.toISOString() ?? null,
    requester: {
      id: row.requesterId,
      name: parties.requesterName ?? '',
      role: (parties.requesterRole ?? '').toLowerCase(),
    },
    target: {
      id: row.targetId,
      name: parties.targetName ?? '',
      role: (parties.targetRole ?? '').toLowerCase(),
    },
  };
}

/**
 * Records one request, or returns the one already waiting.
 *
 * Tapping the same button twice must not queue two calls for the same booking —
 * the second tap means "still waiting", not "call me twice".
 */
export async function createCallRequest(input: {
  requesterId: string;
  targetId: string;
  context: CallContext;
  contextId?: string | null;
  channel: CallChannel;
  note?: string | null;
}): Promise<CallRequestRow> {
  if (input.requesterId === input.targetId) {
    throw new AppError(400, 'validation_error', 'You cannot request a call with yourself');
  }

  const target = await prisma.user.findUnique({
    where: { id: input.targetId },
    select: { id: true, status: true },
  });
  if (!target) throw new AppError(404, 'not_found', 'That account was not found');
  if (target.status !== 'ACTIVE') {
    throw new AppError(
      409,
      'target_inactive',
      'That account is not active, so it cannot receive a call request',
      undefined,
      'এই অ্যাকাউন্টটি এখন সক্রিয় নয়।',
    );
  }

  const existing = await prisma.callRequest.findFirst({
    where: {
      requesterId: input.requesterId,
      targetId: input.targetId,
      context: input.context,
      contextId: input.contextId ?? null,
      channel: input.channel,
      status: 'REQUESTED',
    },
  });
  if (existing) return existing;

  return prisma.callRequest.create({
    data: {
      requesterId: input.requesterId,
      targetId: input.targetId,
      context: input.context,
      contextId: input.contextId ?? null,
      channel: input.channel,
      note: input.note ?? null,
    },
  });
}
