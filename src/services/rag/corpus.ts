import fs from 'fs';
import path from 'path';
import type {
  Corpus,
  KnowledgeEntity,
  MeasureType,
  TreatmentMeasure,
} from './types';

const CORPUS_PATH = path.resolve(
  __dirname,
  '../../../agrisense_ai/data/agrisense_knowledge_base.json',
);

const MEASURE_TYPES = new Set<MeasureType>([
  'cultural',
  'biological',
  'chemical',
  'seed_treatment',
]);

/** Common names a vision model may use instead of the canonical corpus crop. */
const CROP_ALIASES: Record<string, string> = {
  paddy: 'Rice',
  dhan: 'Rice',
  ধান: 'Rice',
  corn: 'Maize',
  ভুট্টা: 'Maize',
  eggplant: 'Brinjal',
  aubergine: 'Brinjal',
  বেগুন: 'Brinjal',
  গম: 'Wheat',
  আলু: 'Potato',
  টমেটো: 'Tomato',
  মরিচ: 'Chilli',
  chili: 'Chilli',
  pepper: 'Chilli',
  সরিষা: 'Mustard',
  মসুর: 'Lentil',
  পাট: 'Jute',
  আম: 'Mango',
  কুমড়া: 'Cucurbits',
  gourd: 'Cucurbits',
  pumpkin: 'Cucurbits',
};

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function optionalText(value: unknown): string | undefined {
  const cleaned = text(value);
  return cleaned || undefined;
}

function parseMeasure(
  raw: unknown,
  diseaseId: string,
  index: number,
): TreatmentMeasure {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`Corpus ${diseaseId}: measure ${index} is not an object`);
  }

  const record = raw as Record<string, unknown>;
  const measureType = text(record.measure_type) as MeasureType;
  if (!MEASURE_TYPES.has(measureType)) {
    throw new Error(
      `Corpus ${diseaseId}: measure ${index} has unsupported type "${measureType}"`,
    );
  }

  const descriptionEn = text(record.description_en);
  if (!descriptionEn) {
    throw new Error(
      `Corpus ${diseaseId}: measure ${index} has no description_en`,
    );
  }

  return {
    measure_type: measureType,
    description_en: descriptionEn,
    description_bn: optionalText(record.description_bn),
    active_ingredient: optionalText(record.active_ingredient),
    product_name: optionalText(record.product_name),
    dose: optionalText(record.dose),
    timing: optionalText(record.timing),
    source_id: optionalText(record.source_id),
    source_name: optionalText(record.source_name),
    source_url: optionalText(record.source_url),
    flags: optionalText(record.flags),
  };
}

function parseEntity(key: string, raw: unknown): KnowledgeEntity {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`Corpus entry ${key} is not an object`);
  }

  const record = raw as Record<string, unknown>;
  const diseaseId = text(record.disease_id) || key;
  const cropEn = text(record.crop_en);
  const cropBn = text(record.crop_bn) || cropEn;
  const diseaseEn = text(record.disease_en);
  const diseaseBn = text(record.disease_bn);
  const measuresRaw = record.measures;

  if (!cropEn || !diseaseEn) {
    throw new Error(`Corpus ${diseaseId}: crop_en and disease_en are required`);
  }
  if (!Array.isArray(measuresRaw) || measuresRaw.length === 0) {
    throw new Error(`Corpus ${diseaseId}: at least one measure is required`);
  }

  return {
    disease_id: diseaseId,
    crop_en: cropEn,
    crop_bn: cropBn,
    disease_en: diseaseEn,
    disease_bn: diseaseBn,
    pathogen: optionalText(record.pathogen),
    primary_source_id: optionalText(record.primary_source_id),
    measures: measuresRaw.map((measure, index) =>
      parseMeasure(measure, diseaseId, index),
    ),
  };
}

let cached: Corpus | null = null;

/**
 * Loads the authoritative structured corpus once. The JSON file is the source
 * of truth for both the seed script and the runtime prompt; the database holds
 * the embedded copy that retrieval actually reads.
 */
export function loadCorpus(): Corpus {
  if (cached) return cached;
  if (!fs.existsSync(CORPUS_PATH)) {
    throw new Error(`Knowledge corpus not found: ${CORPUS_PATH}`);
  }

  const parsed: unknown = JSON.parse(fs.readFileSync(CORPUS_PATH, 'utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Knowledge corpus must be an object keyed by disease id');
  }

  const entities = Object.entries(parsed as Record<string, unknown>).map(
    ([key, value]) => parseEntity(key, value),
  );

  const byDiseaseId = new Map<string, KnowledgeEntity>();
  const byCrop = new Map<string, KnowledgeEntity[]>();
  const supportedCrops: string[] = [];

  for (const entity of entities) {
    if (byDiseaseId.has(entity.disease_id)) {
      throw new Error(`Duplicate disease_id in corpus: ${entity.disease_id}`);
    }
    byDiseaseId.set(entity.disease_id, entity);

    // Keyed by the canonical name, not the lower-cased one: `supportedCrops`
    // and `resolveCrop` both speak "Tomato", and a map that answered only to
    // "tomato" was a silent miss for anyone who asked it the obvious way.
    const cropKey = entity.crop_en;
    const cropEntities = byCrop.get(cropKey) ?? [];
    cropEntities.push(entity);
    byCrop.set(cropKey, cropEntities);

    if (!supportedCrops.includes(cropKey)) supportedCrops.push(cropKey);
  }

  cached = { entities, byDiseaseId, byCrop, supportedCrops };
  return cached;
}

/** Canonical crop name for a model-returned crop id/name, or null. */
export function resolveCrop(cropId: string): string | null {
  const cleaned = cropId.trim();
  if (!cleaned) return null;

  const corpus = loadCorpus();
  const direct = corpus.supportedCrops.find(
    (crop) => crop.toLowerCase() === cleaned.toLowerCase(),
  );
  if (direct) return direct;

  const alias = CROP_ALIASES[cleaned.toLowerCase()];
  if (alias) return alias;

  return null;
}

/**
 * Canonical disease id for a model-returned id. This is intentionally strict:
 * an unrecognised name must become UNSUPPORTED_DISEASE, never a fuzzy match to
 * the nearest protocol.
 */
export function resolveDiseaseId(diseaseId: string): string | null {
  const cleaned = diseaseId.trim();
  if (!cleaned) return null;

  const corpus = loadCorpus();
  if (corpus.byDiseaseId.has(cleaned)) return cleaned;

  const normalized = cleaned
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return corpus.byDiseaseId.has(normalized) ? normalized : null;
}

/**
 * Bangla text with the parts that vary in spelling removed.
 *
 * `বাদামী দাগ` and `বাদামি দাগ` are the same disease written two ways, and a
 * farmer types whichever comes to hand. Dropping the dependent vowel signs,
 * the chandrabindu and the nukta leaves the consonant skeleton both spellings
 * share — the same normalisation Bangla search engines use. The hasanta stays,
 * because it changes which consonants are joined and therefore the word.
 *
 * This is only ever used to *find* a name inside a question. Nothing that is
 * stored or returned is normalised.
 */
export function normalizeBangla(input: string): string {
  return input
    .normalize('NFC')
    .replace(/[\u09BC\u09BE-\u09CC\u09D7\u0981\u0982\u0983]/g, '')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/**
 * The crop a free-text question is about, or null.
 *
 * A **hint, never a filter**. Bangla attaches case endings to the noun, so
 * "আলুতে" and "ধানের" have to match "আলু" and "ধান" — which also means "আমার"
 * ("my") contains "আম" ("mango"). There is no cheap way to tell those apart
 * without a morphology, so this answer is only ever used to narrow which
 * diseases are considered, and every caller falls back to the full corpus when
 * the narrowed pool comes up empty.
 *
 * Longest match wins: a question mentioning "মিষ্টি কুমড়া" is about that, not
 * about "কুমড়া". Matching is on the normalised skeleton, so a spelling variant
 * still lands.
 */
export function findCropMentionedIn(text: string): string | null {
  const haystack = normalizeBangla(text);
  if (!haystack) return null;

  const corpus = loadCorpus();
  const candidates: Array<{ name: string; crop: string }> = [
    ...corpus.supportedCrops.map((crop) => ({ name: crop, crop })),
    ...Object.entries(CROP_ALIASES).map(([alias, crop]) => ({ name: alias, crop })),
  ];

  let best: { name: string; crop: string } | null = null;
  for (const candidate of candidates) {
    const needle = normalizeBangla(candidate.name);
    if (!needle || !haystack.includes(needle)) continue;
    if (!best || needle.length > normalizeBangla(best.name).length) best = candidate;
  }
  return best?.crop ?? null;
}

/**
 * The disease a free-text question names, or null.
 *
 * Deliberately conservative: it only fires when the question actually contains
 * a disease name from the corpus. When it does not — "পাতায় বাদামি দাগ" is a
 * symptom, not a name — the caller falls back to vector search, which is the
 * only thing that can help there.
 *
 * With a crop in hand the search is narrowed to that crop's diseases first, so
 * "নাবি ধসা" in a question about potatoes cannot resolve to the tomato one.
 */
/** A disease named in free text, with the crop that owns it. */
export interface DiseaseMention {
  diseaseId: string;
  /** The corpus entity's crop — not the hint the caller passed in. */
  crop: string;
}

/**
 * The part of a disease name that is not the crop it belongs to.
 *
 * `গমের ব্লাস্ট` is "wheat's blast"; a farmer asking about `গমে ব্লাস্ট` says the
 * same thing with a different case ending, and neither form contains the other
 * as a string. When a name opens with its own crop's Bangla name, the remainder
 * is what identifies the disease, and it is only ever compared inside that
 * crop's pool — so stripping `গম` cannot turn a rice disease into a wheat one.
 *
 * Returns an empty string when the name does not start with the crop, which is
 * the common case and leaves the full-name match untouched.
 */
function cropQualifiedRemainder(name: string, cropBn: string | undefined): string {
  const normalizedName = normalizeBangla(name);
  const normalizedCrop = normalizeBangla(cropBn ?? '');
  if (!normalizedCrop || !normalizedName.startsWith(normalizedCrop)) return '';

  // A genitive or locative ending leaves its consonant behind once the vowel
  // signs are gone: "গমের" normalises to "গমর".
  return normalizedName
    .slice(normalizedCrop.length)
    .trim()
    .replace(/^[রতক]\s+/, '');
}

/**
 * A corpus name without its parenthetical annotation.
 *
 * `Early Blight (Alternaria leaf blight)` is the tomato entry's label, so a
 * question asking about "Tomato early blight" does not contain that string —
 * and the lookup fell through to potato's `Early Blight` instead. The annotation
 * is provenance, not part of the name a farmer says.
 */
function stripAnnotation(name: string): string {
  return name.replace(/\([^)]*\)/g, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * The disease a free-text question names, or null.
 *
 * Only fires when the question contains a disease name from the corpus. Two
 * policies keep it from guessing:
 *
 * - **A name shared by two crops is not an answer.** `বাদামী দাগ` is both rice
 *   brown spot and wheat brown spot; with no crop named, picking whichever the
 *   corpus lists first would ground the answer on a coin toss. Ambiguous names
 *   return null, and the caller falls back to vector search, which is what a
 *   symptom-only question needs anyway.
 * - **The crop is taken from the matched entity**, never from the caller's
 *   hint. `আমার` contains `আম` (mango), so a hint can be wrong; the entity that
 *   matched cannot disagree with itself.
 */
export function findDiseaseMentionedIn(
  text: string,
  crop?: string | null,
): DiseaseMention | null {
  const haystack = normalizeBangla(text);
  if (!haystack) return null;

  const corpus = loadCorpus();

  /**
   * The longest name in `pool` the question contains, with every disease and
   * crop that name belongs to. More than one id at the winning length means the
   * name is ambiguous.
   */
  const longestIn = (pool: KnowledgeEntity[]) => {
    let best: { length: number; ids: Set<string>; crops: Set<string> } | null = null;

    for (const entity of pool) {
      for (const raw of [entity.disease_bn, entity.disease_en]) {
        if (!raw) continue;
        const remainder = cropQualifiedRemainder(raw, entity.crop_bn);
        for (const candidate of [raw, stripAnnotation(raw), remainder]) {
          const needle = normalizeBangla(candidate);
          // One- and two-character names would match half the language.
          if (needle.length < 3 || !haystack.includes(needle)) continue;

          if (!best || needle.length > best.length) {
            best = {
              length: needle.length,
              ids: new Set([entity.disease_id]),
              crops: new Set([entity.crop_en]),
            };
          } else if (needle.length === best.length) {
            best.ids.add(entity.disease_id);
            best.crops.add(entity.crop_en);
          }
        }
      }
    }
    return best;
  };

  // A named crop scopes the search and nothing else. If the question says
  // "গমে" and no wheat disease carries that name, the answer is not "here is a
  // rice one" — the caller falls through to vector search, which may find
  // nothing or may find wheat blast on its own merits, but never swaps the crop
  // behind the farmer's back. That widening was the earlier behaviour, and it
  // reported a rice protocol as a confident answer to a wheat question.
  const pool = crop ? corpus.byCrop.get(crop) ?? [] : corpus.entities;
  const best = longestIn(pool);

  // An ambiguous name is not an answer: `বাদামী দাগ` is both rice and wheat
  // brown spot, and picking one would ground the reply on corpus order.
  if (!best || best.ids.size !== 1) return null;
  return { diseaseId: [...best.ids][0], crop: [...best.crops][0] };
}

export function corpusPromptCatalog(): string {
  return loadCorpus()
    .entities.map(
      (entity) =>
        `${entity.disease_id} | ${entity.crop_en} | ${entity.disease_en} | ${
          entity.disease_bn || entity.disease_en
        }`,
    )
    .join('\n');
}
