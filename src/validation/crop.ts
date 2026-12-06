import { z } from 'zod';

/// Body of POST /api/crops/recommend. The handler trims and allowlists
/// these fields, so they must be strings before it runs: a non-string
/// value (for example {"season": 7}) would otherwise throw a TypeError
/// inside the handler and surface as a 500 instead of a 400.
export const recommendCropsSchema = z.object({
  district: z.string().trim().min(1, 'District is required'),
  soil_type: z.string().trim().min(1, 'Soil type is required'),
  season: z.string().trim().min(1, 'Season is required'),
});

export type RecommendCropsInput = z.infer<typeof recommendCropsSchema>;
