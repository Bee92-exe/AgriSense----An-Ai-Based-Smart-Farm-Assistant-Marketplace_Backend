# The three retrieval systems

AgriSense is heading for three separate RAGs, because it answers three different
questions. Only one of them is on `main` today; the other two are in open pull
requests. The status column is part of the map — do not configure or document a
system that has not merged.

## What each one is for

| | **1. Disease knowledge** | **2. Crop advice** | **3. Conversation (RAG-Anything)** |
|---|---|---|---|
| Status | **on `main`** | PR #69, not merged | PR #68, not merged |
| Answers | "what is wrong with this leaf, and what does the official protocol say" | "what should I grow in this soil, this season" | the chat box and voice control: conversation, dialect, and agronomy questions asked in words |
| Corpus | `agrisense_ai/data/agrisense_knowledge_chunks.jsonl` — 48 diseases, 70 measures | `agrisense_ai/data/crop_advice_dataset.json` — 25 crops, expanded to 81 chunks | `BanglaDial.csv` + `dialect_lexicon.json` **and the same disease chunks**, deliberately |
| Store | Postgres + pgvector, table `knowledge_chunks` | Postgres + pgvector, table `crop_advice_chunks` | LightRAG's own `rag/storage` directory |
| Embeddings | `gemini-embedding-2`, 768d | `gemini-embedding-2`, 768d | `intfloat/multilingual-e5-small`, local |
| Entry points | `POST /api/diagnosis/scan`, `POST /api/ai/ask` (also mounted at `/api/voice/ask`) | `POST /api/crops/recommend` | `POST /api/rag/query`, `GET /api/rag/health` |
| Code | `src/services/ragService.ts`, `src/services/rag/{corpus,retrieval,gemini}.ts` | `src/services/rag/cropAdvice.ts`, `cropAdviceCorpus.ts` | `rag/` (Python service), `src/services/ragProxyService.ts` |
| Seed | `npm run seed:knowledge` | `npm run seed:crop-advice` | `python -m rag.ingest` |

### What each one guarantees

- **Disease knowledge.** When a disease id is known — always for a diagnosis,
  and for a voice question that names one — retrieval is filtered to that id and
  the answer is built from **that one protocol chunk**. A symptom-only voice
  question resolves no id, so it falls back to plain vector search over up to two
  chunks: grounded in the corpus, but with no per-fact protocol guarantee. Say
  which case you mean when describing the answer.
- **Crop advice** (PR #69). Every card is a **stored corpus row**; the model only
  orders the rows and writes the reason. Until that PR merges,
  `POST /api/crops/recommend` still ranks the seasonal table in
  `cropController.ts` and has no vector store at all.
- **Conversation** (PR #68). A generated answer over a graph built from the
  dialect corpus and the disease corpus together. No per-fact guarantee, and no
  field on the response says which system produced it.

## What keeps them from colliding

- **Routes.** `/api/diagnosis` and `/api/ai` (plus `/api/voice`) are RAG 1,
  `/api/crops` is RAG 2, `/api/rag` is RAG 3. Nothing is mounted twice.
- **Tables.** `knowledge_chunks` and `crop_advice_chunks` are separate, with
  separate `match_*` functions. They use the same embedding model but must never
  share a table: one is keyed by `disease_id`, the other by
  `(crop, soil, season)`, and a merged table would let an advice query answer a
  diagnosis.
- **Embedding spaces.** RAG 1 and 2 both use `gemini-embedding-2` at 768d, which
  is why they are separate tables rather than separate models. RAG 3 embeds
  locally with e5-small, so its vectors are not comparable to either.
- **Naming.** `ragService.ts` is RAG 1; `ragProxyService.ts` is the HTTP client
  for RAG 3. They are one word apart and do completely different jobs — read the
  import before wiring a caller.

## The boundary: who answers what

RAG 3 carries the conversation — the chat box and voice control — so it indexes
the disease corpus as well as the dialect data. That duplication is deliberate,
not an oversight: a farmer who types "ধানের ব্লাস্টে কী দেব" is having a
conversation and needs an agronomy answer inside it.

The cost is real and worth stating: the 48 chunks are now indexed twice, by two
systems with different guarantees, and every one of them has to be kept in step.

| Question | Goes to | Because |
|---|---|---|
| Photo of a sick leaf | **1** | only RAG 1 can cite the protocol chunk it used (`matched_protocol_id`, `is_grounded_rag`) |
| "What should I grow in Bogura this Rabi?" | **2** | the answer is three stored rows, not generated text |
| Chat or voice: "ধানের ব্লাস্টে কী দেব?" | **3** | conversation, dialect, follow-ups — with RAG 1's corpus behind it |
| Dosage for a specific disease | **1**, or **3 citing the protocol** | see the rule below |

### The rule that keeps this safe

A graph answer is generated text. A pesticide name and a dose is a different
kind of claim from "here is what people in Sylhet say", and a wrong dose harms
someone. So:

- Every answer now says which system produced it: RAG 1 returns
  `system: 'disease_kb'` on every branch of the voice result, including the
  navigation shortcuts. RAG 3 should mirror it with its own value, so a caller
  can branch on the answer rather than on which endpoint it happened to call.
- When RAG 3 answers an agronomy question, its `sources` must contain the
  `agriculture_kb` chunk it drew on. `_extract_sources` already labels them —
  the caller should refuse to present a dosage that has none.
- Diagnosis never moves to RAG 3, whatever else does. The response contract is a
  pointer to the exact protocol chunk, and a graph cannot produce one.

### What the duplication costs, concretely

- **Two things to re-run** when the corpus changes: `npm run seed:knowledge`
  (RAG 1) and `python -m rag.ingest` (RAG 3). Forgetting the second leaves the
  chat answering from the previous version of the corpus while diagnosis is
  current. The boot warning only covers RAG 1.
- **One retrieval space, two domains.** `query()` runs with `top_k=12` and no
  source filter, so dialect sentences and protocol paragraphs compete for the
  same slots. Watch for cross-domain hits in `sources` after merging: ask five
  agronomy questions and five dialect questions and check that each returns its
  own kind. If they do not, the fix is two LightRAG workspaces with intent
  routing, not a bigger `top_k`.

## Operating notes

- Adding or editing a disease means re-running **both** seeders: RAG 1 for the
  protocol, RAG 3 for the conversation. They read the same file.
- Today, `npm run seed:knowledge` is the only corpus seeder on `main`. It needs
  `DATABASE_URL` and `GEMINI_API_KEY`, and makes 48 embedding calls every run.
  `npm run db:setup` (migration plus both seeders) and `npm run seed:crop-advice`
  arrive with PR #69.
- RAG 3 seeds itself: `python -m rag.ingest`.
- **An empty `knowledge_chunks` does not raise a 503.** Diagnosis answers
  `NO_PROTOCOL` and the voice assistant answers `found: false`, both of which
  read like "we have no protocol for this disease" rather than "nobody seeded the
  database". A boot-time warning arrives with PR #69; until then, check the row
  count after any migration.
- Re-embedding RAG 1 or 2 means re-seeding that corpus. Changing the embedding
  model invalidates the other one too if they ever share a table — see above.
- `gemini-embedding-2` ignores `taskType` (document, query and none return
  bit-identical vectors), so no asymmetric-retrieval tuning exists to be done
  there. RAG 1 ranks by resolving a named disease, not by tuning similarity.
