import { AppError } from '../lib/errors';

/**
 * OpenWeatherMap adapter.
 *
 * The mapping lives here and nowhere else so the provider can be replaced
 * without touching a controller, and so the wire shape the app already models
 * (`WeatherReport`) is produced in exactly one place.
 */

export interface WeatherNowPayload {
  temp_c: number;
  condition: string;
  humidity: number;
  wind_kph: number;
  icon: string;
}

export interface WeatherDayPayload {
  date: string;
  min_c: number;
  max_c: number;
  condition: string;
  rain_mm: number;
  icon: string;
}

export interface WeatherAlertPayload {
  id: string;
  type: string;
  message_bn: string;
  created_at: string;
}

export interface WeatherReportPayload {
  district: string;
  current: WeatherNowPayload;
  forecast: WeatherDayPayload[];
  alerts: WeatherAlertPayload[];
  updated_at: string;
  /** False while the screen is serving a cached answer. */
  is_live: boolean;
}

/**
 * All 64 districts, each with its own district-town coordinates.
 *
 * Every entry carries both the English key (used by the API and the tests) and
 * the Bangla label the app writes into `user.location`, so a profile saved from
 * the registration form resolves to a real forecast. A district we do not list
 * gets an explicit "not covered" error rather than a division-centre forecast
 * presented as if it were local.
 */
const DISTRICTS: ReadonlyArray<
  readonly [en: string, bn: string, lat: number, lon: number]
> = [
  // Dhaka division
  ['dhaka', 'ঢাকা', 23.8103, 90.4125],
  ['gazipur', 'গাজীপুর', 23.9999, 90.4203],
  ['kishoreganj', 'কিশোরগঞ্জ', 24.4449, 90.7766],
  ['manikganj', 'মানিকগঞ্জ', 23.8617, 90.0003],
  ['munshiganj', 'মুন্সিগঞ্জ', 23.5422, 90.5305],
  ['narayanganj', 'নারায়ণগঞ্জ', 23.6238, 90.5],
  ['narsingdi', 'নরসিংদী', 23.9322, 90.715],
  ['faridpur', 'ফরিদপুর', 23.607, 89.8429],
  ['gopalganj', 'গোপালগঞ্জ', 23.0051, 89.8266],
  ['madaripur', 'মাদারীপুর', 23.1641, 90.1897],
  ['rajbari', 'রাজবাড়ী', 23.7574, 89.6444],
  ['shariatpur', 'শরীয়তপুর', 23.2423, 90.4348],
  ['tangail', 'টাঙ্গাইল', 24.2513, 89.9167],
  // Chattogram division
  ['chattogram', 'চট্টগ্রাম', 22.3569, 91.7832],
  ['coxsbazar', 'কক্সবাজার', 21.4272, 92.0058],
  ['cumilla', 'কুমিল্লা', 23.4607, 91.1809],
  ['brahmanbaria', 'ব্রাহ্মণবাড়িয়া', 23.9571, 91.1115],
  ['chandpur', 'চাঁদপুর', 23.2333, 90.6712],
  ['feni', 'ফেনী', 23.0159, 91.3976],
  ['lakshmipur', 'লক্ষ্মীপুর', 22.9447, 90.8282],
  ['noakhali', 'নোয়াখালী', 22.8696, 91.0995],
  ['bandarban', 'বান্দরবান', 22.1953, 92.2184],
  ['khagrachhari', 'খাগড়াছড়ি', 23.1193, 91.9847],
  ['rangamati', 'রাঙ্গামাটি', 22.6533, 92.1735],
  // Rajshahi division
  ['rajshahi', 'রাজশাহী', 24.3636, 88.6241],
  ['bogura', 'বগুড়া', 24.8465, 89.3773],
  ['joypurhat', 'জয়পুরহাট', 25.0947, 89.0227],
  ['naogaon', 'নওগাঁ', 24.7936, 88.9318],
  ['natore', 'নাটোর', 24.4206, 89.0003],
  ['chapainawabganj', 'চাঁপাইনবাবগঞ্জ', 24.5965, 88.2775],
  ['pabna', 'পাবনা', 24.0064, 89.2372],
  ['sirajganj', 'সিরাজগঞ্জ', 24.4534, 89.7007],
  // Khulna division
  ['khulna', 'খুলনা', 22.8456, 89.5403],
  ['bagerhat', 'বাগেরহাট', 22.6516, 89.7859],
  ['chuadanga', 'চুয়াডাঙ্গা', 23.6402, 88.8418],
  ['jashore', 'যশোর', 23.1664, 89.2081],
  ['jhenaidah', 'ঝিনাইদহ', 23.5449, 89.1539],
  ['kushtia', 'কুষ্টিয়া', 23.9013, 89.1206],
  ['magura', 'মাগুরা', 23.4855, 89.4198],
  ['meherpur', 'মেহেরপুর', 23.7622, 88.6318],
  ['narail', 'নড়াইল', 23.1725, 89.5127],
  ['satkhira', 'সাতক্ষীরা', 22.7185, 89.0705],
  // Barishal division
  ['barishal', 'বরিশাল', 22.701, 90.3535],
  ['barguna', 'বরগুনা', 22.1596, 90.1266],
  ['bhola', 'ভোলা', 22.6859, 90.6482],
  ['jhalokati', 'ঝালকাঠি', 22.6406, 90.1987],
  ['patuakhali', 'পটুয়াখালী', 22.3596, 90.3299],
  ['pirojpur', 'পিরোজপুর', 22.5841, 89.972],
  // Sylhet division
  ['sylhet', 'সিলেট', 24.8949, 91.8687],
  ['habiganj', 'হবিগঞ্জ', 24.3745, 91.4155],
  ['moulvibazar', 'মৌলভীবাজার', 24.4829, 91.7774],
  ['sunamganj', 'সুনামগঞ্জ', 25.0658, 91.395],
  // Rangpur division
  ['rangpur', 'রংপুর', 25.7439, 89.2752],
  ['dinajpur', 'দিনাজপুর', 25.6217, 88.6354],
  ['gaibandha', 'গাইবান্ধা', 25.3288, 89.5286],
  ['kurigram', 'কুড়িগ্রাম', 25.8072, 89.6295],
  ['lalmonirhat', 'লালমনিরহাট', 25.9923, 89.2847],
  ['nilphamari', 'নীলফামারী', 25.931, 88.856],
  ['panchagarh', 'পঞ্চগড়', 26.3411, 88.5542],
  ['thakurgaon', 'ঠাকুরগাঁও', 26.0337, 88.4616],
  // Mymensingh division
  ['mymensingh', 'ময়মনসিংহ', 24.7471, 90.4203],
  ['jamalpur', 'জামালপুর', 24.9375, 89.9372],
  ['netrokona', 'নেত্রকোণা', 24.8709, 90.7279],
  ['sherpur', 'শেরপুর', 25.0205, 90.0153],
];

const COORDS = new Map<string, { lat: number; lon: number }>();
const DISTRICT_NAMES = new Map<string, string>();
for (const [en, bn, lat, lon] of DISTRICTS) {
  COORDS.set(en, { lat, lon });
  COORDS.set(bn, { lat, lon });
  DISTRICT_NAMES.set(en, bn);
}

const CONDITION_BN: Record<string, string> = {
  Clear: 'পরিষ্কার আকাশ',
  Clouds: 'মেঘলা',
  Rain: 'বৃষ্টি',
  Drizzle: 'গুঁড়ি গুঁড়ি বৃষ্টি',
  Thunderstorm: 'বজ্রসহ বৃষ্টি',
  Mist: 'কুয়াশা',
  Fog: 'কুয়াশা',
  Haze: 'ধোঁয়াশা',
  Dust: 'ধুলাবালি',
  Squall: 'ঝড়ো হাওয়া',
  Tornado: 'টর্নেডো',
  Snow: 'তুষার',
};

interface CacheEntry {
  at: number;
  payload: WeatherReportPayload;
}

const cache = new Map<string, CacheEntry>();

export function districtCoordinates(district: string): { lat: number; lon: number } | null {
  return COORDS.get(district.trim().toLowerCase()) ?? null;
}

/** English keys, in division order — the shape `/meta/districts` used before it returned labels. */
export function knownDistricts(): string[] {
  return DISTRICTS.map(([en]) => en);
}

/** Bangla labels in the same order, which is what the pickers display. */
export function districtLabels(): string[] {
  return DISTRICTS.map(([, bn]) => bn);
}

function conditionBn(main: string | undefined): string {
  if (!main) return 'অজানা';
  return CONDITION_BN[main] ?? main;
}

function iconFor(main: string | undefined): string {
  const key = (main ?? '').toLowerCase();
  if (key === 'clear') return 'sunny';
  if (key === 'rain' || key === 'drizzle') return 'rain';
  if (key === 'thunderstorm') return 'storm';
  if (key === 'mist' || key === 'fog' || key === 'haze') return 'fog';
  return 'cloudy';
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

/**
 * Derives farmer-facing advisories from the forecast instead of claiming to
 * relay official warnings. OpenWeatherMap's free tier has no alert feed, and
 * presenting our own inference as a government warning would be dishonest.
 */
function deriveAlerts(forecast: WeatherDayPayload[]): WeatherAlertPayload[] {
  const alerts: WeatherAlertPayload[] = [];
  const now = new Date().toISOString();
  const wetDay = forecast.find((day) => day.rain_mm >= 50);
  if (wetDay) {
    alerts.push({
      id: `heavy_rain_${wetDay.date}`,
      type: 'heavy_rain',
      message_bn: `${wetDay.date} তারিখে ভারী বৃষ্টির সম্ভাবনা (${Math.round(
        wetDay.rain_mm,
      )} মিমি)। সেচ বন্ধ রাখুন ও নিচু জমির পানি নিষ্কাশনের ব্যবস্থা করুন।`,
      created_at: now,
    });
  }
  const hotDay = forecast.find((day) => day.max_c >= 36);
  if (hotDay) {
    alerts.push({
      id: `heat_${hotDay.date}`,
      type: 'heat',
      message_bn: `${hotDay.date} তারিখে তাপমাত্রা ${Math.round(
        hotDay.max_c,
      )} ডিগ্রি পর্যন্ত উঠতে পারে। দুপুরে স্প্রে করবেন না।`,
      created_at: now,
    });
  }
  return alerts;
}

/**
 * Deadline for one weather provider request, body included.
 *
 * `fetch` has no deadline of its own: undici's defaults are 300 seconds for the
 * headers and another 300 for the body, so a provider that accepts the
 * connection and then goes quiet holds the caller open for minutes. Crop advice
 * awaits this call before ranking, and its weather-free fallback only runs once
 * the call settles — so without a bound the farmer waits past the client's own
 * timeout and gets an error instead of soil-based advice.
 *
 * Eight seconds is comfortably longer than the provider's normal response and
 * short enough that the fallback still arrives inside a request.
 */
const WEATHER_REQUEST_TIMEOUT_MS = 8_000;

async function getJson(url: string): Promise<Record<string, unknown>> {
  // The signal aborts the body read too, so `response.json()` below is bounded
  // by the same deadline as the connection.
  const response = await fetch(url, {
    signal: AbortSignal.timeout(WEATHER_REQUEST_TIMEOUT_MS),
  });
  if (response.status === 401) {
    throw new AppError(
      503,
      'weather_credentials_invalid',
      'Weather provider rejected the API key',
      undefined,
      'আবহাওয়ার তথ্য পাওয়া যাচ্ছে না।',
    );
  }
  if (!response.ok) {
    throw new AppError(
      502,
      'weather_upstream_error',
      `Weather provider returned ${response.status}`,
      undefined,
      'আবহাওয়ার তথ্য পাওয়া যাচ্ছে না।',
    );
  }
  return (await response.json()) as Record<string, unknown>;
}

export async function fetchWeather(district: string, ttlMinutes: number): Promise<WeatherReportPayload> {
  const coords = districtCoordinates(district);
  if (!coords) {
    throw new AppError(
      404,
      'district_unsupported',
      `No coordinates for district ${district}`,
      undefined,
      'এই জেলার আবহাওয়ার তথ্য এখনো যুক্ত হয়নি।',
    );
  }

  const apiKey = process.env.WEATHER_API_KEY?.trim();
  if (!apiKey) {
    throw new AppError(
      503,
      'weather_unavailable',
      'WEATHER_API_KEY is not configured',
      undefined,
      'আবহাওয়ার সেবা চালু করা হয়নি।',
    );
  }

  const cacheKey = district.trim().toLowerCase();
  const cached = cache.get(cacheKey);
  const ttlMs = Math.max(1, ttlMinutes) * 60 * 1000;
  if (cached && Date.now() - cached.at < ttlMs) {
    return { ...cached.payload, is_live: false };
  }

  const base = 'https://api.openweathermap.org/data/2.5';
  const query = `lat=${coords.lat}&lon=${coords.lon}&units=metric&appid=${apiKey}`;

  const [current, forecastRaw] = await Promise.all([
    getJson(`${base}/weather?${query}`),
    getJson(`${base}/forecast?${query}`),
  ]);

  const main = (current.main ?? {}) as Record<string, number>;
  const wind = (current.wind ?? {}) as Record<string, number>;
  const weather = Array.isArray(current.weather)
    ? ((current.weather[0] ?? {}) as Record<string, string>)
    : {};

  const buckets = new Map<
    string,
    { min: number; max: number; rain: number; main: string; count: number }
  >();

  const list = Array.isArray(forecastRaw.list) ? forecastRaw.list : [];
  for (const entry of list) {
    const row = entry as Record<string, unknown>;
    const time = typeof row.dt_txt === 'string' ? row.dt_txt : '';
    const date = time.slice(0, 10);
    if (!date) continue;
    const rowMain = (row.main ?? {}) as Record<string, number>;
    const rowRain = (row.rain ?? {}) as Record<string, number>;
    const rowWeather = Array.isArray(row.weather)
      ? ((row.weather[0] ?? {}) as Record<string, string>)
      : {};
    const temp = Number(rowMain.temp ?? 0);
    const rain = Number((rowRain as Record<string, number>)['3h'] ?? 0);

    const existing = buckets.get(date);
    if (!existing) {
      buckets.set(date, {
        min: temp,
        max: temp,
        rain,
        main: rowWeather.main ?? 'Clouds',
        count: 1,
      });
    } else {
      existing.min = Math.min(existing.min, temp);
      existing.max = Math.max(existing.max, temp);
      existing.rain += rain;
      existing.count += 1;
    }
  }

  const forecast: WeatherDayPayload[] = Array.from(buckets.entries())
    .slice(0, 6)
    .map(([date, bucket]) => ({
      date: `${date}T00:00:00.000Z`,
      min_c: round1(bucket.min),
      max_c: round1(bucket.max),
      condition: conditionBn(bucket.main),
      rain_mm: round1(bucket.rain),
      icon: iconFor(bucket.main),
    }));

  const payload: WeatherReportPayload = {
    district,
    current: {
      temp_c: round1(Number(main.temp ?? 0)),
      condition: conditionBn(weather.main),
      humidity: Math.round(Number(main.humidity ?? 0)),
      wind_kph: round1(Number(wind.speed ?? 0) * 3.6),
      icon: iconFor(weather.main),
    },
    forecast,
    alerts: deriveAlerts(forecast),
    updated_at: new Date().toISOString(),
    is_live: true,
  };

  cache.set(cacheKey, { at: Date.now(), payload });
  return payload;
}
