import { Response } from 'express';
import { Jimp } from 'jimp';
import prisma from '../config/db';
import { parseVoiceGender } from '../lib/voice';
import { AppError } from '../lib/errors';
import { readImageDimensions, readWebpDimensions } from '../lib/imageFormat';
import { publicUserSelect, toPublicUser } from '../lib/serializers';
import { deleteAvatarImage, uploadAvatarImage } from '../services/storageService';
import { AuthRequest } from '../middleware/authMiddleware';

/** 5 MB is generous for a face and small enough to stay inside one request. */
const AVATAR_LIMIT_BYTES = 5 * 1024 * 1024;

/// Ceiling on the decoded bitmap, not the pixel count: a 16-bit RGBA PNG costs
/// eight bytes per pixel where an 8-bit JPEG costs four, so the same dimensions
/// can be eight times the memory. 96 MiB leaves room for the request itself and
/// the copy Jimp keeps while decoding on a 512 MiB instance.
const MAX_AVATAR_DECODED_BYTES = 96 * 1024 * 1024;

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

  // Absent means "no change"; an empty string means the farmer cleared the box,
  // which has to remove the number rather than quietly keep the old one.
  let landSize: number | null | undefined;
  if (farmSize !== undefined && farmSize !== null) {
    if (typeof farmSize !== 'string' && typeof farmSize !== 'number') {
      throw new AppError(
        400,
        'validation_error',
        'Farm size must be a number',
        [{ field: 'farmSize', message: 'Farm size must be a number' }],
        'জমির পরিমাণ একটি সংখ্যা হতে হবে।',
      );
    }

    // `Number('   ')` is 0 and `Number(true)` is 1, so a blank or boolean value
    // would otherwise be stored as a real figure.
    const raw = typeof farmSize === 'string' ? farmSize.trim() : farmSize;
    if (raw === '') {
      landSize = null;
    } else {
      landSize = Number(raw);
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
 * multer keeps the bytes in memory (they are at most 5 MB and are handed to
 * object storage immediately, so a temp file would only be another thing to
 * clean up). The type is read from the bytes, and the durable reference comes
 * back from the storage service; the app receives the public URL built from it.
 */
export const updateAvatar = async (req: AuthRequest, res: Response): Promise<void> => {
  const userId = req.user?.id;
  if (!userId) throw new AppError(401, 'unauthenticated', 'Authentication required');

  const file = req.file;
  if (!file || !file.buffer) {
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

    const type = sniffImageType(file.buffer);
    if (type === null) {
      throw new AppError(400, 'validation_error', 'Only JPEG, PNG or WebP images are accepted', [
        { field: 'image', message: 'Only JPEG, PNG or WebP images are accepted' },
      ], 'শুধু JPEG, PNG বা WebP ছবি নেওয়া হয়।');
    }

    // The magic-byte check above only reads a few bytes, so a truncated or
    // corrupt file with an intact header would pass — and then replace a photo
    // that worked. A file that fails here must not reach storage.
    const unreadable = new AppError(400, 'validation_error', 'That image could not be read', [
      { field: 'image', message: 'That image could not be read' },
    ], 'ছবিটি পড়া যাচ্ছে না। অন্য ছবি বেছে নিন।');

    // The size limit bounds the file, not the bitmap: a 5 MB PNG can declare
    // 30000x30000 and expand to gigabytes. WebP has no Jimp plugin, so its
    // dimensions come from the container header. Either way the bitmap size is
    // known before the bytes reach a decoder or storage.
    const size =
      type === 'webp'
        ? readWebpDimensions(file.buffer)
        : readImageDimensions(file.buffer);
    if (!size) throw unreadable;

    const decodedBytes = size.width * size.height * size.bytesPerPixel;
    if (decodedBytes > MAX_AVATAR_DECODED_BYTES) {
      // Its own message: "could not be read" is wrong for a photo that is
      // perfectly readable and merely too large to decode.
      throw new AppError(400, 'validation_error', 'That photo is too large — choose a smaller one', [
        { field: 'image', message: 'That photo is too large' },
      ], 'ছবিটি খুব বড়। ছোট একটি ছবি বেছে নিন।');
    }

    // WebP cannot be decoded here, so the container parse above is the proof it
    // holds an image; every other format is decoded to prove it has pixels.
    if (type !== 'webp') {
      try {
        const decoded = await Jimp.fromBuffer(file.buffer);
        if (!decoded.bitmap?.width || !decoded.bitmap?.height) throw new Error('no pixels');
      } catch {
        throw unreadable;
      }
    }

    const mime = type === 'png' ? 'image/png' : type === 'webp' ? 'image/webp' : 'image/jpeg';
    const stored = await uploadAvatarImage(file.buffer, mime, userId);

    // Inside the rollback scope: a failure here would otherwise leave the object
    // just uploaded orphaned in the bucket.
    let previous: { avatarUrl: string | null } | null = null;
    let user;
    try {
      previous = await prisma.user.findUnique({
        where: { id: userId },
        select: { avatarUrl: true },
      });

      user = await prisma.user.update({
        where: { id: userId },
        data: { avatarUrl: stored.storedRef },
        select: publicUserSelect,
      });
    } catch (error) {
      // The row still points at the old photo, so the object just written is
      // unreachable; remove it instead of leaving it orphaned in the bucket.
      await deleteAvatarImage(stored.storedRef);
      throw error;
    }

    // Only once the new reference is committed, so a failed write cannot leave
    // the account pointing at a deleted object.
    await deleteAvatarImage(previous?.avatarUrl);

    res.status(200).json({
      success: true,
      message: 'Profile photo updated',
      user: toPublicUser(user),
    });
  } catch (error) {
    // A missing bucket is a configuration problem, not a bad request: say so
    // with a 503 the app can report instead of a generic 500.
    if (!(error instanceof AppError)) {
      console.error(
        '[users] avatar upload failed:',
        error instanceof Error ? error.message : error,
      );
      throw new AppError(
        503,
        'storage_unavailable',
        'The profile photo could not be stored',
        undefined,
        'ছবিটি সংরক্ষণ করা যায়নি। আবার চেষ্টা করুন।',
      );
    }
    throw error;
  }
};
