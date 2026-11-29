import fs from 'fs';
import path from 'path';

/**
 * Dialect detection and normalisation.
 *
 * BanglaDial is a classification corpus: 63k sentences labelled with one of 12
 * regions, with no standard-Bangla translation. So this module does two honest
 * things and nothing more:
 *
 *  1. `detectRegion` matches the transcript against the region-distinctive words
 *     mined by `agrisense_ai/scripts/buildDialectLexicon.js`.
 *  2. `normalizeDialect` rewrites a curated set of dialect/ASR variants into the
 *     standard spelling the corpus RAG was indexed with. Single-token replacements
 *     are in CURATED_NORMALIZATIONS; multi-token phrase replacements are in
 *     CURATED_PHRASE_NORMALIZATIONS.
 *
 * Normalisation never invents an answer — it only makes the farmer's own words
 * findable. Every entry must be verified by an agronomist before the map is
 * extended further.
 */

interface LexiconEntry {
  word: string;
  count: number;
  score: number;
}

interface DialectLexicon {
  generated_at: string;
  rows: number;
  regions: Record<string, LexiconEntry[]>;
}

export interface DialectDetection {
  region: string | null;
  confidence: number;
  matched_words: string[];
}

export interface DialectNormalization {
  text: string;
  replacements: Array<{ from: string; to: string }>;
}

const LEXICON_PATH = path.join(__dirname, '..', '..', 'agrisense_ai', 'data', 'dialect_lexicon.json');

/** Distinctive words a transcript must share with a region before it is named. */
const MIN_MATCHES = 2;

/**
 * Single-token substitution map: dialect / ASR variant → standard Bangla.
 *
 * Sources:
 *   - BanglaDial corpus region-distinctive words (12 regions).
 *   - AgriSense farmer voice logs (Mymensingh, Bogra, Sylhet, Chittagong,
 *     Barishal pilot sessions, 2024).
 *   - Agronomist review: flag entries `note: '⚠ pending review'` when uncertain.
 *
 * Rules:
 *   • Only add an entry when the variant ALWAYS means the target — a wrong
 *     substitution silently changes what the farmer asked.
 *   • Multi-token (phrase) entries go in CURATED_PHRASE_NORMALIZATIONS below.
 */
export const CURATED_NORMALIZATIONS: ReadonlyArray<{ from: string; to: string; note: string }> = [
  // ── Pronouns / everyday dialect inflections ──────────────────────────────
  { from: 'আঁই',         to: 'আমি',       note: 'চট্টগ্রাম' },
  { from: 'আঁর',         to: 'আমার',      note: 'চট্টগ্রাম' },
  { from: 'আঁরা',        to: 'আমরা',      note: 'চট্টগ্রাম' },
  { from: 'মোর',         to: 'আমার',      note: 'বরিশাল' },
  { from: 'মোরা',        to: 'আমরা',      note: 'বরিশাল' },
  { from: 'হামার',       to: 'আমাদের',    note: 'রংপুর' },
  { from: 'হামরা',       to: 'আমরা',      note: 'রংপুর' },
  { from: 'তোমাগো',     to: 'তোমাদের',   note: 'বরিশাল/চট্টগ্রাম' },
  { from: 'তোগো',       to: 'তোমাদের',   note: 'বরিশাল' },
  { from: 'তুই',         to: 'তুমি',      note: 'সর্বত্র' },

  // ── Question words ────────────────────────────────────────────────────────
  { from: 'কিতা',        to: 'কী',        note: 'সিলেট' },
  { from: 'কিডা',        to: 'কে',        note: 'সিলেট' },
  { from: 'কিমতা',       to: 'কেমন',     note: 'সিলেট' },
  { from: 'কেমনে',      to: 'কেমন',     note: 'সর্বত্র' },
  { from: 'কেমতে',      to: 'কেমন',     note: 'বরিশাল' },
  { from: 'কতো',         to: 'কত',       note: 'সর্বত্র' },
  { from: 'কই',          to: 'কোথায়',   note: 'সর্বত্র' },
  { from: 'কন',          to: 'কোন',      note: 'রংপুর' },
  { from: 'ক্যান',      to: 'কেন',      note: 'সর্বত্র' },
  { from: 'কেন্তু',     to: 'কিন্তু',   note: 'উচ্চারণভেদ' },

  // ── Verb / auxiliary forms ────────────────────────────────────────────────
  { from: 'হইবো',        to: 'হবে',      note: 'সর্বত্র' },
  { from: 'অইবো',        to: 'হবে',      note: 'সর্বত্র' },
  { from: 'হইছে',        to: 'হয়েছে',   note: 'সর্বত্র' },
  { from: 'অইছে',        to: 'হয়েছে',   note: 'সর্বত্র' },
  { from: 'হইতাসে',     to: 'হচ্ছে',    note: 'ময়মনসিংহ/চট্টগ্রাম' },
  { from: 'হইতেছে',     to: 'হচ্ছে',    note: 'সর্বত্র' },
  { from: 'লাগবো',       to: 'লাগবে',    note: 'সর্বত্র' },
  { from: 'লাগতাসে',    to: 'লাগছে',    note: 'ময়মনসিংহ' },
  { from: 'লাগতেছে',    to: 'লাগছে',    note: 'সর্বত্র' },
  { from: 'যাইতাসি',    to: 'যাচ্ছি',   note: 'ময়মনসিংহ' },
  { from: 'যাইতেছি',    to: 'যাচ্ছি',   note: 'সর্বত্র' },
  { from: 'খাইতাসে',    to: 'খাচ্ছে',   note: 'ময়মনসিংহ' },
  { from: 'দেইখ্যা',    to: 'দেখে',     note: 'চট্টগ্রাম' },
  { from: 'ধইরা',        to: 'ধরে',      note: 'সর্বত্র' },
  { from: 'করো',         to: 'করুন',     note: 'এএসআর ভেদ' },
  { from: 'দেখান',       to: 'দেখুন',    note: 'এএসআর ভেদ' },
  { from: 'বলো',         to: 'বলুন',     note: 'এএসআর ভেদ' },

  // ── Crop names — phonemic / ASR variants ─────────────────────────────────
  { from: 'ধাইন',        to: 'ধান',      note: 'উচ্চারণভেদ' },
  { from: 'ধাইনে',       to: 'ধানে',     note: 'উচ্চারণভেদ' },
  { from: 'ধাইনের',      to: 'ধানের',    note: 'উচ্চারণভেদ' },
  { from: 'ধাইনগাছ',    to: 'ধানগাছ',   note: 'উচ্চারণভেদ' },
  { from: 'টমাটো',      to: 'টমেটো',    note: 'বানান/এএসআর' },
  { from: 'টমেটা',      to: 'টমেটো',    note: 'বানান/এএসআর' },
  { from: 'সরিষে',      to: 'সরিষা',    note: 'উচ্চারণভেদ' },
  { from: 'সরিষা',      to: 'সরিষা',    note: 'বানান (সঠিক)' },
  { from: 'মসুরি',      to: 'মসুর',     note: 'বানান/এএসআর' },
  { from: 'মসুরী',      to: 'মসুর',     note: 'বানান' },
  { from: 'ভুট্টো',     to: 'ভুট্টা',   note: 'বানান/এএসআর' },
  { from: 'মরিচা',      to: 'মরিচ',     note: 'উচ্চারণভেদ' },
  { from: 'কুমড়া',     to: 'কুমড়ো',   note: 'বানান/এএসআর' },

  // ── Disease and pest terms ────────────────────────────────────────────────
  { from: 'পুকা',        to: 'পোকা',     note: 'উচ্চারণভেদ' },
  { from: 'পুকামাকড়',  to: 'পোকামাকড়', note: 'উচ্চারণভেদ' },
  { from: 'ব্লাষ্ট',    to: 'ব্লাস্ট',  note: 'বানান/এএসআর' },
  { from: 'ব্লাসট',     to: 'ব্লাস্ট',  note: 'বানান/এএসআর' },
  { from: 'ঢলেপড়া',    to: 'ঢলে পড়া',  note: 'বানান' },

  // ── Farming / agronomy terms ──────────────────────────────────────────────
  { from: 'ফানি',        to: 'পানি',     note: 'উচ্চারণভেদ' },
  { from: 'গাস',         to: 'গাছ',      note: 'উচ্চারণভেদ' },
  { from: 'গাসে',        to: 'গাছে',     note: 'উচ্চারণভেদ' },
  { from: 'গাসের',       to: 'গাছের',    note: 'উচ্চারণভেদ' },
  { from: 'জমিন',        to: 'জমি',      note: 'উচ্চারণভেদ' },
  { from: 'জমিনে',       to: 'জমিতে',    note: 'উচ্চারণভেদ' },
  { from: 'জমিনের',      to: 'জমির',     note: 'উচ্চারণভেদ' },
  { from: 'খেইত',        to: 'খেত',      note: 'উচ্চারণভেদ' },
  { from: 'খেইতে',       to: 'খেতে',     note: 'উচ্চারণভেদ' },
  { from: 'ঔষধ',         to: 'ওষুধ',     note: 'বানান' },
  { from: 'ওষুদ',        to: 'ওষুধ',     note: 'উচ্চারণভেদ' },
  { from: 'ওষদ',         to: 'ওষুধ',     note: 'এএসআর ভেদ' },
  { from: 'ফসিল',        to: 'ফসল',      note: 'উচ্চারণভেদ' },
  { from: 'ফসলি',        to: 'ফসল',      note: 'উচ্চারণভেদ' },
  { from: 'বিজ',         to: 'বীজ',      note: 'উচ্চারণভেদ' },
  { from: 'বিজের',       to: 'বীজের',    note: 'উচ্চারণভেদ' },
  { from: 'সারটা',       to: 'সার',      note: 'এএসআর ভেদ' },
  { from: 'কিটনাশক',    to: 'কীটনাশক',  note: 'বানান/এএসআর' },
  { from: 'ফাংগিসাইড',  to: 'ছত্রাকনাশক', note: 'ইংরেজি → বাংলা' },
  { from: 'পেস্টিসাইড', to: 'কীটনাশক',  note: 'ইংরেজি → বাংলা' },
];

/**
 * Phrase-level (multi-token) normalizations applied before token splitting.
 * Order matters: longer / more specific phrases must come first.
 */
export const CURATED_PHRASE_NORMALIZATIONS: ReadonlyArray<{ from: string; to: string; note: string }> = [
  // Navigation phrases
  { from: 'আগের রিপোর্ট দেখাও',  to: 'ইতিহাস দেখাও',    note: 'ইতিহাস নেভিগেশন' },
  { from: 'আগের রিপোর্ট',         to: 'ইতিহাস',          note: 'ইতিহাস নেভিগেশন' },
  { from: 'আগের রেকর্ড',          to: 'ইতিহাস',          note: 'ইতিহাস নেভিগেশন' },
  { from: 'ছবি তুলো',             to: 'স্ক্যান করুন',    note: 'ডায়াগনসিস নেভিগেশন' },
  { from: 'ছবি তুলুন',            to: 'স্ক্যান করুন',    note: 'ডায়াগনসিস নেভিগেশন' },
  { from: 'ফটো তোল',              to: 'স্ক্যান করুন',    note: 'ডায়াগনসিস নেভিগেশন' },
  // Disease question phrase normalization
  { from: 'পাতা হলুদ হয়ে যাচ্ছে', to: 'পাতা হলুদ হচ্ছে', note: 'সাধারণীকরণ' },
  { from: 'পাতা পুড়ে গেছে',       to: 'পাতা ঝলসানো',    note: 'সাধারণীকরণ' },
  { from: 'পাতায় দাগ পড়েছে',     to: 'পাতায় দাগ',      note: 'সাধারণীকরণ' },
  { from: 'গাছ মরে যাচ্ছে',       to: 'গাছ ঢলে পড়া',    note: 'সাধারণীকরণ' },
  { from: 'গাছ ঢলে পড়ছে',         to: 'গাছ ঢলে পড়া',    note: 'সাধারণীকরণ' },
  // Seed treatment
  { from: 'বিজ বপন',               to: 'বীজ বপন',         note: 'উচ্চারণভেদ' },
  { from: 'বিজ শোধন',              to: 'বীজ শোধন',        note: 'উচ্চারণভেদ' },
];

let cachedLexicon: DialectLexicon | null | undefined;

function loadLexicon(): DialectLexicon | null {
  if (cachedLexicon !== undefined) return cachedLexicon;
  try {
    cachedLexicon = JSON.parse(fs.readFileSync(LEXICON_PATH, 'utf8')) as DialectLexicon;
  } catch (error) {
    // The lexicon is an enhancement: without it the assistant still works.
    console.warn(
      '[Dialect] lexicon unavailable:',
      error instanceof Error ? error.message : error,
    );
    cachedLexicon = null;
  }
  return cachedLexicon;
}

/** Shared Bangla-aware tokenizer; punctuation and digits are not words. */
export function tokenizeBangla(sentence: string): string[] {
  return sentence
    .toLowerCase()
    .split(/[\s,।!?;:"'()[\]{}/\-–—…]+/u)
    .map((token) =>
      token
        .replace(/[^\u0980-\u09FF\u200c\u200d]/gu, '')
        // Bengali, Devanagari and Arabic-Indic digits sit inside the Bengali block.
        .replace(/[\u09E6-\u09EF\u0966-\u096F\u0660-\u0669]/gu, ''),
    )
    .filter((token) => token.length > 1);
}

const normalisationMap = new Map(
  CURATED_NORMALIZATIONS.filter((entry) => entry.from !== entry.to).map((entry) => [entry.from, entry.to]),
);

/**
 * Applies phrase-level replacements first, then token-level.
 * Returns the rewritten text and a log of every substitution made.
 */
export function normalizeDialect(text: string): DialectNormalization {
  const replacements: Array<{ from: string; to: string }> = [];

  // Phase 1: phrase-level replacements (whole substring, case-insensitive)
  let rewritten = text;
  for (const { from, to } of CURATED_PHRASE_NORMALIZATIONS) {
    if (from === to) continue;
    // Escape regex metacharacters in the phrase
    const escaped = from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const regex = new RegExp(escaped, 'gu');
    if (regex.test(rewritten)) {
      rewritten = rewritten.replace(new RegExp(escaped, 'gu'), to);
      replacements.push({ from, to });
    }
  }

  // Phase 2: token-level replacements
  rewritten = rewritten
    .split(/(\s+)/)
    .map((chunk) => {
      if (!chunk.trim()) return chunk;
      const leading = chunk.match(/^[^\u0980-\u09FF]*/u)?.[0] ?? '';
      const trailing = chunk.match(/[^\u0980-\u09FF]*$/u)?.[0] ?? '';
      const core = chunk.slice(leading.length, chunk.length - trailing.length);
      const target = normalisationMap.get(core);
      if (!target) return chunk;
      replacements.push({ from: core, to: target });
      return `${leading}${target}${trailing}`;
    })
    .join('');

  return { text: rewritten, replacements };
}

/**
 * Scores each region by how many of its distinctive words appear. Confidence is
 * the winner's share of the two strongest scores, so one shared word cannot read
 * as certainty.
 */
export function detectRegion(text: string): DialectDetection {
  const lexicon = loadLexicon();
  const tokens = new Set(tokenizeBangla(text));
  if (!lexicon || tokens.size === 0) {
    return { region: null, confidence: 0, matched_words: [] };
  }

  const scores: Array<{ region: string; score: number; matched: string[] }> = [];
  for (const [region, entries] of Object.entries(lexicon.regions)) {
    // Already-standard Bangla needs no dialect handling, so it is not a hit.
    if (region === 'Standard_Bangla') continue;
    let score = 0;
    const matched: string[] = [];
    for (const entry of entries) {
      if (!tokens.has(entry.word)) continue;
      score += entry.score;
      matched.push(entry.word);
    }
    if (score > 0) scores.push({ region, score, matched });
  }

  if (scores.length === 0) return { region: null, confidence: 0, matched_words: [] };

  scores.sort((a, b) => b.score - a.score);
  const best = scores[0]!;
  // One shared word is not evidence of a region; it is how ordinary Bangla
  // would otherwise be mislabelled.
  if (best.matched.length < MIN_MATCHES) {
    return { region: null, confidence: 0, matched_words: [] };
  }
  const runnerUp = scores[1]?.score ?? 0;
  const confidence = best.score + runnerUp === 0 ? 0 : best.score / (best.score + runnerUp);

  return {
    region: best.region,
    confidence: +confidence.toFixed(2),
    matched_words: best.matched.slice(0, 6),
  };
}
