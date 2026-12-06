import fs from 'fs';
import path from 'path';

/**
 * The crop-advice corpus: loading, validation, and chunk expansion.
 *
 * Kept free of Prisma and Gemini so the dataset can be checked — and the chunk
 * text asserted — without a database or an API key. The seeder and the tests
 * both go through here, so "the dataset is valid" means the same thing in both
 * places.
 */

export const ADVICE_SOILS = ['দোআঁশ', 'এঁটেল', 'বালু', 'পলি', 'লবণাক্ত'] as const;
export const ADVICE_SEASONS = ['রবি', 'খরিফ-১', 'খরিফ-২'] as const;

export type AdviceSoil = (typeof ADVICE_SOILS)[number];
export type AdviceSeason = (typeof ADVICE_SEASONS)[number];

/** Stable ASCII codes for chunk ids: a Bangla pair cannot be a file-safe key. */
const SOIL_CODES: Record<AdviceSoil, string> = {
  দোআঁশ: 'loam',
  এঁটেল: 'clay',
  বালু: 'sand',
  পলি: 'silt',
  লবণাক্ত: 'saline',
};

const SEASON_CODES: Record<AdviceSeason, string> = {
  রবি: 'rabi',
  'খরিফ-১': 'kharif1',
  'খরিফ-২': 'kharif2',
};

export interface CropAdviceCrop {
  crop_key: string;
  name_bn: string;
  name_en: string;
  image_url: string;
  image_credit: string;
  image_source_url: string;
  description_bn: string;
  seasons: AdviceSeason[];
  soils: AdviceSoil[];
  sowing_bn: string;
  harvest_bn: string;
  duration_bn: string;
  water_bn: string;
  yield_bn: string;
  risks_bn: string;
  districts_bn: string;
  sources: string[];
}

export interface CropAdviceDataset {
  version: number;
  compiled: string;
  notes: string;
  sources: string[];
  soil_notes: Record<AdviceSoil, string>;
  crops: CropAdviceCrop[];
}

export interface CropAdviceChunkText {
  chunkId: string;
  cropKey: string;
  nameBn: string;
  nameEn: string;
  imageUrl: string;
  descriptionBn: string;
  soil: AdviceSoil;
  season: AdviceSeason;
  /** What goes in the `content` column and in front of the generator. */
  content: string;
  /** What gets embedded. Deliberately not identical to [content] — see below. */
  embeddingText: string;
  metadata: Record<string, unknown>;
}

const DATASET_PATH = path.resolve(
  __dirname,
  '../../../agrisense_ai/data/crop_advice_dataset.json',
);

const TEXT_FIELDS = [
  'name_bn',
  'name_en',
  'image_url',
  'description_bn',
  'sowing_bn',
  'harvest_bn',
  'duration_bn',
  'water_bn',
  'yield_bn',
  'risks_bn',
  'districts_bn',
] as const;

/**
 * Reads the dataset and refuses to hand back anything half-formed.
 *
 * Every failure here is a build-time problem, not a runtime one: a crop with no
 * photo, a season spelled differently from the form's chips, or a pair with
 * fewer than three crops would all reach a farmer as a broken card. Failing at
 * seed time is the only place that is cheap to notice.
 */
export function loadCropAdviceDataset(filePath: string = DATASET_PATH): CropAdviceDataset {
  if (!fs.existsSync(filePath)) {
    throw new Error(`Crop-advice dataset not found: ${filePath}`);
  }
  const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as CropAdviceDataset;

  const problems: string[] = [];
  const seenKeys = new Set<string>();

  if (!Array.isArray(raw.crops) || raw.crops.length === 0) {
    throw new Error('Crop-advice dataset has no crops');
  }

  for (const crop of raw.crops) {
    const key = crop.crop_key ?? '(no key)';
    // The key is the join between the dataset, the chunk ids and the
    // database's required column. A record without one passes every other
    // check here, then fails mid-seed after earlier crops were written.
    if (typeof crop.crop_key !== 'string' || !crop.crop_key.trim()) {
      problems.push(`${key}: crop_key is missing or empty`);
    }
    for (const field of TEXT_FIELDS) {
      const value = crop[field];
      if (typeof value !== 'string' || !value.trim()) {
        problems.push(`${key}: ${field} is empty`);
      }
    }
    if (!crop.image_url?.startsWith('https://')) {
      problems.push(`${key}: image_url must be https`);
    }
    if (!crop.image_source_url?.startsWith('https://commons.wikimedia.org/')) {
      problems.push(`${key}: image_source_url must point at the Commons file page`);
    }
    if (seenKeys.has(crop.crop_key)) problems.push(`${key}: duplicate crop_key`);
    seenKeys.add(crop.crop_key);

    if (!Array.isArray(crop.soils) || crop.soils.length === 0) {
      problems.push(`${key}: no soils`);
    }
    for (const soil of crop.soils ?? []) {
      if (!ADVICE_SOILS.includes(soil)) problems.push(`${key}: unknown soil "${soil}"`);
    }
    if (!Array.isArray(crop.seasons) || crop.seasons.length === 0) {
      problems.push(`${key}: no seasons`);
    }
    for (const season of crop.seasons ?? []) {
      if (!ADVICE_SEASONS.includes(season)) {
        problems.push(`${key}: unknown season "${season}"`);
      }
    }
    if (!Array.isArray(crop.sources) || crop.sources.length === 0) {
      problems.push(`${key}: no sources`);
    }
  }

  for (const season of ADVICE_SEASONS) {
    for (const soil of ADVICE_SOILS) {
      const fits = raw.crops.filter(
        (crop) => crop.soils?.includes(soil) && crop.seasons?.includes(season),
      );
      if (fits.length < 3) {
        problems.push(
          `${season} × ${soil} offers only ${fits.length} crop(s); three are needed for a full answer`,
        );
      }
    }
  }

  if (problems.length > 0) {
    throw new Error(`Crop-advice dataset is invalid:\n  - ${problems.join('\n  - ')}`);
  }
  return raw;
}

/** The text that gets embedded, shared with the seeder so its reuse check
 * compares exactly what was embedded. The soil note is deliberately absent
 * (see the note in [expandCropAdviceChunks]): that sentence is identical
 * for every crop in a pair, so including it would pull all the vectors
 * toward each other and flatten the ranking to noise. */
export function cropAdviceEmbeddingText(
  crop: Pick<
    CropAdviceCrop,
    'name_bn' | 'name_en' | 'description_bn' | 'risks_bn' | 'districts_bn'
  >,
  soil: AdviceSoil,
  season: AdviceSeason,
): string {
  return [
    `${crop.name_bn} | ${crop.name_en} | ${season} মৌসুম | ${soil} মাটি`,
    crop.description_bn,
    `ঝুঁকি: ${crop.risks_bn}`,
    `এলাকা: ${crop.districts_bn}`,
  ].join(' | ');
}

/** One chunk per (crop, soil, season) — the exact pair the pipeline filters on. */
export function expandCropAdviceChunks(dataset: CropAdviceDataset): CropAdviceChunkText[] {
  const chunks: CropAdviceChunkText[] = [];

  for (const crop of dataset.crops) {
    for (const soil of crop.soils) {
      for (const season of crop.seasons) {
        const soilNote = dataset.soil_notes?.[soil] ?? '';
        const facts = [
          `${crop.name_bn} (${crop.name_en}) — ${soil} মাটিতে ${season} মৌসুমে চাষযোগ্য।`,
          crop.description_bn,
          `বপন বা রোপণ: ${crop.sowing_bn}।`,
          `কর্তন: ${crop.harvest_bn}। সময়কাল: ${crop.duration_bn}।`,
          `পানি ও সেচ: ${crop.water_bn}।`,
          `প্রত্যাশিত ফলন: ${crop.yield_bn}।`,
          `প্রধান ঝুঁকি: ${crop.risks_bn}।`,
          `প্রধান চাষের এলাকা: ${crop.districts_bn}।`,
          soilNote ? `মাটি: ${soilNote}` : '',
        ]
          .filter(Boolean)
          .join(' ');

        // The embedding leaves the soil note out on purpose: that sentence is
        // identical for every crop in the pair, so including it would pull all
        // the vectors toward each other and flatten the ranking to noise.
        const embeddingText = cropAdviceEmbeddingText(crop, soil, season);

        chunks.push({
          chunkId: `advice:${crop.crop_key}:${SOIL_CODES[soil]}:${SEASON_CODES[season]}`,
          cropKey: crop.crop_key,
          nameBn: crop.name_bn,
          nameEn: crop.name_en,
          imageUrl: crop.image_url,
          descriptionBn: crop.description_bn,
          soil,
          season,
          content: facts,
          embeddingText,
          metadata: {
            crop_key: crop.crop_key,
            name_bn: crop.name_bn,
            name_en: crop.name_en,
            soil,
            season,
            sowing_bn: crop.sowing_bn,
            harvest_bn: crop.harvest_bn,
            duration_bn: crop.duration_bn,
            water_bn: crop.water_bn,
            yield_bn: crop.yield_bn,
            risks_bn: crop.risks_bn,
            districts_bn: crop.districts_bn,
            sources: crop.sources,
            image_credit: crop.image_credit,
            image_source_url: crop.image_source_url,
          },
        });
      }
    }
  }

  return chunks;
}
