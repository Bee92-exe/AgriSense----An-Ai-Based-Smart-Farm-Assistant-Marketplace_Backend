import path from 'path';
import dotenv from 'dotenv';
import { z } from 'zod';

// Resolve relative to this file, not process.cwd(): the API must start with the
// same environment whether it is launched from Backend/ or the repository root.
dotenv.config({ path: path.resolve(__dirname, '../../.env') });

const rawPort = process.env.PORT;
// This shell exports PORT=0. Treat it as unset so the server does not bind an
// ephemeral port that no client can discover.
const port = !rawPort || rawPort === '0' ? 3000 : Number(rawPort);

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.number().int().min(1).max(65535),
  /// Maximum Postgres connections the API pool opens. Prisma 6 derived this
  /// from the URL's `connection_limit` or its own default; Prisma 7 uses the pg
  /// adapter, so the ceiling has to be stated. 10 suits a pooled connection
  /// (Supabase's pooler already multiplexes) and stays under the pooler's own
  /// per-project limit.
  DB_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),
  /// TLS to Postgres. `auto` uses TLS in production unless DATABASE_URL already
  /// carries `sslmode`, because Prisma 6's engine defaulted to sslmode=prefer
  /// and the pg adapter does not: without this, production would silently drop
  /// to plaintext against a managed database. `disable` exists for a local
  /// Postgres that does not offer TLS.
  DB_SSL: z.enum(['auto', 'require', 'disable']).default('auto'),
  /// Number of reverse-proxy hops in front of the API. 0 means "no proxy":
  /// req.ip is the socket address and X-Forwarded-For is ignored. Set it to the
  /// hop count only when a proxy you control terminates the connection, because
  /// trusting the header on a directly exposed port lets a caller forge req.ip
  /// and step around every rate limit.
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(5).default(0),
  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
  DIRECT_URL: z.string().min(1).optional(),
  JWT_SECRET: z.string().min(32, 'JWT_SECRET must be at least 32 characters'),
  JWT_ISSUER: z.string().min(1).default('agrisense-api'),
  JWT_AUDIENCE: z.string().min(1).default('agrisense-mobile'),
  ACCESS_TOKEN_TTL_MINUTES: z.coerce.number().int().min(1).max(1440).default(15),
  REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().min(1).max(365).default(30),
  AUTH_RESET_TOKEN_TTL_MINUTES: z.coerce.number().int().min(5).max(1440).default(30),
  AUTH_RATE_LIMIT_MAX: z.coerce.number().int().min(1).default(30),
  CORS_ORIGINS: z.string().default(''),
  GEMINI_API_KEY: z.string().optional(),
  SUPABASE_URL: z.string().optional(),
  SUPABASE_ANON_KEY: z.string().optional(),
  SUPABASE_SERVICE_ROLE_KEY: z.string().optional(),
  SUPABASE_STORAGE_BUCKET: z.string().default('crop-scans'),
  /// Profile photos get their own bucket: unlike a scan they are shown to other
  /// people (a vendor's shop, an expert's answer), so they are served from a
  /// public object URL rather than a short-lived signed one.
  SUPABASE_AVATAR_BUCKET: z.string().min(1).default('avatars'),
  /// Development only: keep the auction open outside 06:00–24:00 so the bidding
  /// path can be exercised at any hour. Production ignores it, so a stray value
  /// in a deployment's variables cannot suspend the schedule.
  AUCTION_FORCE_OPEN: z.enum(['0', '1']).default('0'),
  WEATHER_API_KEY: z.string().optional(),
  WEATHER_CACHE_MINUTES: z.coerce.number().int().min(1).max(180).default(15),
  /// Comma-separated RSS URLs for the Krishi Barta ingest.
  RSS_FEEDS: z.string().default(''),
  /// Comma-separated category/listing pages for agriculture sites that publish
  /// no feed. Articles are fetched once each, throttled, and credited with a
  /// link back. Empty disables the scraper.
  NEWS_SCRAPE_URLS: z.string().default(''),
  /// Run the Krishi Barta ingest once a day inside the API process.
  NEWS_INGEST_ENABLED: z
    .enum(['true', 'false'])
    .default('true')
    .transform((value) => value === 'true'),
  /// Local hour (Asia/Dhaka, UTC+6) the daily ingest runs. 6 = 06:00.
  NEWS_INGEST_HOUR: z.coerce.number().int().min(0).max(23).default(6),
  /// Drop items older than this. The window has to cover how often the sources
  /// actually publish: Krishi Barta's newest cultivation story can be weeks old,
  /// and a tighter window then hides every real article it has.
  NEWS_MAX_AGE_DAYS: z.coerce.number().int().min(1).max(120).default(90),
  /// Deadline for one feed, covering both the request and the body read. The
  /// ingest loop is sequential, and the scheduler waits for it to settle, so a
  /// feed that stalls would hold up every feed after it and the next day's run.
  RSS_FETCH_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120_000).default(15_000),
  /// Gemini TTS key. Kept separate from GEMINI_API_KEY so reading answers aloud
  /// cannot spend the quota crop diagnosis and the assistant need. Empty reuses
  /// GEMINI_API_KEY.
  GEMINI_TTS_API_KEY: z.string().optional(),
  /// Optional second TTS key, tried when the first answers 429 (quota) or 403.
  /// It exists so a demonstration cannot be stopped by one key's daily limit.
  GEMINI_TTS_API_KEY_2: z.string().optional(),
  /// Read-aloud model. The lite model is the one Google recommends for reading
  /// long text aloud; gemini-3.8-flash-tts is the automatic fallback.
  GEMINI_TTS_MODEL: z.string().default('gemini-3.8-flash-lite-tts'),
  /// Transcription key for voice commands. Empty reuses GEMINI_API_KEY, so a
  /// deployment that wants them separated can be, without a second code path.
  GEMINI_STT_API_KEY: z.string().optional(),
  PUBLIC_API_URL: z.string().url().optional(),
  AI_RATE_LIMIT_MAX: z.coerce.number().int().min(1).default(30),
  /// What the platform keeps from each vendor sale, as a percentage. Used to
  /// derive the vendor's commission and net payout from real order subtotals.
  PLATFORM_COMMISSION_PERCENT: z.coerce.number().min(0).max(100).default(10),
  /// Base URL of the Python RAG-Anything microservice.
  RAG_SERVICE_URL: z.string().url().default('http://127.0.0.1:5070'),
  /// Optional shared API key for chatbot service-to-service calls to /api/rag/query.
  RAG_API_KEY: z.string().optional(),
  /// Timeout in milliseconds when the Node API calls the Python RAG service.
  RAG_REQUEST_TIMEOUT_MS: z.coerce.number().int().min(1000).max(120_000).default(45_000),
}).refine((cfg) => cfg.SUPABASE_AVATAR_BUCKET !== cfg.SUPABASE_STORAGE_BUCKET, {
  // The avatar bucket is made public on first upload, so pointing both settings
  // at one bucket would publish every crop scan that shares it.
  message:
    'SUPABASE_AVATAR_BUCKET must differ from SUPABASE_STORAGE_BUCKET: the avatar bucket is public, crop scans are private',
  path: ['SUPABASE_AVATAR_BUCKET'],
});

const parsed = envSchema.safeParse({ ...process.env, PORT: port });

if (!parsed.success) {
  const issues = parsed.error.issues.map((issue) => {
    const key = issue.path.join('.') || 'env';
    return `  - ${key}: ${issue.message}`;
  });
  console.error(`[env] Invalid configuration:\n${issues.join('\n')}`);
  process.exit(1);
}

export const env = {
  ...parsed.data,
  CORS_ORIGINS: parsed.data.CORS_ORIGINS.split(',')
    .map((origin) => origin.trim())
    .filter(Boolean),
};
