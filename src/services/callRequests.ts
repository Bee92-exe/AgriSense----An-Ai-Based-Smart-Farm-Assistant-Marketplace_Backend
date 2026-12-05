import prisma from '../config/db';
import { AppError } from '../lib/errors';
import { notify } from './notifications';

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

/// The most open requests one account may have at a time. Without a ceiling the
/// generic endpoint is a way to fill someone's list, and the person receiving it
/// has no way to tell a real request from a stray tap.
const MAX_OPEN_OUTGOING = 20;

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
 * Refuses a request between two accounts that have no business with each other.
 *
 * A call button is a way to reach someone you are already working with, not a
 * directory of every phone number on the platform. Without this check any
 * signed-in account could name any other account in the body of `POST /calls`
 * and put itself in their inbox.
 *
 * Every allowed pair is proven from a row that already exists: a consultation
 * both of them are part of, a question an expert has picked up, or an order /
 * customer note that ties a shop to a buyer. Nothing here trusts the client's
 * account id on its own.
 */
export async function assertCallRelationship(input: {
  requesterId: string;
  targetId: string;
  context: CallContext;
  contextId?: string | null;
}): Promise<void> {
  const { requesterId, targetId, context, contextId } = input;

  const refused = () =>
    new AppError(
      403,
      'call_not_allowed',
      'A call can only be requested from someone you are already connected to',
      undefined,
      'শুধু পরিচিত কারও সাথে যোগাযোগের অনুরোধ করা যাবে।',
    );

  if (context === 'booking' || context === 'question') {
    if (!contextId) {
      throw new AppError(
        400,
        'validation_error',
        `A ${context} call request needs the ${context} it refers to`,
        [{ field: 'context_id', message: 'context_id is required', message_bn: 'সংশ্লিষ্ট আইডি দিন।' }],
        'সংশ্লিষ্ট আইডি দিন।',
      );
    }
  }

  if (context === 'booking') {
    // Either side of the consultation may ask the other for a call.
    const booking = await prisma.consultationBooking.findFirst({
      where: {
        id: contextId as string,
        OR: [
          { farmerId: requesterId, plan: { expert: { userId: targetId } } },
          { farmerId: targetId, plan: { expert: { userId: requesterId } } },
        ],
      },
      select: { id: true },
    });
    if (!booking) throw refused();
    return;
  }

  if (context === 'question') {
    const question = await prisma.expertQuestion.findFirst({
      where: {
        id: contextId as string,
        OR: [
          { farmerId: requesterId, expert: { userId: targetId } },
          { farmerId: targetId, expert: { userId: requesterId } },
        ],
      },
      select: { id: true },
    });
    if (!question) throw refused();
    return;
  }

  // A customer relationship is an order or a note between this shop and this
  // buyer, in either direction: a shop may call its customer, and a farmer may
  // call the shop they bought from.
  const [order, note] = await Promise.all([
    prisma.order.findFirst({
      where: {
        OR: [
          { userId: requesterId, vendor: { userId: targetId } },
          { userId: targetId, vendor: { userId: requesterId } },
        ],
      },
      select: { id: true },
    }),
    prisma.vendorCustomerNote.findFirst({
      where: {
        OR: [
          { customerId: requesterId, vendor: { userId: targetId } },
          { customerId: targetId, vendor: { userId: requesterId } },
        ],
      },
      select: { id: true },
    }),
  ]);
  if (!order && !note) throw refused();
}

/**
 * Records one request after proving the two accounts are connected, or returns
 * the one already waiting.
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

  await assertCallRelationship(input);

  const [target, requester] = await Promise.all([
    prisma.user.findUnique({
      where: { id: input.targetId },
      select: { id: true, status: true },
    }),
    prisma.user.findUnique({
      where: { id: input.requesterId },
      select: { name: true },
    }),
  ]);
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

  const open = await prisma.callRequest.count({
    where: { requesterId: input.requesterId, status: 'REQUESTED' },
  });
  if (open >= MAX_OPEN_OUTGOING) {
    throw new AppError(
      429,
      'too_many_requests',
      'Too many open call requests. Wait for some of them to be answered.',
      undefined,
      'অনেকগুলো অনুরোধ এখনো অপেক্ষায় আছে। কিছু উত্তর পাওয়ার পর আবার চেষ্টা করুন।',
    );
  }

  const created = await prisma.callRequest.create({
    data: {
      requesterId: input.requesterId,
      targetId: input.targetId,
      context: input.context,
      contextId: input.contextId ?? null,
      channel: input.channel,
      note: input.note ?? null,
    },
  });

  // The bell on the other side is how they find out, since nothing is pushed to
  // a phone that is not open.
  await notify({
    userId: input.targetId,
    kind: 'call_request',
    titleBn:
      input.channel === 'message' ? 'নতুন বার্তার অনুরোধ' : 'নতুন কলের অনুরোধ',
    bodyBn: `${requester?.name ?? 'একজন'} আপনার সাথে যোগাযোগ করতে চান।`,
  });

  return created;
}
