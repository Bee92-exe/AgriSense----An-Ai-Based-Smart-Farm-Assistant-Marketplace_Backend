# AgriSense — Threat Model

Scope: `Bee92-exe/AgriSense----An-Ai-Based-Smart-Farm-Assistant-Marketplace_Backend` (Express 5 + Prisma/PostgreSQL API) and `..._Frontend` (Flutter client). Neither repo has a security model file. No infrastructure repository: per the owner, the API runs on a PaaS (Render/Railway/Vercel class) with Supabase (Postgres + Storage), and there is no IaC. Deployment facts below come from the code (`src/config/env.ts`, `src/app.ts`) and that answer.

> Known weaknesses and accepted risks are tracked privately in `.ai/security-gaps.md`, which is not committed. Ask the owner for the current copy: this file is the design, not the to-do list.

## 1. System overview and trust boundaries

| Component | Code | Notes |
|---|---|---|
| **Mobile App** | Frontend `lib/` (`lib/data/remote/api_client.dart`, `token_store.dart`), `android/`, `ios/` | One binary for all four roles; only routing differs. The owner says only Android/iOS ship. |
| **Auth** | Backend `src/controllers/authController.ts`, `src/lib/tokens.ts`, `src/lib/password.ts`, `src/middleware/authMiddleware.ts`, `src/middleware/rateLimit.ts`, `src/validation/auth.ts` | JWT access (HS256, 15 min, `tv` token version) + rotating opaque refresh tokens (sha256 in DB). |
| **API** | Backend `src/routes/*`, `src/controllers/*` (farmer, order, vendor, expert, news, crop, weather, dashboard, product) | Business logic. Role/status gates come from middleware applied per router. |
| **Admin Console API** | Backend `src/routes/adminRoutes.ts`, `src/controllers/adminController.ts` | `ADMIN` only. Approves vendors/experts, sets user status, resets passwords, audit log. |
| **AI & RAG** | Backend `src/controllers/aiController.ts`, `diagnosisController.ts`, `src/services/rag/*`, `ragService.ts`, `ttsService.ts`, `dialectService.ts` | Gemini vision/text, pgvector retrieval, Google TTS. |
| **Storage & Integrations** | Backend `src/services/storageService.ts`, `weatherService.ts`, `rssService.ts`, `newsController.ts` (RSS ingest) | Supabase private bucket via service-role key; outbound fetches. |
| **Data** | Backend `prisma/schema.prisma`, `prisma/migrations/*` | PostgreSQL on Supabase. |

Trust boundaries:
1. Internet → API: every request is untrusted. The mobile app sends no Origin, so CORS (`src/app.ts`) is not an auth control.
2. Authenticated user → another user's data: tenant isolation between farmers, vendors and experts is enforced only in controller `where` clauses.
3. PENDING → ACTIVE: vendor and expert accounts self-register as `PENDING`. `requireActiveAccount` is the gate.
4. Non-admin → ADMIN: `ADMIN` cannot be registered (`registerSchema` role enum) and is assigned only by promotion.
5. API → third parties (Gemini, Google TTS, weather API, RSS feeds, Supabase Storage), using server-held keys.
6. Device → API: tokens are held on the phone.

## 2. Entry points and who can reach them

- **Unauthenticated:** `/api/auth/register|login|refresh|logout|password/forgot|password/reset`; `GET /api/products`, `/api/products/:id`, `/api/products/categories`; `/health`.
- **Any authenticated user, any status:** `/api/users/me` (GET/PUT), `/api/dashboard/summary`, `/api/auth/password/change`.
- **Authenticated + ACTIVE:** `/api/news`, `/api/weather`, `/api/meta`, `/api/crops`, `/api/calendar`, `/api/orders` (GET), `/api/articles`, `/api/questions`, `/api/vendors/*`, `/api/products/matched/:diagnosisId`.
- **FARMER:** `/api/diagnosis/*` (multipart upload, 10 MB, multer `uploads/`), `/api/ai/*` and `/api/voice/*` (`aiLimiter`), order create/cancel, vendor rating.
- **VENDOR:** `/api/vendor/*` (products, orders, customer notes, follow-ups).
- **EXPERT:** `/api/expert/*` (diagnosis review, news drafts and approval, knowledge base edit plus re-embed, articles, questions, consultation plans and bookings, peers).
- **ADMIN:** `/api/admin/*`, `POST /api/news/ingest`. `POST /api/news` is open to ADMIN and EXPERT.
- **Dev-only (out of scope):** `/uploads` static, mounted only when `NODE_ENV !== 'production'`.

## 3. Assets and sensitivity

The owner named all of these as critical:
- **Farmer personal data:** mobile numbers (the login identifier), name, district/location, land size, diagnosis history and images.
- **Admin accounts and the vendor/expert approval flow:** whoever can approve controls who sells and who advises.
- **Orders, vendor payouts and commissions:** order totals, `PLATFORM_COMMISSION_PERCENT`, `VendorPayout`.
- **Safety of AI treatment advice:** diagnosis results, the RAG knowledge base (`KnowledgeChunk`, editable by experts), published Krishi Barta news, and the blocked-measure safety filter.
- **API keys and quota:** `GEMINI_API_KEY`, `GEMINI_TTS_API_KEY`, `GEMINI_TTS_API_KEY_2`, `GEMINI_STT_API_KEY`, `WEATHER_API_KEY`, `SUPABASE_SERVICE_ROLE_KEY` (full storage access), `JWT_SECRET`, `DATABASE_URL`.

## 4. Attacker profiles that matter

The owner says anyone on the internet can create an account through public sign-up. Every self-registered account starts `PENDING` (`register` in `authController.ts`) and needs admin approval before `requireActiveAccount` lets it through. One exception, and it is the operator's to make: when `autoApproveFarmers` is on in the console, a farmer account is created `ACTIVE`. That switch defaults to off, is settable only by an admin, and covers farmers alone — a vendor or an expert still waits, because someone has to vouch for a shop or a credential. With it on, the barrier for a farmer is the account itself rather than an approval, which is a decision to record here rather than a gap in the rule. The relevant attackers are:
1. **Anonymous internet attacker:** credential stuffing and brute force on login, enumeration, abuse of public product endpoints.
2. **Approved farmer (self-registered, then made ACTIVE by an admin):** IDOR on orders, diagnoses and vendors; order and price manipulation; AI/TTS quota abuse.
3. **Self-registered farmer, vendor or expert still PENDING:** tries to act before approval.
4. **Approved vendor:** reads other vendors' orders, customers or payouts; tampers with prices; reads farmer PII beyond their own customers.
5. **Approved expert:** writes harmful advice into the knowledge base or news, touches other experts' content, or escalates.
6. **Stolen device or token holder:** misuse of refresh tokens.

## 5. Existing controls (observed in code)

- `helmet()`, `x-powered-by` disabled, JSON body capped at 100 kb, origin-allowlist CORS.
- Argon2id password hashing (`src/lib/password.ts`, OWASP parameters), a dummy hash to equalise timing, a common-password blocklist (`src/validation/password.ts`), and account lockout (`failedLoginAttempts`/`lockedUntil`).
- Rate limits: `authLimiter`, `loginLimiter` (counts failures only), `sensitiveLimiter`, `aiLimiter` (`src/middleware/rateLimit.ts`).
- JWT pinned to HS256 with issuer and audience checks. `tokenVersion` is checked against the DB on every request (`authenticateToken`). Refresh-token rotation with replay detection, which revokes all sessions (`rotateSession`).
- Self-service password reset fails closed (`forgotPassword` returns 503). Recovery is an audited admin reset.
- Zod validation through `validateBody` on auth and admin routes. Many vendor/expert/order handlers parse `req.body` by hand.
- Error handler never returns stacks or Prisma errors.
- Images: MIME is sniffed from magic bytes (`sniffImageMime`), uploaded to a private Supabase bucket, served through 10-minute signed URLs. Unknown external URLs are refused in production.
- Admin actions are written to `AdminAuditLog`.
- Mobile: tokens are kept in `flutter_secure_storage` (`token_store.dart`). The API base URL comes from `--dart-define=API_BASE_URL`, and the default is a cleartext dev host.

## 6. Security invariants

**Authentication (CWE-287, CWE-307, CWE-613)**
- Every non-public router starts with `authenticateToken`. Tokens are verified only by `verifyAccessToken` (HS256, iss/aud) and invalidated by a `tokenVersion` mismatch.
- Any password change, reset, suspension or removal must increment `tokenVersion` and revoke refresh tokens, as `resetPassword`, `suspendVendor` and `revokeAllSessions` do. A new status-changing path that skips this is a bug.
- Login must keep the lockout and `burnPasswordComparison`. No route may disclose whether a mobile number is registered.
- No path may produce a password-reset token, since none is ever issued. A reset token must never be logged.

**Authorization and tenant isolation (CWE-639, CWE-285, CWE-862)**
- Role and status are gated per router with `requireActiveAccount` + `requireRole(...)` (`src/middleware/authMiddleware.ts`). Routers that only use `authenticateToken` (`userRoutes`, `dashboardRoutes`, `/auth/password/change`) must expose only the caller's own data, so a PENDING user stays harmless.
- Every lookup by `req.params.id` of a record that belongs to a user must also scope by owner: the farmer's `userId` (e.g. `getOrder` uses `findFirst({ id, userId })`), the vendor's `vendorId` (vendor orders, products, customer notes), or the expert's id (articles, plans, bookings). Records that are public or shared are deliberately not owner-scoped: `getProductById` reads the catalogue by id alone, and that is intended. Authorized administrative actions are exempt by design: `verifyVendor` and the other `adminRoutes` handlers read and update another user's record by id, and the `requireRole('ADMIN')` gate on that router is what authorizes them — an owner predicate there would make the admin console impossible. Exception: diagnosis review is a shared queue. Any ACTIVE expert may review any `PENDING_REVIEW` case (`reviewDiagnosis` checks status, not ownership), and that is intended. `findUnique({ where: { id } })` followed by an update, with no owner check, is the anti-pattern.
- Vendor views of customers expose only farmers who ordered from that vendor.
- `ADMIN`-only routes are the ones under `adminRoutes` plus `POST /api/news/ingest` in `newsRoutes`, all gated by `requireRole('ADMIN')`. `registerSchema` must keep `admin` out of its role enum. `updateMyProfile` must keep whitelisting fields (`name`, `district`, `farmSize`, `businessName`, `specialization`) and never spread `req.body` into Prisma `data`.

**Business logic: orders and payouts (CWE-840, CWE-20)**
- Order prices and totals are computed server-side from `Product` rows (`orderController.createOrder`), never taken from the client. Commission is not recorded on the order: `vendorController.getVendorBusiness` derives it from 30-day revenue and `PLATFORM_COMMISSION_PERCENT`, and pending payout is gross eligible sales minus the `PAID` payouts among the vendor's 24 newest payout records, floored at zero, with no commission deducted. Order status must follow valid transitions only: the owning vendor moves orders forward, and the owning farmer may only cancel their own `PENDING` order (`cancelOrder`). Stock changes and status transitions should run in a transaction with conditional updates (a stock predicate on the decrement, a status predicate on the update).

**Injection (CWE-89)**
- Use Prisma's query builder or tagged `$queryRaw`/`$executeRaw` templates, which parameterise; see `expertController` and `rag/retrieval.ts`. `$queryRawUnsafe`/`$executeRawUnsafe` and `Prisma.raw` with user input are banned. None are present today.

**SSRF and egress (CWE-918)**
- Outbound URLs come only from server config: `RSS_FEEDS`, Gemini, TTS, weather and Supabase base URLs. The one exception is `GET /news/:id/image/:index`, which relays an `og:image` scraped from a publisher page — a destination the publisher controls. It is the reason `src/lib/egress.ts` exists: every hop, including each redirect, must pass `assertPublicHttpUrl`, which refuses non-http(s) schemes and any address in loopback, private, link-local, CGNAT or unique-local ranges, and refuses a hostname when *any* of its addresses is blocked. The relay reads at most 5 MB, aborts past the cap, and caches for an hour so an archived item's picture stops being served. The socket is pinned to the validated address (`requestPinned` sets its own `lookup` and disables connection pooling), so the name is never resolved twice and a DNS answer that changes between validation and connection cannot reach a blocked address. `POST /api/expert/sources/suggest` stores a suggested URL, and that URL must not be fetched until an admin adds it to config. In `resolveCropScanImage` (`storageService`), an HTTP reference is signed only when it contains the Supabase public marker; any other external URL returns no image in production. A stored `bucket/object` path is signed directly. Such paths must only ever be written by the server, never taken from a client.

**File upload and path handling (CWE-434, CWE-22)**
- Uploads go through multer with a random filename and a 10 MB limit. The stored type comes from `sniffImageMime`. Objects use server-generated paths in a private bucket. `localName` takes `path.basename` of references. Local temp files are deleted after a remote upload.

**AI safety and cost (CWE-770)**
- AI/voice routes are FARMER-only with `aiLimiter`. Diagnoses below 0.70 confidence withhold the disease, and blocked measures are filtered. Only ACTIVE experts can change the knowledge base. News is authored by ACTIVE experts and admins (`POST /api/news`, `requireRole('ADMIN', 'EXPERT')`), and `createNews` lets either publish directly; RSS ingest is admin-only. Prompt injection into Gemini answers on its own is accepted risk (owner decision).

**Secrets and crypto (CWE-798, CWE-321, CWE-312)**
- Secrets live only in the PaaS environment, validated by `src/config/env.ts` (`JWT_SECRET` ≥ 32 characters). Nothing secret is committed, logged, or compiled into the Flutter app. Refresh tokens are stored only as sha256 hashes.

**Mobile client (MASVS-STORAGE, MASVS-NETWORK)**
- Tokens stay in `flutter_secure_storage`. The `SharedPreferences` fallback in `token_store.dart` must not hold tokens on Android/iOS release builds.
- Release builds must set `API_BASE_URL` to an HTTPS URL. The default `http://10.0.2.2:3000/api` / `http://127.0.0.1:3000/api` is for development only.

## 7. Scope boundaries

This document describes the design: trust boundaries, controls and invariants.

Accepted risks, known weaknesses and the open deployment questions are tracked
privately in `.ai/security-gaps.md`, which is not committed. Ask the owner for the
current copy rather than assuming that the absence of a weakness here means there
is none.
