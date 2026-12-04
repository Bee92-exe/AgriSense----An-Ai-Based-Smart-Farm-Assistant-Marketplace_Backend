import { Response } from 'express';
import fs from 'fs';
import path from 'path';
import prisma from '../config/db';
import { parseVoiceGender } from '../lib/voice';
import { AppError } from '../lib/errors';
import { publicUserSelect, toPublicUser } from '../lib/serializers';
import { AuthRequest } from '../middleware/authMiddleware';

/**
 * Avatar files live outside `uploads/` on purpose.
 *
 * `uploads/` is rotated for temporary scan uploads (24 hours / 200 files), so a
 * profile photo kept there would vanish overnight and every account would fall
 * back to its initials. This directory is owned by the account lifecycle
 * instead: an avatar is replaced when a new one is uploaded.
 */
export function avatarUploadsDir(): string {
  const dir = path.resolve(__dirname, '../../avatar-uploads');
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return dir;
}

const AVATAR_STORED_PREFIX = '/avatars/';

/** 5 MB is generous for a face and small enough to stay inside one request. */
const AVATAR_LIMIT_BYTES = 5 * 1024 * 1024;

/**
 * The client's claimed MIME type is not evidence, and the file is served back
 * from a static mount, so the bytes are checked instead.
 */
function sniffImageType(buffer: Buffer): 'jpg' | 'png' | 'webp' | null {
  if (buffer.length > 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'jpg';
  }
  const pngMagic = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (buffer.length > 8 && buffer.subarray(0, 8).equals(pngMagic)) return 'png';
  if (
    buffer.length > 12 &&
    buffer.subarray(0, 4).toString('latin1') === 'RIFF' &&
    buffer.subarray(8, 12).toString('latin1') === 'WEBP'
  ) {
    return 'webp';
  }
  return null;
}

/** Best-effort removal of the previous photo; never fails the new upload. */
function removeStoredAvatar(stored: string | null | undefined): void {
  if (!stored || !stored.startsWith(AVATAR_STORED_PREFIX)) return;
  const dir = avatarUploadsDir();
  const resolved = path.resolve(dir, path.basename(stored));
  const prefix = dir.endsWith(path.sep) ? dir : `${dir}${path.sep}`;
  if (!resolved.startsWith(prefix)) return;
  try {
    if (fs.existsSync(resolved)) fs.unlinkSync(resolved);
  } catch {
    // A stale file is untidy, not an error worth failing the request for.
  }
}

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
 * The one profile editor every role uses.
 *
 * Names differ per role — a vendor edits a shop name, an expert a
 * specialization — but they are the same edit, so one endpoint takes whichever
 * fields the caller's role owns and ignores the rest rather than growing a route
 * per role.
 */
export const updateMyProfile = async (req: AuthRequest, res: Response): Promise<void> => {
  const userId = req.user?.id;
  if (!userId) throw new AppError(401, 'unauthenticated', 'Authentication required');

  const { name, district, farmSize, businessName, specialization, voiceGender } = req.body;

  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user) throw new AppError(404, 'not_found', 'User not found');

  const trimmedName = typeof name === 'string' ? name.trim() : undefined;
  if (trimmedName !== undefined && (trimmedName.length < 2 || trimmedName.length > 80)) {
    throw new AppError(
      400,
      'validation_error',
      'Name must be between 2 and 80 characters',
      [{ field: 'name', message: 'Name must be between 2 and 80 characters' }],
      'নাম ২ থেকে ৮০ অক্ষরের মধ্যে হতে হবে।',
    );
  }

  const trimmedDistrict =
    typeof district === 'string' && district.trim().length > 0 ? district.trim() : undefined;

  // An empty string arrives when the farmer clears the field; treating that as
  // "no change" would silently keep the old number, so it is rejected instead.
  let landSize: number | undefined;
  if (farmSize !== undefined && farmSize !== null && farmSize !== '') {
    landSize = Number(farmSize);
    if (!Number.isFinite(landSize) || landSize < 0 || landSize > 10000) {
      throw new AppError(
        400,
        'validation_error',
        'Farm size must be a number between 0 and 10000',
        [{ field: 'farmSize', message: 'Farm size must be a number between 0 and 10000' }],
        'জমির পরিমাণ ০ থেকে ১০০০০ এর মধ্যে একটি সংখ্যা হতে হবে।',
      );
    }
  }

  const shopName = typeof businessName === 'string' ? businessName.trim() : undefined;
  const expertField = typeof specialization === 'string' ? specialization.trim() : undefined;

  const updatedUser = await prisma.$transaction(async (tx) => {
    await tx.user.update({
      where: { id: userId },
      data: {
        ...(trimmedName !== undefined ? { name: trimmedName } : {}),
        ...(trimmedDistrict !== undefined ? { location: trimmedDistrict } : {}),
        ...(voiceGender !== undefined ? { voiceGender: parseVoiceGender(voiceGender) } : {}),
      },
    });

    if (user.role === 'FARMER' && landSize !== undefined) {
      await tx.farmer.update({ where: { userId }, data: { landSize } });
    } else if (user.role === 'VENDOR' && shopName !== undefined && shopName.length > 0) {
      await tx.vendor.update({ where: { userId }, data: { shopName } });
    } else if (user.role === 'EXPERT' && expertField !== undefined) {
      await tx.expert.update({ where: { userId }, data: { specialization: expertField } });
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

/**
 * Stores a profile photo for the signed-in account.
 *
 * multer has already written the bytes to disk by the time this runs; the file
 * is sniffed, renamed to its real type and moved into the avatar directory so
 * the static mount serves it with the right content type.
 */
export const updateAvatar = async (req: AuthRequest, res: Response): Promise<void> => {
  const userId = req.user?.id;
  if (!userId) throw new AppError(401, 'unauthenticated', 'Authentication required');

  const file = req.file;
  if (!file) {
    throw new AppError(400, 'validation_error', 'An image is required', [
      { field: 'image', message: 'An image is required' },
    ], 'একটি ছবি দিন।');
  }

  try {
    if (file.size > AVATAR_LIMIT_BYTES) {
      throw new AppError(400, 'validation_error', 'Image must be 5 MB or smaller', [
        { field: 'image', message: 'Image must be 5 MB or smaller' },
      ], 'ছবির আকার ৫ মেগাবাইটের কম হতে হবে।');
    }

    const bytes = fs.readFileSync(file.path);
    const type = sniffImageType(bytes);
    if (type === null) {
      throw new AppError(400, 'validation_error', 'Only JPEG, PNG or WebP images are accepted', [
        { field: 'image', message: 'Only JPEG, PNG or WebP images are accepted' },
      ], 'শুধু JPEG, PNG বা WebP ছবি নেওয়া হয়।');
    }

    const filename = `${userId.replace(/-/g, '')}-${Date.now()}.${type}`;
    const destination = path.join(avatarUploadsDir(), filename);
    fs.renameSync(file.path, destination);

    const previous = await prisma.user.findUnique({
      where: { id: userId },
      select: { avatarUrl: true },
    });

    const user = await prisma.user.update({
      where: { id: userId },
      data: { avatarUrl: `${AVATAR_STORED_PREFIX}${filename}` },
      select: publicUserSelect,
    });

    // Only once the new path is committed, so a failed write cannot leave the
    // account pointing at a deleted file.
    removeStoredAvatar(previous?.avatarUrl);

    res.status(200).json({
      success: true,
      message: 'Profile photo updated',
      user: toPublicUser(user),
    });
  } finally {
    // multer's temp path is gone after the rename; this only cleans up a file
    // that failed validation.
    if (fs.existsSync(file.path)) {
      try {
        fs.unlinkSync(file.path);
      } catch {
        // Best effort.
      }
    }
  }
};
