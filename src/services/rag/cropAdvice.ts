import prisma from '../../config/db';
import { AppError } from '../../lib/errors';
import { generateContent, getEmbedding, stripJsonFence } from './gemini';

/**
 * Crop recommendation: retrieve, then generate.
 *
 * The shape of the answer is fixed by the screen — three crops, each with a
 * photo, a description and a reason — so the split of work is deliberate:
 *
 *   - **The database decides what is possible.** Only crops the corpus lists
 *     for this exact (soil, season) pair can come back. That is a hard filter,
 *     not a suggestion to the model, so a confident model cannot invent a crop
 *     that does not grow in that soil.
 *   - **The model decides the order and writes the reason.** It sees the
 *     retrieved facts and nothing else, and every `crop_key` it returns is
 *     checked against the candidate set before it is used.
 *   - **The corpus decides what the card says.** Name, photo and description
 *     are copied from the row, never from the model, so a picture or a yield
 *     figure can never be hallucinated.
 *
 * There is no rule-table fallback. If Gemini is down the screen says so; a
 * silent switch to a different, weaker answer would hide an outage behind
 * advice the farmer cannot tell apart from the real thing.
 */

/** How many candidates the model is shown. Enough to choose from, not a dump. */
const CANDIDATE_LIMIT = 12;

/**
 * Advice should not change its mind between two identical questions. Low
 * temperature keeps the same field getting the same three crops; the reasons
 * still vary a little, which is what makes them read like a person wrote them.
 */
const ADVICE_TEMPERATURE = 0.4;

/** How many previous answers are fed back as context. */
const MEMORY_TURNS = 3;

export interface AdviceTurn {
  district: string;
  soilType: string;
  season: string;
  crops: string[];
}

export interface RecommendInput {
  district: string;
  soilType: string;
  season: string;
  /** Null when the forecast could not be fetched; the answer says so. */
  weatherSummary: string | null;
  history: AdviceTurn[];
}

export interface AdvicePick {
  rank: number;
  crop_key: string;
  /// The three values an installed client understands. Absent for corpus-only
  /// crops; the new client reads crop_key and ignores this field.
  crop?: string;
  name_bn: string;
  name_en: string;
  image_url: string;
  /// Where the photo came from. The corpus uses Wikimedia Commons, whose
  /// licences require attribution, so it travels with the answer.
  image_credit: string;
  description_bn: string;
  reason_bn: string;
  /** Cosine similarity of the crop's chunk to the query, 0–1. */
  score: number;
}

interface CandidateRow {
  chunk_id: string;
  crop_key: string;
  name_bn: string;
  name_en: string;
  image_url: string;
  description_bn: string;
  content: string;
  metadata: unknown;
  similarity: number | string | null;
}

function metaString(metadata: unknown, key: string): string {
  if (!metadata || typeof metadata !== 'object') return '';
  const value = (metadata as Record<string, unknown>)[key];
  return typeof value === 'string' ? value : '';
}

/**
 * The sentence that gets embedded.
 *
 * Written as a question a farmer would actually ask rather than a bag of words:
 * the model ranks better against natural language, and the district is in it on
 * purpose — a crop whose profile names that district scores higher, which is a
 * real signal and not decoration.
 */
export function adviceQueryText(input: RecommendInput): string {
  const weather = input.weatherSummary ? ` ${input.weatherSummary}।` : '';
  return (
    `${input.district} জেলায় ${input.season} মৌসুমে ${input.soilType} মাটিতে ` +
    `কোন ফসল চাষ করা ভালো হবে?${weather}`
  );
}

/**
 * Crops the corpus lists for this pair, best match first.
 *
 * The pair filter is exact and complete — it is the recall step, and it is the
 * whole reason the answer is about this farmer's field. Similarity only orders
 * the survivors and supplies the number on the card.
 *
 * There is deliberately no widening here. An earlier revision fell back to the
 * season alone when a pair looked thin, which quietly turned a saline/rabi
 * request into a loam answer: the soil filter is not a preference to relax when
 * data is missing, it is the claim the screen makes. A pair with too few rows
 * is a seeding problem, and the caller reports it as one.
 */
export async function retrieveCandidates(
  input: RecommendInput,
  embedding: number[],
): Promise<CandidateRow[]> {
  const vector = `[${embedding.join(',')}]`;

  return prisma.$queryRaw<CandidateRow[]>`
    SELECT chunk_id, crop_key, name_bn, name_en, image_url, description_bn,
           content, metadata,
           1 - (embedding <=> ${vector}::vector) AS similarity
      FROM "crop_advice_chunks"
     WHERE embedding IS NOT NULL
       AND soil = ${input.soilType}
       AND season = ${input.season}
     ORDER BY embedding <=> ${vector}::vector
     LIMIT ${CANDIDATE_LIMIT}
  `;
}

/** The fixed 503 for an unseeded, half-seeded or unreadable corpus. The caller
 * learns only that the service cannot answer; how many rows exist or which
 * command seeds them is operator detail, and the error handler returns the
 * message to the caller verbatim. */
function corpusUnavailableError(): AppError {
  return new AppError(
    503,
    'advice_corpus_unavailable',
    'The crop-advice corpus is not ready',
    undefined,
    'সুপারিশ তৈরির তথ্যভাণ্ডার এখনো প্রস্তুত নয়। কিছুক্ষণ পর আবার চেষ্টা করুন।',
  );
}

/**
 * How many seeded rows serve this pair. Checked before any Gemini call, so
 * an unseeded pair refuses without spending provider capacity, and a missing
 * table (an unapplied migration) surfaces as the fixed corpus-unavailable
 * 503 instead of a generic 500.
 */
async function countCorpusRows(input: RecommendInput): Promise<number> {
  const rows = await prisma.$queryRaw<Array<{ count: number | string }>>`
    SELECT COUNT(*) AS count FROM "crop_advice_chunks"
     WHERE soil = ${input.soilType} AND season = ${input.season}
  `;
  return Number(rows[0]?.count ?? 0);
}

function buildPrompt(input: RecommendInput, rows: CandidateRow[]): string {
  const candidates = rows
    .map((row, index) => {
      // The soil note is deliberately absent from the embedding (it is the
      // same sentence for every crop in a pair), but the generator still needs
      // it: a monsoon tomato that needs shelter is a different recommendation
      // from a winter one. The description carries the same kind of condition.
      // The soil note is the last sentence in the stored chunk, so read to the
      // end rather than stopping at its full stop: the generator should see
      // the whole note, exactly as it is stored.
      const soilNote = /মাটি:\s*(.+)$/.exec(row.content)?.[1]?.trim() ?? '';
      const facts = [
        `নাম: ${row.name_bn} (${row.name_en})`,
        `ফসল কোড: ${row.crop_key}`,
        `বিবরণ: ${row.description_bn}`,
        soilNote ? `মাটির অবস্থা: ${soilNote}` : '',
        `বপন: ${metaString(row.metadata, 'sowing_bn')}`,
        `কর্তন: ${metaString(row.metadata, 'harvest_bn')}`,
        `সময়কাল: ${metaString(row.metadata, 'duration_bn')}`,
        `পানি: ${metaString(row.metadata, 'water_bn')}`,
        `ফলন: ${metaString(row.metadata, 'yield_bn')}`,
        `ঝুঁকি: ${metaString(row.metadata, 'risks_bn')}`,
        `এলাকা: ${metaString(row.metadata, 'districts_bn')}`,
      ]
        .filter((line) => !line.endsWith(': '))
        .join('\n');
      return `[${index + 1}] ${facts}`;
    })
    .join('\n\n');

  const memory =
    input.history.length === 0
      ? 'এটি এই কৃষকের প্রথম জিজ্ঞাসা।'
      : input.history
          .map(
            (turn) =>
              `- ${turn.district} জেলা, ${turn.soilType} মাটি, ${turn.season} মৌসুম → ${turn.crops.join(', ')}`,
          )
          .join('\n');

  const weatherLine = input.weatherSummary
    ? `আজকের আবহাওয়া: ${input.weatherSummary}।`
    : 'আবহাওয়ার তথ্য পাওয়া যায়নি — আবহাওয়ার কথা অনুমান করে কিছু লিখবেন না।';

  return `তুমি বাংলাদেশের একজন কৃষি সম্প্রসারণ কর্মকর্তা। নিচের তথ্যভাণ্ডার থেকে পাওয়া ফসলের তালিকা থেকেই কৃষককে সাজেশন দিতে হবে।

কৃষকের তথ্য:
- জেলা: ${input.district}
- মাটির ধরন: ${input.soilType}
- মৌসুম: ${input.season}
- ${weatherLine}

এই কৃষকের আগের জিজ্ঞাসা:
${memory}

তথ্যভাণ্ডার (শুধু এই ফসলগুলো থেকে বাছাই করবে):
${candidates}

নিয়ম:
1. উপরের তালিকা থেকে ঠিক ৩টি ফসল বাছাই করবে — বাইরের কোনো ফসল নয়, কোনো ফসল বাদ দিয়ে নতুন নাম বানাবে না।
2. ক্রম এমনভাবে সাজাবে যাতে ১ নম্বরটি এই জেলা, মাটি ও মৌসুমের জন্য সবচেয়ে উপযুক্ত হয়।
3. প্রতিটি ফসলের "reason_bn" হবে ২–৩ বাক্যের সহজ বাংলা, যেখানে কেন এই ফসল এই মাটি ও মৌসুমে ভালো হয় তা উপরের তথ্য থেকেই বলা থাকবে। জেলার নাম বা আবহাওয়ার কথা প্রযোজ্য হলে উল্লেখ করবে।
4. উপরের তথ্যে না থাকা কোনো সংখ্যা, জাতের নাম, ওষুধ বা দাম লিখবে না।
5. আগের জিজ্ঞাসার সাথে একই জেলা-মাটি-মৌসুম হলে আগের উত্তরের সাথে মিল রাখবে; কোনো একটি বদলালে কারণেই সেই পার্থক্য ফুটে উঠবে।
6. শুধু JSON ফেরত দেবে, অন্য কোনো লেখা নয়।
7. বপন বা কর্তনের তারিখ লিখলে শুধু এই মৌসুমের অংশটুকু ব্যবহার করবে — একটি ফসলের তথ্যে অন্য মৌসুমের তারিখ থাকলেও তা উল্লেখ করবে না।

{
  "picks": [
    { "crop_key": "এখানে ফসল কোড", "reason_bn": "এখানে কারণ" }
  ]
}`;
}

interface RawPick {
  crop_key: string;
  reason_bn: string;
}

/** Parses the model's JSON and keeps only picks that name a real candidate. */
export function readPicks(raw: string, allowed: Set<string>): RawPick[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripJsonFence(raw));
  } catch {
    return [];
  }
  const list =
    parsed && typeof parsed === 'object' && Array.isArray((parsed as { picks?: unknown }).picks)
      ? ((parsed as { picks: unknown[] }).picks ?? [])
      : [];

  const picks: RawPick[] = [];
  const used = new Set<string>();
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const record = item as Record<string, unknown>;
    const cropKey = typeof record.crop_key === 'string' ? record.crop_key.trim() : '';
    const reason = typeof record.reason_bn === 'string' ? record.reason_bn.trim() : '';
    // A reason shorter than a sentence is a label, and a label is not advice.
    if (!allowed.has(cropKey) || reason.length < 20 || used.has(cropKey)) continue;
    used.add(cropKey);
    picks.push({ crop_key: cropKey, reason_bn: reason });
  }
  return picks;
}

/// The wire values the pre-corpus app can render a calendar for. Newer crops
/// have no calendar, so inventing one of these values for them would be a lie.
const LEGACY_CROPS = new Set(['rice', 'potato', 'tomato']);

/** One Bangla sentence for "the advice service is down", used by both halves. */
const UNAVAILABLE_BN = 'পরামর্শ সেবা এখন সাড়া দিচ্ছে না। কিছুক্ষণ পর আবার চেষ্টা করুন।';

export async function recommendCrops(input: RecommendInput): Promise<AdvicePick[]> {
  // An upstream failure is a 503, not a 500: the request was fine and the
  // service is temporarily unable to answer. The client shows its retry state
  // on either, but the difference is what an operator reads in the logs.
  //
  // The client message is fixed and the upstream text goes to the log. The
  // error handler returns `AppError.message` to the caller verbatim, so putting
  // a provider's response body there would leak it — Gemini echoes request
  // details back, including the tail of the API key's project.
  let embedding: number[];
  // The corpus check comes first: an unseeded pair must refuse before the
  // embedding request spends Gemini capacity, and a missing table must
  // surface as the corpus 503, not a 500 from the retrieval query below.
  let readyCount: number;
  try {
    readyCount = await countCorpusRows(input);
  } catch (error) {
    console.warn(
      `[advice] corpus check failed: ${error instanceof Error ? error.message : 'unknown error'}`,
    );
    throw corpusUnavailableError();
  }
  if (readyCount < 3) {
    // Same rule as the two Gemini failures below: the caller learns that the
    // service cannot answer, not how many rows the corpus holds or which
    // command seeds it. That belongs in the log, where the operator is.
    console.warn(
      `[advice] corpus has ${readyCount} row(s) for ${input.season} × ${input.soilType}; ` +
        'run npm run seed:crop-advice',
    );
    throw corpusUnavailableError();
  }

  try {
    embedding = await getEmbedding(adviceQueryText(input));
  } catch (error) {
    console.warn(
      `[advice] embedding failed: ${error instanceof Error ? error.message : 'unknown error'}`,
    );
    throw new AppError(
      503,
      'advice_retrieval_unavailable',
      'The embedding request failed',
      undefined,
      UNAVAILABLE_BN,
    );
  }

  // A corpus the readiness check just counted can still fail to read — a
  // table dropped mid-request, a revoked grant — and that failure is the
  // same fixed 503, with the database error kept in the log.
  let rows: CandidateRow[];
  try {
    rows = await retrieveCandidates(input, embedding);
  } catch (error) {
    console.warn(
      `[advice] corpus query failed: ${error instanceof Error ? error.message : 'unknown error'}`,
    );
    throw corpusUnavailableError();
  }

  if (rows.length < 3) {
    // Same rule as the two Gemini failures below: the caller learns that the
    // service cannot answer, not how many rows the corpus holds or which
    // command seeds it. That belongs in the log, where the operator is.
    console.warn(
      `[advice] corpus has ${rows.length} row(s) for ${input.season} × ${input.soilType}; ` +
        'run npm run seed:crop-advice',
    );
    throw corpusUnavailableError();
  }

  const byKey = new Map(rows.map((row) => [row.crop_key, row]));
  const prompt = buildPrompt(input, rows);

  // One retry, with the failure named. A model that returned two picks or an
  // invented crop_key usually corrects itself when told exactly what was wrong;
  // a third attempt would just be a slower way to fail.
  let picks: RawPick[] = [];
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    let raw: string;
    try {
      raw = await generateContent(
        attempt === 1
          ? prompt
          : `${prompt}\n\nসতর্কতা: আগের উত্তরটি ব্যবহার করা যায়নি। ঠিক ৩টি ফসল, প্রতিটি উপরের তালিকার crop_key দিয়ে, প্রতিটি reason_bn কমপক্ষে দুই বাক্য — শুধু JSON।`,
        { generationConfig: { temperature: ADVICE_TEMPERATURE } },
      );
    } catch (error) {
      // No point retrying a refused request: `generateContent` already retried
      // the transient failures it knows about. The detail is logged, not
      // returned — see the note on the embedding failure above.
      console.warn(
        `[advice] generation failed: ${error instanceof Error ? error.message : 'unknown error'}`,
      );
      throw new AppError(
        503,
        'advice_generation_failed',
        'The generation request failed',
        undefined,
        UNAVAILABLE_BN,
      );
    }
    picks = readPicks(raw, new Set(byKey.keys()));
    if (picks.length === 3) break;
  }

  if (picks.length !== 3) {
    throw new AppError(
      503,
      'advice_generation_failed',
      'The model did not return three usable crops',
      undefined,
      'এখন সুপারিশ তৈরি করা যাচ্ছে না। কিছুক্ষণ পর আবার চেষ্টা করুন।',
    );
  }

  return picks.map((pick, index) => {
    const row = byKey.get(pick.crop_key)!;
    return {
      rank: index + 1,
      crop_key: row.crop_key,
      ...(LEGACY_CROPS.has(row.crop_key) ? { crop: row.crop_key } : {}),
      name_bn: row.name_bn,
      name_en: row.name_en,
      image_url: row.image_url,
      image_credit: metaString(row.metadata, 'image_credit'),
      description_bn: row.description_bn,
      reason_bn: pick.reason_bn,
      score: Math.round(Number(row.similarity ?? 0) * 100) / 100,
    };
  });
}

/** The farmer's last few answers, newest first, as context for the next one. */
export async function adviceHistory(farmerId: string): Promise<AdviceTurn[]> {
  const rows = await prisma.cropRecommendation.findMany({
    where: { farmerId },
    orderBy: { createdAt: 'desc' },
    take: MEMORY_TURNS,
    select: { district: true, soilType: true, season: true, results: true },
  });

  return rows.map((row) => {
    const results = Array.isArray(row.results) ? row.results : [];
    return {
      district: row.district,
      soilType: row.soilType,
      season: row.season,
      crops: results
        .map((item) => {
          if (!item || typeof item !== 'object') return '';
          const record = item as Record<string, unknown>;
          return typeof record.name_bn === 'string'
            ? record.name_bn
            : typeof record.crop === 'string'
              ? record.crop
              : '';
        })
        .filter(Boolean),
    };
  });
}
