import crypto from 'crypto';
import { Request, Response } from 'express';
import prisma from '../config/db';
import { canonicalProductCategory } from '../lib/productCategory';
import { AppError } from '../lib/errors';
import { isVendorVerified } from '../lib/serializers';
import type { AuthRequest } from '../middleware/authMiddleware';

/**
 * Haat_Bazar catalogue.
 *
 * The wire shape is snake_case because `Product.fromJson` in the app parses
 * exactly those keys; the previous camelCase payload (`stockLevel`, `vendorName`)
 * silently produced empty products on the device.
 */

type ProductWithVendor = {
  id: string;
  name: string;
  category: string;
  description: string | null;
  price: number;
  stockLevel: number;
  rating: number;
  imageUrl: string | null;
  vendorId: string;
  vendor?: {
    shopName?: string;
    verificationStatus?: string;
    rating?: number;
    user?: { name: string } | null;
  } | null;
};

export function toWireProduct(product: ProductWithVendor) {
  return {
    id: product.id,
    name: product.name,
    name_bn: null,
    category: product.category,
    price: Math.round(product.price),
    stock: product.stockLevel,
    in_stock: product.stockLevel > 0,
    description: product.description,
    image_url: product.imageUrl,
    active_ingredient: null,
    target_diseases: [] as string[],
    vendor: {
      id: product.vendorId,
      shop_name: product.vendor?.shopName ?? product.vendor?.user?.name ?? '',
      verified: isVendorVerified(product.vendor?.verificationStatus),
      rating: product.vendor?.rating ?? product.rating,
    },
  };
}

const vendorInclude = {
  vendor: { include: { user: { select: { name: true } } } },
} as const;

/** Seeds a demo catalogue once, owned by a vendor account that cannot sign in. */
const seedProducts = async (): Promise<void> => {
  const count = await prisma.product.count();
  if (count > 0) return;

  let vendor = await prisma.vendor.findFirst();
  if (!vendor) {
    let vendorUser = await prisma.user.findUnique({ where: { mobileNumber: 'system-vendor' } });
    if (!vendorUser) {
      vendorUser = await prisma.user.create({
        data: {
          name: 'AgriSense Market',
          mobileNumber: 'system-vendor',
          // Not a valid argon2 hash: this account owns the seeded catalogue and
          // is deliberately impossible to sign in to.
          passwordHash: crypto.randomBytes(48).toString('hex'),
          role: 'VENDOR',
          location: 'ঢাকা',
        },
      });
    }
    vendor = await prisma.vendor.create({
      data: {
        userId: vendorUser.id,
        shopName: 'AgriSense Official Store',
        verificationStatus: 'ACTIVE',
      },
    });
  }

  const products = [
    { name: 'বোরো ধানের বীজ (Boro Rice Seeds)', category: 'Seeds', price: 450, stockLevel: 120, rating: 4.5, description: 'উচ্চ ফলনশীল বোরো ধানের বীজ, প্রতি কেজি' },
    { name: 'ইউরিয়া সার (Urea Fertilizer)', category: 'Fertilizer', price: 1200, stockLevel: 50, rating: 4.8, description: 'সরকারি মূল্যে ইউরিয়া সার, প্রতি বস্তা' },
    { name: 'কীটনাশক স্প্রে (Pest Spray 500ml)', category: 'Pesticide', price: 600, stockLevel: 32, rating: 4.2, description: 'ফসলের পোকামাকড় দমনে কার্যকর' },
    { name: 'আমন ধানের বীজ (Aman Rice Seeds)', category: 'Seeds', price: 400, stockLevel: 85, rating: 4.0, description: 'বর্ষা মৌসুমের জন্য উপযুক্ত' },
    { name: 'DAP সার (DAP Fertilizer)', category: 'Fertilizer', price: 1500, stockLevel: 40, rating: 4.6, description: 'ফসফেট সমৃদ্ধ সার' },
    { name: 'হাত কোদাল (Hand Hoe)', category: 'Tools', price: 350, stockLevel: 25, rating: 4.3, description: 'মাটি আলগা করার জন্য উন্নত মানের কোদাল' },
    { name: 'সরিষার বীজ (Mustard Seeds)', category: 'Seeds', price: 300, stockLevel: 60, rating: 4.1, description: 'রবি মৌসুমের সরিষা বীজ' },
    { name: 'ছত্রাকনাশক (Fungicide)', category: 'Fungicide', price: 750, stockLevel: 18, rating: 4.4, description: 'ফসলের ছত্রাক রোগ দমনে কার্যকর' },
  ];

  for (const product of products) {
    await prisma.product.create({ data: { ...product, vendorId: vendor.id } });
  }
  console.log('[SEED] Products seeded successfully');
};

export const getAllProducts = async (req: Request, res: Response): Promise<void> => {
  await seedProducts();

  const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';
  const text = typeof req.query.text === 'string' ? req.query.text.trim() : search;
  const category = typeof req.query.category === 'string' ? req.query.category : '';
  const priceMin = Number(req.query.price_min ?? NaN);
  const priceMax = Number(req.query.price_max ?? NaN);
  const inStockOnly = req.query.in_stock === 'true' || req.query.in_stock === '1';
  const page = Math.max(1, Number(req.query.page ?? 1) || 1);
  const limit = Math.min(50, Math.max(1, Number(req.query.limit ?? 20) || 20));

  // `category` arrives as a canonical key from the app, but older rows store
  // `Seeds` / `Tools` / `Fertilizer`. Matching the key exactly hid every one of
  // those products from the filter, so the key is resolved to the stored
  // spellings that share it.
  let categoryFilter: string[] | null = null;
  if (category && category !== 'All') {
    const canonical = canonicalProductCategory(category);
    const stored = await prisma.product.findMany({
      distinct: ['category'],
      select: { category: true },
    });
    categoryFilter = stored
      .map((row) => row.category)
      .filter((raw) => canonicalProductCategory(raw) === canonical);
    if (categoryFilter.length === 0) categoryFilter = [canonical];
  }

  const where = {
    // A listing an admin took down is not on the shelf. It stays in the database
    // so past orders still resolve and the takedown is reversible.
    hidden: false,
    ...(categoryFilter ? { category: { in: categoryFilter } } : {}),
    ...(text ? { name: { contains: text, mode: 'insensitive' as const } } : {}),
    ...(Number.isFinite(priceMin) || Number.isFinite(priceMax)
      ? {
          price: {
            ...(Number.isFinite(priceMin) ? { gte: priceMin } : {}),
            ...(Number.isFinite(priceMax) ? { lte: priceMax } : {}),
          },
        }
      : {}),
    ...(inStockOnly ? { stockLevel: { gt: 0 } } : {}),
  };

  const [products, total] = await Promise.all([
    prisma.product.findMany({
      where,
      include: vendorInclude,
      orderBy: { createdAt: 'desc' },
      skip: (page - 1) * limit,
      take: limit,
    }),
    prisma.product.count({ where }),
  ]);

  res.status(200).json({
    success: true,
    products: products.map(toWireProduct),
    pagination: { page, limit, total },
  });
};

export const getProductCategories = async (_req: Request, res: Response): Promise<void> => {
  await seedProducts();
  const rows = await prisma.product.findMany({
    distinct: ['category'],
    select: { category: true },
    orderBy: { category: 'asc' },
  });
  // Deduplicated after canonicalisation: `fertilizer` and `Fertilizer` are one
  // category, and the app showed two chips with the same Bangla label.
  const categories = [...new Set(rows.map((row) => canonicalProductCategory(row.category)))].sort();
  res.status(200).json({ success: true, categories });
};

export const getProductById = async (req: Request, res: Response): Promise<void> => {
  const product = await prisma.product.findUnique({
    where: { id: String(req.params.id) },
    include: vendorInclude,
  });
  if (!product || product.hidden) {
    throw new AppError(404, 'not_found', 'Product not found', undefined, 'পণ্যটি পাওয়া যায়নি।');
  }
  res.status(200).json({ success: true, product: toWireProduct(product) });
};

interface DiagnosisTreatmentMeta {
  disease_id?: string | null;
  sources?: string[];
  active_ingredients?: string[];
  is_grounded_rag?: boolean;
  is_healthy?: boolean;
}

function parseDiagnosisMeta(raw: string): DiagnosisTreatmentMeta {
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as DiagnosisTreatmentMeta)
      : {};
  } catch {
    return {};
  }
}

/** Extracts searchable generic ingredient tokens, stripping parenthetical brand aliases. */
function ingredientSearchTerms(ingredients: string[]): string[] {
  const terms: string[] = [];

  // "Trifloxystrobin + Tebuconazole" is two products' worth of label text, and
  // "Sulphur 80%" never appears verbatim in a product name. Split on the joiners
  // and drop the concentration before matching.
  const splitTerms = (value: string): string[] =>
    value
      .split(/[+,/]/)
      .map((part) =>
        part
          .replace(/\d+(?:\.\d+)?\s*%/g, '')
          .replace(/\s+/g, ' ')
          .trim()
          .toLowerCase(),
      )
      .filter((part) => part.length >= 3);

  for (const item of ingredients) {
    const cleaned = item.trim();
    if (!cleaned) continue;
    const base = cleaned.replace(/\([^)]*\)/g, '').trim();
    terms.push(...splitTerms(base));
    const parenMatches = cleaned.match(/\(([^)]+)\)/g) ?? [];
    for (const group of parenMatches) {
      terms.push(...splitTerms(group.slice(1, -1)));
    }
  }
  return [...new Set(terms)];
}

/**
 * FR-16 products for a diagnosis.
 *
 * Uses the grounded protocol's `active_ingredients` when available to surface
 * matching crop-protection items with explicit provenance; otherwise falls back
 * to top-rated in-stock items and honestly marks them as general protection.
 */
export const getMatchedProducts = async (req: AuthRequest, res: Response): Promise<void> => {
  const userId = req.user?.id;
  if (!userId) throw new AppError(401, 'unauthenticated', 'Authentication required');

  const diagnosis = await prisma.diagnosis.findFirst({
    where: { id: String(req.params.diagnosisId), userId },
    select: { id: true, treatmentSteps: true },
  });
  if (!diagnosis) {
    throw new AppError(404, 'not_found', 'Diagnosis not found', undefined, 'রোগ নির্ণয়ের তথ্য পাওয়া যায়নি।');
  }

  const meta = parseDiagnosisMeta(diagnosis.treatmentSteps);
  const sources = Array.isArray(meta.sources)
    ? meta.sources.filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
    : [];
  const activeIngredients = Array.isArray(meta.active_ingredients)
    ? meta.active_ingredients.filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
    : [];
  const canMatchByIngredient = meta.is_grounded_rag === true && !meta.is_healthy && activeIngredients.length > 0;
  const searchTerms = canMatchByIngredient ? ingredientSearchTerms(activeIngredients) : [];

  const baseWhere = {
    stockLevel: { gt: 0 },
    // An admin takedown is a moderation decision, not a stock problem: a hidden
    // listing stays in the database for past orders, but recommending it sends
    // the farmer to a page that answers 404.
    hidden: false,
    category: { in: ['Pesticide', 'Fungicide', 'Fertilizer'] },
  };

  // Ingredient matches are searched across the whole eligible catalogue. Limiting
  // first and matching afterwards dropped the only matching product whenever 30
  // higher-rated unrelated items existed.
  const ingredientMatches = searchTerms.length
    ? await prisma.product.findMany({
        where: {
          ...baseWhere,
          OR: searchTerms.flatMap((term) => [
            { name: { contains: term, mode: 'insensitive' as const } },
            { description: { contains: term, mode: 'insensitive' as const } },
          ]),
        },
        include: vendorInclude,
        orderBy: { rating: 'desc' },
        take: 30,
      })
    : [];

  const fallbackCandidates = await prisma.product.findMany({
    where: ingredientMatches.length
      ? { ...baseWhere, id: { notIn: ingredientMatches.map((product) => product.id) } }
      : baseWhere,
    include: vendorInclude,
    orderBy: { rating: 'desc' },
    take: 30,
  });

  const matched: Array<{ product: (typeof fallbackCandidates)[number]; ingredient: string }> =
    ingredientMatches.map((product) => {
      const haystack = `${product.name} ${product.description ?? ''}`.toLowerCase();
      const hit = searchTerms.find((term) => haystack.includes(term)) ?? searchTerms[0];
      return { product, ingredient: hit };
    });
  const fallback: Array<(typeof fallbackCandidates)[number]> = fallbackCandidates;

  const selected = [
    ...matched.map((entry) => ({
      ...toWireProduct(entry.product),
      matched_by: 'active_ingredient' as const,
      matched_ingredient: entry.ingredient,
      match_reason_bn: `রোগের প্রোটোকলের সক্রিয় উপাদান (${entry.ingredient}) অনুযায়ী তালিকাভুক্ত — ব্যবহারের আগে কৃষি কর্মকর্তার পরামর্শ ও লেবেল যাচাই করুন।`,
    })),
    ...fallback.map((product) => ({
      ...toWireProduct(product),
      matched_by: 'general_protection' as const,
      matched_ingredient: null,
      match_reason_bn: 'কৃষি কর্মকর্তার পরামর্শ অনুযায়ী ব্যবহার করুন — এই তালিকা রোগভিত্তিক নয়।',
    })),
  ].slice(0, 6);

  res.status(200).json({
    success: true,
    provenance: {
      disease_id: meta.disease_id ?? null,
      sources,
      active_ingredients: activeIngredients,
    },
    data: selected,
  });
};
