import { Response } from 'express';
import { Prisma } from '../generated/prisma/client';
import prisma from '../config/db';
import { env } from '../config/env';
import { AppError } from '../lib/errors';
import type { AuthRequest } from '../middleware/authMiddleware';
import {
  districtLabels,
  fetchWeather,
  knownDistricts,
  type WeatherReportPayload,
} from '../services/weatherService';
import {
  adviceHistory,
  recommendCrops as recommendCropsForFarmer,
  type AdviceTurn,
} from '../services/rag/cropAdvice';

/**
 * Reference data and crop advice.
 *
 * The ranking is retrieval plus generation, not a rule table: the corpus
 * decides which crops are possible for the chosen soil and season, the model
 * orders them and writes the reason, and the corpus supplies the name, photo
 * and description the card shows. `weather_included` is reported honestly —
 * false only when the forecast genuinely could not be fetched — and there is no
 * fallback ranking, so an outage is a 503 rather than a quieter answer.
 */

const SOIL_TYPES = ['দোআঁশ', 'এঁটেল', 'বালু', 'পলি', 'লবণাক্ত'];
const SEASONS = ['রবি', 'খরিফ-১', 'খরিফ-২'];

export const getSoilTypes = (_req: AuthRequest, res: Response): void => {
  res.status(200).json({ success: true, soil_types: SOIL_TYPES });
};

export const getSeasons = (_req: AuthRequest, res: Response): void => {
  res.status(200).json({ success: true, seasons: SEASONS });
};

export const getDistricts = (_req: AuthRequest, res: Response): void => {
  // All 64, labelled from the same table the forecast uses, so every district a
  // farmer can register with is also one we can rank crops for.
  res.status(200).json({ success: true, districts: districtLabels() });
};

/**
 * The forecast in one sentence, for the generator.
 *
 * A summary, not a score: the old rule table translated rain and temperature
 * into per-crop numbers, which is exactly the judgement the model is now making
 * from the same facts. Handing it the raw numbers keeps the reasoning in one
 * place instead of half in TypeScript and half in the prompt.
 */
function weatherBrief(report: WeatherReportPayload): string {
  const days = report.forecast.slice(0, 3);
  const rain = days.reduce((sum, day) => sum + day.rain_mm, 0);
  const maxTemp = days.length
    ? Math.max(...days.map((day) => day.max_c))
    : report.current.temp_c;
  const minTemp = days.length
    ? Math.min(...days.map((day) => day.min_c))
    : report.current.temp_c;

  return (
    `আজ ${report.current.condition}, তাপমাত্রা ${Math.round(report.current.temp_c)}°; ` +
    `আগামী ৩ দিনে বৃষ্টি প্রায় ${Math.round(rain)} মিমি, ` +
    `তাপমাত্রা ${Math.round(minTemp)}°–${Math.round(maxTemp)}°`
  );
}

export const recommendCrops = async (
  req: AuthRequest,
  res: Response,
): Promise<void> => {
  const { district, soil_type: soilType, season } = req.body as Record<string, string | undefined>;
  const chosenSeason = (season ?? '').trim();
  const chosenSoil = (soilType ?? '').trim();
  const suppliedDistrict = (district ?? '').trim();

  if (!suppliedDistrict || !chosenSoil || !chosenSeason) {
    throw new AppError(
      400,
      'validation_error',
      'district, soil_type and season are required',
      undefined,
      'জেলা, মাটির ধরন ও মৌসুম নির্বাচন করুন।',
    );
  }
  // The district is copied into the prompt, the saved answer, and the memory
  // of the next request. Only a real district may influence advice: free text
  // is rejected here rather than becoming an instruction to the model.
  const labels = districtLabels();
  const byKey = new Map(knownDistricts().map((key, i) => [key.toLowerCase(), labels[i]]));
  const chosenDistrict = labels.includes(suppliedDistrict)
    ? suppliedDistrict
    : byKey.get(suppliedDistrict.toLowerCase());
  if (!chosenDistrict) {
    throw new AppError(
      400,
      'validation_error',
      'Unknown district',
      [{ field: 'district', message: 'Unknown district', message_bn: 'জেলা সঠিক নয়।' }],
      'জেলা সঠিক নয়।',
    );
  }

  if (!SEASONS.includes(chosenSeason)) {
    throw new AppError(
      400,
      'validation_error',
      'Unknown season',
      [{ field: 'season', message: 'Unknown season', message_bn: 'মৌসুম সঠিক নয়।' }],
      'মৌসুম সঠিক নয়।',
    );
  }
  if (!SOIL_TYPES.includes(chosenSoil)) {
    throw new AppError(
      400,
      'validation_error',
      'Unknown soil type',
      [{ field: 'soil_type', message: 'Unknown soil type', message_bn: 'মাটির ধরন সঠিক নয়।' }],
      'মাটির ধরন সঠিক নয়।',
    );
  }

  // The district saved at registration is Bangla, which the weather table
  // already accepts. A district we cannot fetch for is not a failure of the
  // pipeline — the answer simply reports that the forecast was left out, and
  // the prompt is told not to guess at it.
  let weather: WeatherReportPayload | null = null;
  try {
    weather = await fetchWeather(chosenDistrict, env.WEATHER_CACHE_MINUTES);
  } catch {
    weather = null;
  }

  // Memory is read before generation, not after: the model is told what this
  // farmer was advised last time so a repeat question gets a consistent answer
  // and a changed input gets an answer that says what changed.
  //
  // Both reads are best-effort, like the save below. Neither is needed to
  // produce advice, so a fault on the profile or history table must not turn a
  // working recommendation into a 500 — the answer degrades to "no memory",
  // which is what a first-time farmer gets anyway.
  const userId = req.user?.id;
  let farmer: { id: string } | null = null;
  if (userId) {
    try {
      farmer = await prisma.farmer.findUnique({
        where: { userId },
        select: { id: true },
      });
    } catch {
      farmer = null;
    }
  }

  let history: AdviceTurn[] = [];
  if (farmer) {
    try {
      history = await adviceHistory(farmer.id);
    } catch {
      history = [];
    }
  }

  // History was saved before the allowlists above existed, so a legacy turn
  // can carry free-form district, soil or season text. Only turns that still
  // name a known district, soil and season may reach the prompt; the rest
  // are dropped, exactly as an unknown value on the current request would
  // be rejected. A legacy district key is normalised to its label, the way
  // the current request's district is.
  history = history.flatMap((turn) => {
    const district = labels.includes(turn.district)
      ? turn.district
      : byKey.get(turn.district.toLowerCase());
    if (
      !district ||
      !SOIL_TYPES.includes(turn.soilType) ||
      !SEASONS.includes(turn.season)
    ) {
      return [];
    }
    return [{ ...turn, district }];
  });

  const results = await recommendCropsForFarmer({
    district: chosenDistrict,
    soilType: chosenSoil,
    season: chosenSeason,
    weatherSummary: weather ? weatherBrief(weather) : null,
    history,
  });

  // Saved so the farmer can return to the answer they were shown. A failed save
  // must not cost them the advice, so the insert is best-effort: without a
  // farmer profile (an admin or an expert asking) there is nothing to save, and
  // the answer is still returned.
  let adviceId = `local_${Date.now()}`;
  let createdAt = new Date();
  if (farmer) {
    try {
      const saved = await prisma.cropRecommendation.create({
        data: {
          farmerId: farmer.id,
          district: chosenDistrict,
          soilType: chosenSoil,
          season: chosenSeason,
          // The same value the response reports: the forecast shaped the answer,
          // so a saved answer that omitted it would be a different answer from
          // the one the farmer saw.
          weatherIncluded: weather !== null,
          results: results as unknown as Prisma.InputJsonValue,
        },
      });
      adviceId = saved.id;
      createdAt = saved.createdAt;
    } catch {
      // The advice is the answer; history is a convenience.
    }
  }

  res.status(200).json({
    success: true,
    advice: {
      id: adviceId,
      weather_included: weather !== null,
      results,
      district: chosenDistrict,
      soil_type: chosenSoil,
      season: chosenSeason,
      created_at: createdAt.toISOString(),
    },
  });
};

/**
 * The farmer's saved crop advice, newest first.
 *
 * Stored rather than recomputed: the history screen shows the answer that was
 * actually given, including whether the forecast was part of it, which a re-run
 * of the rule table could not promise.
 */
export const savedRecommendations = async (req: AuthRequest, res: Response): Promise<void> => {
  const userId = req.user?.id;
  if (!userId) {
    throw new AppError(401, 'unauthenticated', 'Authentication required');
  }

  const farmer = await prisma.farmer.findUnique({
    where: { userId },
    select: { id: true },
  });
  if (!farmer) {
    res.status(200).json({ success: true, recommendations: [] });
    return;
  }

  const rows = await prisma.cropRecommendation.findMany({
    where: { farmerId: farmer.id },
    orderBy: { createdAt: 'desc' },
    take: 20,
  });

  res.status(200).json({
    success: true,
    recommendations: rows.map((row) => ({
      id: row.id,
      weather_included: row.weatherIncluded,
      results: row.results,
      district: row.district,
      soil_type: row.soilType,
      season: row.season,
      created_at: row.createdAt.toISOString(),
    })),
  });
};

const CALENDARS: Record<string, Array<{ activity: string; start_month: number; end_month: number; note_bn: string }>> = {
  rice: [
    { activity: 'planting', start_month: 6, end_month: 8, note_bn: 'আমন ধানের রোপণ সময়।' },
    { activity: 'harvest', start_month: 11, end_month: 12, note_bn: 'আমন ধান কাটার সময়।' },
    { activity: 'planting', start_month: 11, end_month: 1, note_bn: 'বোরো ধানের বীজতলা ও রোপণ।' },
    { activity: 'harvest', start_month: 4, end_month: 5, note_bn: 'বোরো ধান কাটার সময়।' },
  ],
  potato: [
    { activity: 'planting', start_month: 11, end_month: 12, note_bn: 'আলু বপনের প্রধান সময়।' },
    { activity: 'harvest', start_month: 2, end_month: 3, note_bn: 'আলু তোলার সময়।' },
  ],
  tomato: [
    { activity: 'planting', start_month: 9, end_month: 11, note_bn: 'টমেটোর চারা রোপণ।' },
    { activity: 'harvest', start_month: 1, end_month: 3, note_bn: 'টমেটো তোলার সময়।' },
  ],
};

export const getCalendar = (req: AuthRequest, res: Response): void => {
  const crop = (typeof req.query.crop === 'string' ? req.query.crop : '').trim().toLowerCase();
  const windows = CALENDARS[crop];
  if (!windows) {
    throw new AppError(
      404,
      'not_found',
      `No calendar for crop ${crop}`,
      undefined,
      'এই ফসলের ক্যালেন্ডার এখনো যুক্ত হয়নি।',
    );
  }
  res.status(200).json({ success: true, calendar: { crop, windows } });
};
