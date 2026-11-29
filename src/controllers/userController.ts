import { Request, Response } from 'express';
import type { VoiceGender } from '@prisma/client';
import prisma from '../config/db';
import { AppError } from '../lib/errors';
import { publicUserSelect, toPublicUser } from '../lib/serializers';
import { AuthRequest } from '../middleware/authMiddleware';

export const getMyProfile = async (req: AuthRequest, res: Response): Promise<void> => {
  const userId = req.user?.id;
  if (!userId) throw new AppError(401, 'unauthenticated', 'Authentication required');

  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: publicUserSelect,
  });

  if (!user) throw new AppError(404, 'not_found', 'User not found');

  res.status(200).json({ success: true, user: toPublicUser(user) });
};

/**
 * Validates the voice value before it reaches Prisma.
 *
 * An unchecked string here would be a 500 from the database rather than a 400
 * from the API, and the app would show "something went wrong" instead of "that
 * is not a voice".
 */
function parseVoiceGender(raw: unknown): VoiceGender {
  const value = String(raw ?? '').trim().toUpperCase();
  if (value === 'FEMALE' || value === 'MALE') return value;
  throw new AppError(
    400,
    'validation_error',
    "voiceGender must be 'FEMALE' or 'MALE'",
    undefined,
    'কণ্ঠস্বর হয় নারী বা পুরুষ হতে হবে।',
  );
}

export const updateMyProfile = async (req: AuthRequest, res: Response): Promise<void> => {
  const userId = req.user?.id;
  if (!userId) throw new AppError(401, 'unauthenticated', 'Authentication required');

  const { name, district, farmSize, businessName, specialization, voiceGender } = req.body;

  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user) throw new AppError(404, 'not_found', 'User not found');

  const updatedUser = await prisma.$transaction(async (tx) => {
    await tx.user.update({
      where: { id: userId },
      data: {
        ...(name !== undefined ? { name } : {}),
        ...(district !== undefined ? { location: district } : {}),
        ...(voiceGender !== undefined ? { voiceGender: parseVoiceGender(voiceGender) } : {}),
      },
    });

    if (user.role === 'FARMER' && farmSize !== undefined) {
      await tx.farmer.update({
        where: { userId },
        data: { landSize: parseFloat(farmSize) },
      });
    } else if (user.role === 'VENDOR' && businessName !== undefined) {
      await tx.vendor.update({
        where: { userId },
        data: { shopName: businessName },
      });
    } else if (user.role === 'EXPERT' && specialization !== undefined) {
      await tx.expert.update({
        where: { userId },
        data: { specialization },
      });
    }

    return tx.user.findUnique({ where: { id: userId }, select: publicUserSelect });
  });

  if (!updatedUser) throw new AppError(404, 'not_found', 'User not found');

  res.status(200).json({
    success: true,
    message: 'Profile updated successfully',
    user: toPublicUser(updatedUser),
  });
};
