import rateLimit from 'express-rate-limit';
import { env } from '../config/env';

const WINDOW_MS = 15 * 60 * 1000;

const base = {
  windowMs: WINDOW_MS,
  limit: env.AUTH_RATE_LIMIT_MAX,
  standardHeaders: 'draft-7' as const,
  legacyHeaders: false,
  message: {
    success: false,
    code: 'rate_limited',
    message: 'Too many attempts. Please try again later.',
    message_bn: 'অনেকবার চেষ্টা করা হয়েছে। কিছুক্ষণ পরে আবার চেষ্টা করুন।',
  },
};

export const authLimiter = rateLimit(base);

// Only failed logins consume the budget, so a busy legitimate user is not
// locked out by their own successful sign-ins.
export const loginLimiter = rateLimit({ ...base, skipSuccessfulRequests: true });

export const sensitiveLimiter = rateLimit({
  ...base,
  limit: Math.max(5, Math.ceil(env.AUTH_RATE_LIMIT_MAX / 3)),
});

export const aiLimiter = rateLimit({
  ...base,
  windowMs: 60 * 1000,
  limit: env.AI_RATE_LIMIT_MAX,
  message: {
    success: false,
    code: 'rate_limited',
    message: 'Too many AI requests. Please try again shortly.',
    message_bn: 'অনেকবার এআই অনুরোধ করা হয়েছে। একটু পরে আবার চেষ্টা করুন।',
  },
});

/**
 * Crop recommendations spend Gemini capacity like the AI routes, but they
 * get their own counter: advice traffic from a farmer must not throttle a
 * voice session on the same shared IP, and a non-farmer account that cannot
 * use the farmer-only AI routes must not debit that budget either.
 */
export const cropAdviceLimiter = rateLimit({
  ...base,
  windowMs: 60 * 1000,
  limit: env.AI_RATE_LIMIT_MAX,
  message: {
    success: false,
    code: 'rate_limited',
    message: 'Too many AI requests. Please try again shortly.',
    message_bn: 'অনেকবার এআই অনুরোধ করা হয়েছে। একটু পরে আবার চেষ্টা করুন।',
  },
});

/**
 * Broad per-IP ceiling for every API route.
 *
 * The per-router limiters (authLimiter, aiLimiter) only cover the routers that
 * apply them. Everything else — orders, diagnosis uploads, products, vendor and
 * expert routes — had no ceiling at all, so one signed-in account could loop an
 * endpoint that costs a Gemini call or a heavy query. This is the backstop; the
 * tighter limiters still apply on top.
 *
 * 300 per 15 minutes is roughly one request every three seconds sustained, well
 * above normal app use and low enough to stop a loop.
 */
export const apiLimiter = rateLimit({
  ...base,
  limit: 300,
  // These paths already run a tighter limiter of their own. Counting them here
  // too would charge one request against two budgets, let the inner limiter's
  // quota headers overwrite this one's, and let a rejected AI retry drain the
  // allowance that catalogue and sign-in requests depend on.
  // Case-insensitive on purpose: Express matches routes case-insensitively, so
  // /api/AI/ask still reaches aiRoutes and has to be recognised here too.
  // The crop recommendation is an AI route in the same sense: it spends Gemini
  // capacity under its own limiter, so it is skipped here as well. It is
  // matched exactly, not as a prefix: only the POST route has a replacement
  // limiter, so anything else under /crops/recommend must keep this ceiling
  // instead of reaching the 404 handler unthrottled.
  skip: (req) =>
    /^\/(auth|ai|voice)(\/|$)/i.test(req.path) || /^\/crops\/recommend\/?$/i.test(req.path),
  message: {
    success: false,
    code: 'rate_limited',
    message: 'Too many requests. Please try again later.',
    message_bn: 'অনেকবার অনুরোধ করা হয়েছে। কিছুক্ষণ পরে আবার চেষ্টা করুন।',
  },
});
