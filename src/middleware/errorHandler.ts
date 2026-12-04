import { NextFunction, Request, Response } from 'express';
import { Prisma } from '../generated/prisma/client';
import multer from 'multer';
import { AppError } from '../lib/errors';

export const notFoundHandler = (_req: Request, res: Response): void => {
  res.status(404).json({ success: false, code: 'not_found', message: 'Route not found', message_bn: 'পৃষ্ঠা পাওয়া যায়নি' });
};

/**
 * Express identifies this as the error handler by its four-argument signature.
 * Client-facing messages never include a stack, a query, or an upstream error.
 */
export const errorHandler = (
  err: unknown,
  _req: Request,
  res: Response,
  _next: NextFunction,
): void => {
  if (err instanceof AppError) {
    res.status(err.statusCode).json({
      success: false,
      code: err.code,
      message: err.message,
      message_bn: err.messageBn ?? null,
      ...(err.details === undefined ? {} : { details: err.details }),
    });
    return;
  }

  // Multer rejects oversized or unexpected uploads before the handler runs, so
  // the controller's own 413 never fires. Map it here or the client sees a 500.
  if (err instanceof multer.MulterError) {
    // Generic, not audio-specific: this handler covers every multer route, and
    // an oversized profile photo was being reported as "Audio file is too
    // large". The client does not match on the code.
    const tooLarge = err.code === 'LIMIT_FILE_SIZE';
    res.status(tooLarge ? 413 : 400).json({
      success: false,
      code: tooLarge ? 'file_too_large' : 'upload_error',
      message: tooLarge ? 'File is too large' : err.message,
      message_bn: tooLarge ? 'ফাইলটি খুব বড়।' : 'ফাইলটি আপলোড করা যায়নি।',
    });
    return;
  }

  if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {    res.status(409).json({
      success: false,
      code: 'conflict',
      message: 'That record already exists',
      message_bn: 'এই তথ্য আগে থেকেই আছে',
    });
    return;
  }

  console.error('[error]', err instanceof Error ? err.message : 'Unknown error');
  res.status(500).json({
    success: false,
    code: 'internal_error',
    message: 'Internal server error',
    message_bn: 'সার্ভারে সমস্যা হয়েছে। পরে আবার চেষ্টা করুন।',
  });
};
