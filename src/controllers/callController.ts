import { Response } from 'express';
import prisma from '../config/db';
import { AppError } from '../lib/errors';
import type { AuthRequest } from '../middleware/authMiddleware';
import {
  CALL_CONTEXTS,
  createCallRequest,
  pickChannel,
  toWireCallRequest,
  type CallContext,
} from '../services/callRequests';

const PARTIES = {
  requester: { select: { id: true, name: true, role: true } },
  target: { select: { id: true, name: true, role: true } },
};

function userId(req: AuthRequest): string {
  if (!req.user) throw new AppError(401, 'unauthenticated', 'Authentication required');
  return req.user.id;
}

/**
 * POST /calls — the generic entry point.
 *
 * The role-specific routes (an expert's booking, a vendor's customer) derive the
 * target on the server; this one exists for a caller that already holds a real
 * account id and has a legitimate reason to reach it.
 */
export const createCall = async (req: AuthRequest, res: Response): Promise<void> => {
  const requesterId = userId(req);
  const body = (req.body ?? {}) as Record<string, unknown>;

  const targetId = typeof body.target_user_id === 'string' ? body.target_user_id.trim() : '';
  if (!targetId) {
    throw new AppError(400, 'validation_error', 'A target account is required');
  }
  const requestedContext = typeof body.context === 'string' ? body.context.trim() : '';
  // No silent default: "customer" was a guess that let a caller post a bare body
  // and land in whichever list the fallback named.
  if (!(CALL_CONTEXTS as readonly string[]).includes(requestedContext)) {
    throw new AppError(
      400,
      'validation_error',
      `context must be one of ${CALL_CONTEXTS.join(', ')}`,
      [{ field: 'context', message: 'Unknown context', message_bn: 'সংশ্লিষ্ট ধরনটি সঠিক নয়।' }],
      'সংশ্লিষ্ট ধরনটি সঠিক নয়।',
    );
  }
  const context = requestedContext as CallContext;

  const created = await createCallRequest({
    requesterId,
    targetId,
    context,
    contextId: typeof body.context_id === 'string' ? body.context_id : null,
    channel: pickChannel(body.channel),
    note: typeof body.note === 'string' ? body.note.slice(0, 300) : null,
  });

  const row = await prisma.callRequest.findUnique({
    where: { id: created.id },
    include: PARTIES,
  });

  res.status(201).json({
    success: true,
    request: toWireCallRequest(row ?? created, {
      requesterName: row?.requester.name,
      requesterRole: row?.requester.role,
      targetName: row?.target.name,
      targetRole: row?.target.role,
    }),
  });
};

/**
 * GET /calls/mine — what is waiting for me, and what I am waiting on.
 *
 * Both sides are returned because the requester needs to see that their request
 * is still open, and the target needs to act on it.
 */
export const listMyCalls = async (req: AuthRequest, res: Response): Promise<void> => {
  const me = userId(req);

  const [incoming, outgoing] = await Promise.all([
    prisma.callRequest.findMany({
      where: { targetId: me, status: 'REQUESTED' },
      include: PARTIES,
      orderBy: { createdAt: 'asc' },
      take: 50,
    }),
    prisma.callRequest.findMany({
      where: { requesterId: me, status: 'REQUESTED' },
      include: PARTIES,
      orderBy: { createdAt: 'desc' },
      take: 20,
    }),
  ]);

  const wire = (row: (typeof incoming)[number]) =>
    toWireCallRequest(row, {
      requesterName: row.requester.name,
      requesterRole: row.requester.role,
      targetName: row.target.name,
      targetRole: row.target.role,
    });

  res.status(200).json({
    success: true,
    incoming: incoming.map(wire),
    outgoing: outgoing.map(wire),
  });
};

/** POST /calls/:id/done — either side can close it once the call happened. */
export const completeCall = async (req: AuthRequest, res: Response): Promise<void> => {
  const me = userId(req);
  const id = String(req.params.id);

  const existing = await prisma.callRequest.findUnique({ where: { id } });
  if (!existing || (existing.requesterId !== me && existing.targetId !== me)) {
    // Someone else's request is reported as missing, not forbidden: its
    // existence is not something to confirm to an unrelated account.
    throw new AppError(404, 'not_found', 'Call request not found');
  }

  if (existing.status === 'DONE') {
    res.status(200).json({ success: true, status: 'done' });
    return;
  }

  const updated = await prisma.callRequest.update({
    where: { id },
    data: { status: 'DONE', doneAt: new Date() },
    include: PARTIES,
  });

  res.status(200).json({
    success: true,
    status: 'done',
    request: toWireCallRequest(updated, {
      requesterName: updated.requester.name,
      requesterRole: updated.requester.role,
      targetName: updated.target.name,
      targetRole: updated.target.role,
    }),
  });
};
