import fs from 'fs';
import os from 'os';
import path from 'path';
import { describe, expect, it } from 'vitest';
import {
  ADVICE_SEASONS,
  ADVICE_SOILS,
  cropAdviceEmbeddingText,
  expandCropAdviceChunks,
  loadCropAdviceDataset,
} from '../src/services/rag/cropAdviceCorpus';

/**
 * The crop-advice corpus.
 *
 * Everything here is checked without a database or an API key, because these
 * are the failures that reach a farmer as a broken card: a crop with no photo,
 * a soil spelled differently from the form's chips, or a pair with only two
 * crops when the screen promises three. The seeder refuses to run on any of
 * them, and so does this test.
 */

const dataset = loadCropAdviceDataset();
const chunks = expandCropAdviceChunks(dataset);

describe('crop advice dataset', () => {
  it('offers at least three crops for every soil and season pair', () => {
    for (const season of ADVICE_SEASONS) {
      for (const soil of ADVICE_SOILS) {
        const fits = dataset.crops.filter(
          (crop) => crop.soils.includes(soil) && crop.seasons.includes(season),
        );
        expect(
          fits.length,
          `${season} × ${soil} has ${fits.length} crop(s): ${fits
            .map((crop) => crop.name_bn)
            .join(', ')}`,
        ).toBeGreaterThanOrEqual(3);
      }
    }
  });

  it('gives every crop a Bangla name, a description and an https photo', () => {
    for (const crop of dataset.crops) {
      expect(crop.name_bn, crop.crop_key).not.toBe('');
      expect(crop.description_bn.length, crop.crop_key).toBeGreaterThan(40);
      expect(crop.image_url.startsWith('https://'), crop.crop_key).toBe(true);
      expect(
        crop.image_source_url.startsWith('https://commons.wikimedia.org/'),
        `${crop.crop_key} must link the Commons file page for attribution`,
      ).toBe(true);
      expect(crop.sources.length, crop.crop_key).toBeGreaterThan(0);
    }
  });

  it('has no duplicate crop keys', () => {
    const keys = dataset.crops.map((crop) => crop.crop_key);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('rejects a record with no crop key, before any seeding', () => {
    const broken = JSON.parse(JSON.stringify(dataset)) as typeof dataset;
    delete (broken.crops[0] as Partial<(typeof dataset.crops)[number]>).crop_key;
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'advice-')), 'dataset.json');
    fs.writeFileSync(file, JSON.stringify(broken));
    expect(() => loadCropAdviceDataset(file)).toThrow(/crop_key/);
  });

  it('keeps the embedded text stable when only the sowing date changes', () => {
    // The seeder reuses a vector when the embedded text is unchanged, so a
    // sowing-only edit must not change it — but a description edit must.
    const crop = dataset.crops[0];
    const sowingOnly = JSON.parse(JSON.stringify(dataset)) as typeof dataset;
    sowingOnly.crops[0].sowing_bn = 'বদলে যাওয়া বপনের সময়';
    const sowingChunks = expandCropAdviceChunks(sowingOnly);
    const descriptionOnly = JSON.parse(JSON.stringify(dataset)) as typeof dataset;
    descriptionOnly.crops[0].description_bn = 'বদলে যাওয়া বিবরণ, যা এমবেডিং বদলে দেওয়া উচিত।';
    const descriptionChunks = expandCropAdviceChunks(descriptionOnly);

    for (const chunk of chunks.filter((c) => c.cropKey === crop.crop_key)) {
      const sowing = sowingChunks.find((c) => c.chunkId === chunk.chunkId)!;
      expect(sowing.embeddingText).toBe(chunk.embeddingText);
      expect(sowing.content).not.toBe(chunk.content);
      const described = descriptionChunks.find((c) => c.chunkId === chunk.chunkId)!;
      expect(described.embeddingText).not.toBe(chunk.embeddingText);
    }
    expect(cropAdviceEmbeddingText(crop, crop.soils[0], crop.seasons[0])).toBe(
      chunks.find((c) => c.cropKey === crop.crop_key)!.embeddingText,
    );
  });

  it('explains every soil it accepts', () => {
    for (const soil of ADVICE_SOILS) {
      expect(dataset.soil_notes[soil], soil).toBeTruthy();
    }
  });
});

describe('crop advice chunks', () => {
  it('emits one chunk per crop, soil and season', () => {
    const expected = dataset.crops.reduce(
      (total, crop) => total + crop.soils.length * crop.seasons.length,
      0,
    );
    expect(chunks.length).toBe(expected);
    expect(new Set(chunks.map((chunk) => chunk.chunkId)).size).toBe(chunks.length);
  });

  it('builds ids that survive a rename of the Bangla labels', () => {
    // The id is what the seeder upserts on, so it has to be derived from the
    // ASCII codes rather than from the display string.
    for (const chunk of chunks) {
      expect(chunk.chunkId).toMatch(/^advice:[a-z_]+:(loam|clay|sand|silt|saline):(rabi|kharif1|kharif2)$/);
    }
  });

  it('puts the pair, the district and the risks into the embedded text', () => {
    const chunk = chunks.find(
      (item) => item.cropKey === 'potato' && item.soil === 'দোআঁশ' && item.season === 'রবি',
    );
    expect(chunk).toBeDefined();
    expect(chunk!.embeddingText).toContain('রবি');
    expect(chunk!.embeddingText).toContain('দোআঁশ');
    expect(chunk!.embeddingText).toContain('এলাকা:');
    expect(chunk!.content).toContain('প্রধান ঝুঁকি');
    expect(chunk!.metadata.crop_key).toBe('potato');
  });

  it('keeps the soil note out of the embedding', () => {
    // Every crop in a pair shares that sentence, so embedding it would pull the
    // vectors together and flatten the ranking into noise.
    const soilNote = dataset.soil_notes['দোআঁশ'];
    const samePair = chunks.filter((item) => item.soil === 'দোআঁশ' && item.season === 'রবি');
    expect(samePair.length).toBeGreaterThan(3);
    for (const chunk of samePair) {
      expect(chunk.embeddingText).not.toContain(soilNote);
      expect(chunk.content).toContain(soilNote);
    }
  });

  it('names the sowing and harvest window for every season it offers', () => {
    // A crop can be listed for three seasons with one pair of dates from only
    // two of them. The generator then quotes Boro dates to a Kharif-1 farmer.
    const saline = dataset.crops.find((crop) => crop.crop_key === 'rice_saline')!;
    expect(saline.sowing_bn).toContain('খরিফ-১');
    expect(saline.sowing_bn).toContain('এপ্রিল–মে');
    expect(saline.harvest_bn).toContain('জুলাই–আগস্ট');

    const tomato = dataset.crops.find((crop) => crop.crop_key === 'tomato')!;
    expect(tomato.harvest_bn).toContain('সেপ্টেম্বর–অক্টোবর');
  });

  it('rejects a dataset whose pair is one crop short', async () => {
    const { writeFileSync, mkdtempSync } = await import('fs');
    const { tmpdir } = await import('os');
    const path = await import('path');

    const broken = JSON.parse(JSON.stringify(dataset));
    broken.crops = broken.crops.filter(
      (crop: { crop_key: string }) => crop.crop_key !== 'rice_saline',
    );
    const file = path.join(mkdtempSync(path.join(tmpdir(), 'advice-')), 'broken.json');
    writeFileSync(file, JSON.stringify(broken));

    expect(() => loadCropAdviceDataset(file)).toThrow(/three are needed|offers only/);
  });
});
