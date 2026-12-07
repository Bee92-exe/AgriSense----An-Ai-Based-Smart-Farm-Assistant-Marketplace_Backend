# AgriSense — Backend

**A Bangla-first AI farming companion for marginal farmers in Bangladesh — the API behind it.**

![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22-339933?logo=node.js&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-6-3178C6?logo=typescript&logoColor=white)
![Express](https://img.shields.io/badge/Express-5-000000?logo=express&logoColor=white)
![Prisma](https://img.shields.io/badge/Prisma-7%20%2B%20PostgreSQL-2D3748?logo=prisma&logoColor=white)
![Localization](https://img.shields.io/badge/Localization-Bangla%20%2B%20English-0F6E56)

> **This repository is the REST API only.**
> The Flutter client lives in a separate repository:
> [`AgriSense----An-Ai-Based-Smart-Farm-Assistant-Marketplace_Frontend`](https://github.com/Bee92-exe/AgriSense----An-Ai-Based-Smart-Farm-Assistant-Marketplace_Frontend)
> Nothing in this repo renders a user interface — it serves that app over HTTP.

---

## Table of contents

- [What it is](#what-it-is)
- [API surface](#api-surface)
- [Tech stack](#tech-stack)
- [Project structure](#project-structure)
- [Getting started](#getting-started)
- [Configuration](#configuration)
- [Voice and RAG](#voice-and-rag)
- [Testing](#testing)
- [Running with Docker](#running-with-docker)
- [Security](#security)
- [Git workflow](#git-workflow)
- [Troubleshooting](#troubleshooting)
- [License](#license)

---

## What it is

AgriSense is a Bangla-first mobile platform empowering marginal farmers in Bangladesh with AI-powered crop disease detection, soil and weather-based recommendations, and local voice interaction. Its verified Haat_Bazar marketplace connects farmers with licensed vendors to purchase recommended seeds, fertilizers, and medicines safely and directly.

A farmer photographs a sick crop and gets a diagnosis; asks a question out loud and hears an answer; receives soil- and weather-aware crop recommendations; and can buy the exact seed, fertiliser or medicine the advice calls for from licensed vendors in a verified marketplace — without leaving the app.

Four roles share **one API**. Only the routes and the permissions differ:

| Role | What they get |
|---|---|
| `farmer` | Diagnosis, advice, market, weather, news, assistant |
| `vendor` | Vendor desk, product catalogue, orders |
| `expert` | Approval desk, pending diagnoses, knowledge base, article publishing |
| `admin` | Platform overview, user/vendor management, catalogue, audit logs |

Vendors and experts start in `pending` status and cannot transact until an admin approves them.

---

## API surface

All routes live under `/api` and are rate-limited. `GET /health` is the liveness probe.

| Prefix | Area |
|---|---|
| `/api/auth` | Registration, sign-in, tokens, password reset |
| `/api/users` | Profiles and avatars |
| `/api/diagnosis` | Crop photo diagnosis, with expert review below the confidence threshold |
| `/api/crops`, `/api/calendar` | Crop advice from a retrieved corpus, plus per-crop calendars |
| `/api/ai`, `/api/voice` | AI chat, read-aloud speech and voice-command transcription |
| `/api/rag` | Grounded question answering through the Python RAG service |
| `/api/products`, `/api/vendor`, `/api/vendors`, `/api/orders` | Marketplace catalogue, vendor desk, orders and auction settlement |
| `/api/expert`, `/api/articles`, `/api/questions` | Expert desk, articles and questions |
| `/api/admin`, `/api/dashboard` | Administration and dashboards |
| `/api/calls`, `/api/notifications` | Call requests with relationship proof, and notifications |
| `/api/news` | Krishi Barta news, refreshed daily, also served as RSS at `/api/news/feed.xml` |
| `/api/weather`, `/api/meta`, `/api/produce` | Weather, app metadata and produce listings |

Errors are JSON with a stable `code`, and every failure also carries a Bangla message (`message_bn`) so the app never has to show the farmer an English error sentence.

---

## Tech stack

| Concern | Choice |
|---|---|
| Runtime | Node.js `>= 22` |
| Language | TypeScript 6 |
| Framework | Express 5 |
| ORM / database | Prisma 7 with the `pg` adapter, PostgreSQL (Supabase) |
| Validation | `zod` |
| Auth | JSON Web Tokens, Argon2 password hashing |
| Uploads | `multer`, Supabase Storage in production (local `uploads/` fallback in development) |
| AI | Google Gemini — diagnosis, RAG answers, speech-to-text, text-to-speech |
| RAG service | Python FastAPI service in `rag/` (LightRAG / RAG-Anything) |
| Voice fallback | Piper VITS sidecar in `agrisense_tts/` (kept as a rollback; see below) |
| Security | `helmet`, `cors`, `express-rate-limit` |
| Tests | `vitest`, `supertest` |

---

## Project structure

```
src/
├── index.ts                # Entry point: starts the HTTP server
├── app.ts                  # Express app: middleware, CORS, route mounts
├── config/                 # env.ts (validated at boot), db.ts (Prisma)
├── routes/                 # One router per API area
├── controllers/            # Request handlers
├── services/               # Business logic, incl. services/rag/
├── middleware/             # Error handling, rate limiting, auth
├── validation/             # zod schemas per route
└── lib/                    # Shared helpers (errors with Bangla messages)
prisma/
├── schema.prisma           # Data model
└── seed*.ts                # Admin account, knowledge corpus, crop-advice vectors
test/                        # vitest suites
rag/                         # Python RAG-Anything service (FastAPI)
agrisense_tts/               # Piper TTS sidecar (rollback; not called by the API)
Dockerfile                   # Two-stage Node 24 image for the API
docker-compose.yml           # API + TTS sidecar
.env.example                 # Every setting, documented — copy to .env
CONTRIBUTING.md              # Workflow and review rules
```

---

## Getting started

```bash
# 1. Copy the documented settings and fill in at least
#    DATABASE_URL and JWT_SECRET (see Configuration).
cp .env.example .env

# 2. Install dependencies.
npm ci

# 3. Provision the database: migrations, knowledge corpus
#    and crop-advice vectors.
npm run db:setup

# 4. Start the API in development mode.
npm run dev
```

The API listens on `PORT` (default `3000`). Check it with:

```bash
curl http://localhost:3000/health
```

For a production-shaped run, use Docker (see below) instead of `npm run dev`.

---

## Configuration

Settings are read from `.env` and validated at boot in `src/config/env.ts`. **Never commit the filled `.env` file.** Everything is documented in `.env.example`.

| Setting | Required? | What it does |
|---|---|---|
| `DATABASE_URL` | Yes | PostgreSQL connection string (Supabase pooler URL) |
| `DIRECT_URL` | When the pooler and direct URLs differ | Direct PostgreSQL URL for migrations |
| `JWT_SECRET` | Yes | At least 32 characters; the process exits at boot without it |
| `GEMINI_API_KEY` | For AI features | Diagnosis, RAG answers and transcription; those endpoints answer 503 without it |
| `GEMINI_TTS_API_KEY`, `GEMINI_TTS_API_KEY_2` | For read-aloud | Dedicated TTS keys, falling back to `GEMINI_API_KEY`; the second key is tried on quota/permission errors |
| `GEMINI_STT_API_KEY` | For voice commands | Transcription key, falling back to `GEMINI_API_KEY` |
| `GEMINI_TTS_MODEL` | No | Read-aloud model (default `gemini-3.8-flash-lite-tts`, with `gemini-3.8-flash-tts` as fallback) |
| `WEATHER_API_KEY` | For weather | Weather provider key |
| `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY` | For uploads | Supabase Storage for crop-scan images and avatars |
| `RAG_SERVICE_URL`, `RAG_API_KEY`, `RAG_HOST`, `RAG_PORT`, … | For RAG | Where the Python RAG service runs (loopback by default) |
| `RSS_FEEDS`, `NEWS_SCRAPE_URLS`, `NEWS_INGEST_*` | For news | Krishi Barta feeds and scraping ingest, refreshed daily at 06:00 Asia/Dhaka |
| `CORS_ORIGINS` | No | Allowed browser origins (empty allows none beyond the development localhost rule) |
| `JWT_ISSUER`, `JWT_AUDIENCE`, token TTLs | No | Token claims and lifetimes |
| `TRUST_PROXY_HOPS` | Behind a proxy only | Number of trusted reverse-proxy hops; leave at `0` unless a proxy you control terminates the connection |

---

## Voice and RAG

**Speaking.** Read-aloud uses Gemini text-to-speech over REST, in Bangla and English, through `POST /api/voice/speak`. The Piper sidecar in `agrisense_tts/` is no longer called by the API — it stays in the repository, with its compose service untouched, so a revert is complete.

**Listening.** Voice commands are transcribed with Gemini (`POST /api/voice/transcribe`) in Bangla and English, with the dialect kept. Without a Gemini key the endpoint answers 503 and the app falls back to the device voice.

**RAG.** The grounded answering service lives in `rag/` (FastAPI, LightRAG / RAG-Anything). It binds loopback by default (`RAG_HOST=127.0.0.1`, `RAG_PORT=5070`) and answers only from retrieved context. `POST /api/rag/query` proxies to it — with an optional shared key (`RAG_API_KEY`) or a user Bearer token — and answers 503 `rag_unavailable` when the service is not running. `GET /api/rag/health` reports whether the service is reachable. The service has no document-upload endpoint of its own; ingestion runs from `rag/ingest.py`.

**Diagnosis safety.** A diagnosis below 0.70 confidence goes to a human expert instead of being shown as a final result.

---

## Testing

```bash
npm test          # vitest suite
npm run typecheck # tsc --noEmit
npm run build     # production TypeScript build
```

Some suites need a PostgreSQL database (`DATABASE_URL`); the rest run without one. CI runs typecheck and the test suite against Postgres on every pull request.

---

## Running with Docker

```bash
docker compose up -d --build
```

This starts two containers: `api` (Node 24) and `tts` (Python 3.11 + Piper, ~77 MB voice held in memory). The runtime image ships without the Prisma CLI or the seeding scripts, so provision the database from a build-stage container — see the notes at the top of `docker-compose.yml` for the exact commands.

Size the host for the whole stack: the API image fits in 512 MB and the sidecar is capped at 1 GB, so 2 GB RAM is a working minimum for a single host. If the API runs behind a reverse proxy, set `TRUST_PROXY_HOPS` to the number of hops; in compose the port is published directly, so it stays at `0` — trusting `X-Forwarded-For` there would let any caller forge its own IP and step around the rate limits.

---

## Security

- `helmet` headers and a CORS allowlist (`CORS_ORIGINS`) on every route.
- Rate limiting on all of `/api`, with tighter, separate budgets for the AI, voice and crop-advice routes.
- JWTs carry an issuer and audience; passwords are hashed with Argon2.
- Uploads are confined to their own directory, and production uploads go to a private Supabase bucket served through short-lived signed URLs.
- The RAG service binds loopback only and is never exposed directly; the API is its only caller.

---

## Git workflow

`main` is protected — nobody pushes to it directly. Every change goes through a pull request; see `CONTRIBUTING.md` for the workflow and review rules.

- Commit locally, then push — **do not edit files on github.com**. Web commits are invisible to your local clone and produce divergent history that has to be force-pushed to untangle.
- Pull before you start work:

```bash
git pull
git add -A && git commit -m "what changed"
git push
```

- Use `git push --force-with-lease` (never bare `--force`) if you must rewrite published history on your own branch.
- Keep generated output out of git. A healthy commit touches `src/`, `prisma/`, `test/`, `rag/` or config only.

---

## Troubleshooting

**The process exits at boot**
`DATABASE_URL` is missing, or `JWT_SECRET` is shorter than 32 characters. Both are validated in `src/config/env.ts` before anything else starts.

**AI endpoints answer 503**
`GEMINI_API_KEY` (or the feature's own key) is not set. The app stays usable; only the AI features are unavailable.

**Crop advice answers 503 `advice_corpus_unavailable`**
The crop-advice vectors were never seeded. Run `npm run seed:crop-advice` (or `npm run db:setup` on a fresh database). This is deliberate: the API never falls back to the retired rule table.

**RAG queries answer 503 `rag_unavailable`**
The Python service in `rag/` is not running, or `RAG_SERVICE_URL` points at the wrong place. Check `GET /api/rag/health`.

**News feed is empty**
Ingest is disabled or has not run yet. `NEWS_INGEST_ENABLED` defaults to on, refreshing daily at 06:00 Asia/Dhaka; `POST /api/news/ingest` triggers a run on demand.

---

## License

No license has been declared for this repository yet. Until one is added, all rights are reserved by the author — do not redistribute or reuse without permission.
