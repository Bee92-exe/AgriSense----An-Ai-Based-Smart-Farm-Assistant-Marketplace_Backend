import { Request, Response } from 'express';
import { AppError } from '../lib/errors';
import { getRagHealth, queryRagService } from '../services/ragProxyService';
import { ragQuerySchema } from '../validation/rag';

export async function ragQueryHandler(req: Request, res: Response): Promise<void> {
  const parsed = ragQuerySchema.safeParse(req.body);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new AppError(
      400,
      'validation_error',
      issue?.message ?? 'Invalid RAG query payload',
      parsed.error.issues,
    );
  }

  const result = await queryRagService(parsed.data);
  res.json({
    success: true,
    ...result,
  });
}

export async function ragHealthHandler(_req: Request, res: Response): Promise<void> {
  const health = await getRagHealth();
  const statusCode = health.status === 'ok' ? 200 : 503;
  res.status(statusCode).json({
    success: health.status === 'ok',
    ...health,
  });
}
