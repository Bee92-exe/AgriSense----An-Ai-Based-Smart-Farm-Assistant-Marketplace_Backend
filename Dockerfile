# Production image for the AgriSense API.
#
# Two stages: the build stage compiles TypeScript with the dev dependencies
# (Prisma's CLI, tsc), the runtime stage carries only production modules. `npm start`
# runs ts-node and is a development convenience; a container should run the compiled
# output so the app does not pay a compile cost per boot and does not ship tsc.

FROM node:24-bookworm-slim AS build
WORKDIR /app

# Prisma's engine needs OpenSSL. The runtime stage installs it below; the build
# stage needs it too, because `prisma migrate deploy` is documented as running
# from this target.
RUN apt-get update \
 && apt-get install -y --no-install-recommends openssl \
 && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
RUN npm ci

COPY prisma ./prisma
# The documented migration command runs in this stage, and Prisma 7 reads the
# datasource URL from the config file, not the schema.
COPY prisma.config.ts ./
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
# The provisioning image runs `npm run db:setup`, which seeds both the disease
# corpus and the crop-advice vectors. Without these two files it stops at the
# first seeder and the advice endpoint answers 503 on a fresh deployment.
COPY agrisense_ai/data/agrisense_knowledge_chunks.jsonl ./agrisense_ai/data/
COPY agrisense_ai/data/crop_advice_dataset.json ./agrisense_ai/data/
# The disease seeder calls loadCorpus(), which reads the structured
# knowledge base — without it here, `db:setup` dies in seed:knowledge
# and seed:crop-advice never runs. The runtime stage carries its own copy.
COPY agrisense_ai/data/agrisense_knowledge_base.json ./agrisense_ai/data/

# After the source copy, not before: Prisma 7 generates into src/generated, so a
# developer's stale local output would otherwise land on top of the fresh one.
# No connection is needed, and prisma.config.ts falls back to a placeholder when
# the build has no environment.
RUN npx prisma generate
RUN npm run build

FROM node:24-bookworm-slim AS runtime
ENV NODE_ENV=production
WORKDIR /app

# Prisma 7 has no query engine binary: the client is Rust-free and talks to
# Postgres through the pg driver adapter, so the OpenSSL install that the engine
# needed is gone. Certificates stay for the TLS connection to a managed Postgres.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates \
 && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

# No client copy step: the generated client is TypeScript under src/generated,
# so it arrives with `dist`, and @prisma/client plus @prisma/adapter-pg are
# production dependencies installed above.
COPY --from=build /app/dist ./dist
# Schema and migrations travel with the image so `prisma migrate deploy` can run
# in a one-off container against the same build.
COPY prisma ./prisma

# Runtime data read from disk, not from Postgres: the RAG corpus (disease ids and
# the prompt catalog) and the dialect lexicon. Without these the diagnosis path
# throws `Knowledge corpus not found` and answers 500. Named individually rather
# than copied as a directory so a rename fails the build instead of the first
# diagnosis. See .dockerignore for the build-time datasets kept out.
COPY agrisense_ai/data/agrisense_knowledge_base.json ./agrisense_ai/data/
COPY agrisense_ai/data/dialect_lexicon.json ./agrisense_ai/data/
# The crop-advice corpus is read at request time too: without it the startup
# check cannot warn an operator and the endpoint cannot name its own dataset.
COPY agrisense_ai/data/crop_advice_dataset.json ./agrisense_ai/data/

# Local image uploads are a development fallback; production uses Supabase.
RUN mkdir -p uploads && chown -R node:node /app
USER node

EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "dist/index.js"]
