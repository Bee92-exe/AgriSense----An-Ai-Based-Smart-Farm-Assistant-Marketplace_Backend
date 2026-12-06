import { z } from 'zod';

export const ragQuerySchema = z.object({
  question: z.string().trim().min(1, 'Question is required').max(1000, 'Question is too long'),
  language: z.enum(['bn', 'en', 'banglish']).optional(),
  conversation_history: z
    .array(
      z.object({
        role: z.enum(['user', 'assistant']),
        content: z.string().trim().min(1).max(2000),
      }),
    )
    .max(10)
    .optional(),
  mode: z.enum(['local', 'global', 'hybrid', 'naive', 'mix']).optional(),
});

export type RagQueryInput = z.infer<typeof ragQuerySchema>;
