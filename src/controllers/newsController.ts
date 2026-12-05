import { Request, Response } from 'express';
import prisma from '../config/db';
import { decodeBody, requestPinned, resolvePublicUrl, type UpstreamResponse } from '../lib/egress';
import { AppError } from '../lib/errors';
import { isVendorVerified } from '../lib/serializers';
import type { AuthRequest } from '../middleware/authMiddleware';
import { startNewsIngest } from '../services/newsIngest';
import { USER_AGENT } from '../services/newsScraper';

/** The enum values the app can render; anything else is a client mistake. */
const CATEGORIES = ['DISEASE', 'PEST', 'VIRUS', 'NUTRIENT_DEFICIENCY', 'WEATHER', 'MARKET', 'ADVISORY'] as const;
const SEVERITIES = ['LOW', 'MEDIUM', 'HIGH', 'URGENT'] as const;

function pickCategory(value: unknown): (typeof CATEGORIES)[number] {
  const candidate = typeof value === 'string' ? value.trim().toUpperCase().replace(/[-\s]/g, '_') : '';
  return (CATEGORIES as readonly string[]).includes(candidate)
    ? (candidate as (typeof CATEGORIES)[number])
    : 'DISEASE';
}

function pickSeverity(value: unknown): (typeof SEVERITIES)[number] {
  const candidate = typeof value === 'string' ? value.trim().toUpperCase() : '';
  return (SEVERITIES as readonly string[]).includes(candidate)
    ? (candidate as (typeof SEVERITIES)[number])
    : 'LOW';
}

/** Wire shape the Flutter `NewsItem.fromJson` already expects. */
function toWire(item: {
  id: string;
  titleBn: string;
  titleEn: string | null;
  summaryBn: string;
  summaryEn: string | null;
  symptomsBn: string | null;
  advisedActionBn: string | null;
  category: string;
  crop: string | null;
  severity: string;
  affectedDistricts: string[];
  sourceName: string;
  sourceUrl: string | null;
  verifiedBy: string | null;
  publishedAt: Date | null;
  imageUrls: string[];
  isUrgent: boolean;
}, isRead: boolean, isSaved = false) {
  return {
    id: item.id,
    title_bn: item.titleBn,
    title_en: item.titleEn,
    summary_bn: item.summaryBn,
    summary_en: item.summaryEn,
    symptoms_bn: item.symptomsBn,
    advised_action_bn: item.advisedActionBn,
    category: item.category.toLowerCase(),
    crop: item.crop,
    severity: item.severity.toLowerCase(),
    affected_districts: item.affectedDistricts,
    source: { name: item.sourceName, url: item.sourceUrl },
    verified_by: item.verifiedBy,
    published_at: (item.publishedAt ?? new Date()).toISOString(),
    images: item.imageUrls,
    is_urgent: item.isUrgent,
    read: isRead,
    saved: isSaved,
  };
}

/**
 * Published items only, newest first. Drafts and archived rows are filtered in
 * the query itself rather than in the client, so an unapproved item cannot leak
 * to a farmer through any code path.
 */
export const listNews = async (req: AuthRequest, res: Response): Promise<void> => {
  const page = Math.max(1, Number(req.query.page ?? 1) || 1);
  const limit = Math.min(50, Math.max(1, Number(req.query.limit ?? 20) || 20));
  const crop = typeof req.query.crop === 'string' ? req.query.crop : undefined;
  const requestedCategory =
    typeof req.query.category === 'string' ? req.query.category.trim().toUpperCase().replace(/[-\s]/g, '_') : '';
  const category = (CATEGORIES as readonly string[]).includes(requestedCategory)
    ? (requestedCategory as (typeof CATEGORIES)[number])
    : undefined;

  const where = {
    status: 'PUBLISHED' as const,
    // An admin takedown, not a status change: the row keeps its publication so
    // restoring it needs no second publish step.
    hidden: false,
    ...(crop ? { crop } : {}),
    ...(category ? { category } : {}),
  };

  const [items, total] = await Promise.all([
    prisma.newsItem.findMany({
      where,
      orderBy: [{ isUrgent: 'desc' }, { publishedAt: 'desc' }],
      skip: (page - 1) * limit,
      take: limit,
    }),
    prisma.newsItem.count({ where }),
  ]);

  const readIds = new Set<string>();
  const savedIds = new Set<string>();
  if (req.user?.id && items.length > 0) {
    const ids = items.map((i) => i.id);
    const [reads, saves] = await Promise.all([
      prisma.newsRead.findMany({
        where: { userId: req.user.id, newsId: { in: ids } },
        select: { newsId: true },
      }),
      prisma.newsSave.findMany({
        where: { userId: req.user.id, newsId: { in: ids } },
        select: { newsId: true },
      }),
    ]);
    for (const read of reads) readIds.add(read.newsId);
    for (const save of saves) savedIds.add(save.newsId);
  }

  res.status(200).json({
    success: true,
    page,
    total,
    items: items.map((item) => toWire(item, readIds.has(item.id), savedIds.has(item.id))),
  });
};

export const getNews = async (req: AuthRequest, res: Response): Promise<void> => {
  const item = await prisma.newsItem.findUnique({ where: { id: String(req.params.id) } });
  if (!item || item.status !== 'PUBLISHED' || item.hidden) {
    throw new AppError(404, 'not_found', 'News item not found', undefined, 'খবরটি পাওয়া যায়নি।');
  }

  const [read, save] = req.user?.id
    ? await Promise.all([
        prisma.newsRead.findUnique({
          where: { newsId_userId: { newsId: item.id, userId: req.user.id } },
        }),
        prisma.newsSave.findUnique({
          where: { newsId_userId: { newsId: item.id, userId: req.user.id } },
        }),
      ])
    : [null, null];

  res.status(200).json({
    success: true,
    item: toWire(item, Boolean(read), Boolean(save)),
  });
};

/** FR-46: idempotent read receipt. */
export const markNewsRead = async (req: AuthRequest, res: Response): Promise<void> => {
  const userId = req.user?.id;
  if (!userId) throw new AppError(401, 'unauthenticated', 'Authentication required');
  const newsId = String(req.params.id);

  const item = await prisma.newsItem.findUnique({ where: { id: newsId }, select: { id: true } });
  if (!item) {
    throw new AppError(404, 'not_found', 'News item not found', undefined, 'খবরটি পাওয়া যায়নি।');
  }

  await prisma.newsRead.upsert({
    where: { newsId_userId: { newsId, userId } },
    create: { newsId, userId },
    update: {},
  });

  res.status(204).send();
};

/**
 * GET /news/:id/image/:index — the publisher's picture, relayed through us.
 *
 * Not a hotlink, for two reasons: the app also runs on Flutter web, where an
 * image without CORS headers cannot be decoded at all, and several publishers
 * only answer a browser-shaped request. Only an image this item already stores
 * can be fetched, so the client cannot turn this route into an open proxy.
 */
export const getNewsImage = async (req: AuthRequest, res: Response): Promise<void> => {
  const index = Number(req.params.index);
  const item = await prisma.newsItem.findUnique({
    where: { id: String(req.params.id) },
    select: { imageUrls: true, status: true, hidden: true },
  });
  // Draft, archived and taken-down rows keep their pictures on the same public
  // path, so the gate is here rather than in the router.
  if (
    !item ||
    item.status !== 'PUBLISHED' ||
    item.hidden ||
    !Number.isInteger(index) ||
    index < 0 ||
    index >= item.imageUrls.length
  ) {
    throw new AppError(404, 'not_found', 'News image not found');
  }

  const MAX_BYTES = 5 * 1024 * 1024;
  const MAX_REDIRECTS = 3;

  // The destination is an og:image scraped from a publisher page, so it is not
  // ours. Every hop goes through the egress policy, and the socket is pinned to
  // the address that policy approved — `fetch` would resolve the name again and
  // a DNS answer that changed in between would reach a blocked address.
  let target = item.imageUrls[index];
  let upstream: UpstreamResponse | null = null;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    let resolved;
    try {
      resolved = await resolvePublicUrl(target);
    } catch {
      // A destination outside the policy is treated as an unavailable picture:
      // the reader sees no image, and the API never touches the address.
      throw new AppError(404, 'not_found', 'News image unavailable');
    }

    let response: UpstreamResponse;
    try {
      response = await requestPinned(resolved, {
        headers: {
          'User-Agent': USER_AGENT,
          Accept: 'image/avif,image/webp,image/png,image/jpeg,image/*;q=0.8',
          // Ask for the bytes as they are; `node:http` will not decode for us.
          'Accept-Encoding': 'identity',
        },
        timeoutMs: 8_000,
      });
    } catch {
      throw new AppError(502, 'upstream_unreachable', 'Image source unreachable');
    }

    const location = response.headers.location;
    if (response.status >= 300 && response.status < 400 && location) {
      // Following a redirect without draining the body leaves the publisher's
      // response streaming into a connection nobody reads.
      response.stream.destroy();
      target = new URL(location, resolved.url).toString();
      continue;
    }

    upstream = response;
    break;
  }

  if (!upstream) {
    throw new AppError(502, 'upstream_unreachable', 'Image source redirected too many times');
  }

  const contentType = String(upstream.headers['content-type'] ?? '');
  // Some publishers answer a challenge page with 200 and text/html. Treating
  // that as "no picture" keeps a bot wall out of the article layout.
  if (upstream.status < 200 || upstream.status >= 300 || !contentType.startsWith('image/')) {
    upstream.stream.destroy();
    throw new AppError(404, 'not_found', 'News image unavailable');
  }

  // A compressed length says nothing about the decoded size, so the pre-check
  // only applies when the body arrives as-is.
  const encoded = Boolean(upstream.headers['content-encoding']);
  const declared = Number(upstream.headers['content-length'] ?? 0);
  if (!encoded && declared > MAX_BYTES) {
    // Refuse without downloading the thing we just refused.
    upstream.stream.destroy();
    throw new AppError(413, 'too_large', 'News image is too large');
  }

  // `identity` was requested, but a publisher may compress anyway. Decoding
  // here keeps gzip bytes from being relayed as an image.
  const body = decodeBody(upstream.stream, upstream.headers['content-encoding']);

  // Read with a ceiling rather than buffering, so a publisher serving an endless
  // response cannot exhaust memory before the limit is applied.
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for await (const chunk of body) {
      const buffer = chunk as Buffer;
      // Counted after decoding, so a small compressed body that expands is
      // still capped.
      total += buffer.byteLength;
      if (total > MAX_BYTES) {
        body.destroy();
        upstream.stream.destroy();
        throw new AppError(413, 'too_large', 'News image is too large');
      }
      chunks.push(buffer);
    }
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError(502, 'upstream_unreachable', 'Image source unreachable');
  }

  res.setHeader('Content-Type', contentType);
  // An hour rather than a day: the handler already refuses an archived item, but
  // a cached copy would keep its picture public for the whole TTL.
  res.setHeader('Cache-Control', 'public, max-age=3600');
  res.status(200).send(Buffer.concat(chunks));
};

/**
 * POST /news/:id/save — an idempotent bookmark.
 *
 * The save lives on the account rather than the device, so an item kept on one
 * phone is still there after signing in on another.
 */
export const saveNews = async (req: AuthRequest, res: Response): Promise<void> => {
  const userId = req.user?.id;
  if (!userId) throw new AppError(401, 'unauthenticated', 'Authentication required');
  const newsId = String(req.params.id);

  const item = await prisma.newsItem.findUnique({
    where: { id: newsId },
    select: { status: true, hidden: true },
  });
  // The item may have been archived or taken down after the farmer opened it.
  // Refusing is clearer than a saved row that no longer has a page behind it.
  if (!item || item.status !== 'PUBLISHED' || item.hidden) {
    throw new AppError(404, 'not_found', 'News item not found', undefined, 'খবরটি পাওয়া যায়নি।');
  }

  await prisma.newsSave.upsert({
    where: { newsId_userId: { newsId, userId } },
    create: { newsId, userId },
    // Saving an already-saved item must not push it back to the top of the list.
    update: {},
  });

  res.status(204).send();
};

/** DELETE /news/:id/save — idempotent, and silent for an item never saved. */
export const unsaveNews = async (req: AuthRequest, res: Response): Promise<void> => {
  const userId = req.user?.id;
  if (!userId) throw new AppError(401, 'unauthenticated', 'Authentication required');

  await prisma.newsSave.deleteMany({ where: { newsId: String(req.params.id), userId } });

  res.status(204).send();
};

/** GET /news/saved — the farmer's bookmarks, most recently saved first. */
export const listSavedNews = async (req: AuthRequest, res: Response): Promise<void> => {
  const userId = req.user?.id;
  if (!userId) throw new AppError(401, 'unauthenticated', 'Authentication required');

  const page = Math.max(1, Number(req.query.page ?? 1) || 1);
  const limit = Math.min(50, Math.max(1, Number(req.query.limit ?? 20) || 20));
  // Filtered through the relation, so an item archived after it was saved drops
  // out of the list instead of opening a page that 404s.
  const where = {
    userId,
    news: { status: 'PUBLISHED' as const, hidden: false },
  };

  const [saves, total] = await Promise.all([
    prisma.newsSave.findMany({
      where,
      orderBy: { savedAt: 'desc' },
      skip: (page - 1) * limit,
      take: limit,
      include: { news: true },
    }),
    prisma.newsSave.count({ where }),
  ]);

  const ids = saves.map((save) => save.newsId);
  const reads = ids.length
    ? await prisma.newsRead.findMany({
        where: { userId, newsId: { in: ids } },
        select: { newsId: true },
      })
    : [];
  const readIds = new Set(reads.map((read) => read.newsId));

  res.status(200).json({
    success: true,
    page,
    total,
    items: saves.map((save) => toWire(save.news, readIds.has(save.newsId), true)),
  });
};

/**
 * Products shown under a disease item (FR-49).
 *
 * These are the in-stock catalogue entries, not a claim that a product treats
 * this specific disease — the corpus does not model that link, and inventing it
 * would be a safety problem.
 */
export const getNewsProducts = async (req: Request, res: Response): Promise<void> => {
  const item = await prisma.newsItem.findUnique({
    where: { id: String(req.params.id) },
    select: { crop: true, category: true },
  });
  if (!item) {
    throw new AppError(404, 'not_found', 'News item not found', undefined, 'খবরটি পাওয়া যায়নি।');
  }

  const products = await prisma.product.findMany({
    where: {
      stockLevel: { gt: 0 },
      ...(item.category === 'PEST' || item.category === 'DISEASE'
        ? { category: { in: ['Pesticide', 'Fungicide'] } }
        : {}),
    },
    include: { vendor: { include: { user: { select: { name: true } } } } },
    orderBy: { rating: 'desc' },
    take: 6,
  });

  res.status(200).json({
    success: true,
    products: products.map((product) => ({
      id: product.id,
      name: product.name,
      category: product.category,
      price: Math.round(product.price),
      stock: product.stockLevel,
      in_stock: product.stockLevel > 0,
      description: product.description,
      image_url: product.imageUrl,
      vendor: {
        id: product.vendorId,
        shop_name: product.vendor?.shopName ?? '',
        verified: isVendorVerified(product.vendor?.verificationStatus),
        rating: product.rating,
      },
    })),
  });
};

/** Expert/admin authoring. Always creates a DRAFT unless publish is explicit. */
export const createNews = async (req: AuthRequest, res: Response): Promise<void> => {
  const userId = req.user?.id;
  if (!userId) throw new AppError(401, 'unauthenticated', 'Authentication required');

  const body = req.body as Record<string, unknown>;
  const titleBn = typeof body.title_bn === 'string' ? body.title_bn.trim() : '';
  const summaryBn = typeof body.summary_bn === 'string' ? body.summary_bn.trim() : '';
  if (titleBn.length < 3 || summaryBn.length < 10) {
    throw new AppError(
      400,
      'validation_error',
      'title_bn and summary_bn are required',
      undefined,
      'শিরোনাম ও সারসংক্ষেপ লিখুন।',
    );
  }

  const publish = body.publish === true;
  const category = pickCategory(body.category);
  const severity = pickSeverity(body.severity);

  const item = await prisma.newsItem.create({
    data: {
      titleBn,
      titleEn: typeof body.title_en === 'string' ? body.title_en : null,
      summaryBn,
      summaryEn: typeof body.summary_en === 'string' ? body.summary_en : null,
      symptomsBn: typeof body.symptoms_bn === 'string' ? body.symptoms_bn : null,
      advisedActionBn: typeof body.advised_action_bn === 'string' ? body.advised_action_bn : null,
      category,
      severity,
      crop: typeof body.crop === 'string' && body.crop ? body.crop : null,
      sourceName: typeof body.source === 'string' && body.source ? body.source : 'AgriSense',
      sourceUrl: typeof body.source_url === 'string' ? body.source_url : null,
      verifiedBy: typeof body.verified_by === 'string' ? body.verified_by : null,
      isUrgent: body.is_urgent === true,
      status: publish ? 'PUBLISHED' : 'DRAFT',
      publishedAt: publish ? new Date() : null,
      authorId: userId,
    },
  });

  res.status(201).json({ success: true, item: toWire(item, false) });
};

/**
 * Starts a pull of the configured feeds and returns without waiting.
 *
 * The scraper is throttled on purpose, so a full run can take half a minute and
 * would sit close to an HTTP timeout. The work is idempotent and logged, so the
 * admin is told it started (202) rather than being made to hold the request
 * open. A strong agriculture term in the title still publishes immediately;
 * everything else lands in the draft queue for a human.
 */
export const ingestNews = async (_req: AuthRequest, res: Response): Promise<void> => {
  const started = startNewsIngest('manual');
  res.status(202).json({
    success: true,
    status: started ? 'started' : 'already_running',
  });
};

/**
 * Escapes what would break the document, and drops what XML 1.0 cannot carry
 * at all.
 *
 * XML 1.0 has no representation for most C0 control characters, and one of them
 * in one summary makes the entire feed malformed — every subscriber loses the
 * feed, not just that item. Unpaired surrogates are equally unwritable.
 */
function xmlText(value: string): string {
  return value
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, '')
    .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/g, '')
    .replace(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * GET /news/feed.xml — the published stories as a real RSS 2.0 feed.
 *
 * Krishi Barta publishes no feed of its own, so the only way to read it is a
 * crawl. That crawl is throttled and runs once a day, which is fine for this
 * app but useless to anything else that speaks RSS. This endpoint serves what
 * the crawl already stored, agriculture-only and already gated, so the same
 * stories are available to a feed reader without a second request to the
 * publisher.
 *
 * Public on purpose, like the image route: a feed reader cannot attach a bearer
 * token. It only exposes items that are published and not taken down.
 */
export const newsFeed = async (_req: Request, res: Response): Promise<void> => {
  const items = await prisma.newsItem.findMany({
    where: { status: 'PUBLISHED', hidden: false },
    orderBy: { publishedAt: 'desc' },
    take: 40,
  });

  const entries = items
    .map((item) => {
      const link = item.sourceUrl ?? '';
      const image = item.imageUrls.find((url) => /^https?:\/\//i.test(url));
      const published = (item.publishedAt ?? new Date(0)).toUTCString();
      return [
        '    <item>',
        `      <title>${xmlText(item.titleBn)}</title>`,
        `      <description>${xmlText(item.summaryBn)}</description>`,
        link ? `      <link>${xmlText(link)}</link>` : '',
        `      <guid isPermaLink="false">${xmlText(item.id)}</guid>`,
        `      <pubDate>${published}</pubDate>`,
        `      <category>${xmlText(item.category)}</category>`,
        image
          ? `      <enclosure url="${xmlText(image)}" type="image/jpeg" length="0" />`
          : '',
        '    </item>',
      ]
        .filter(Boolean)
        .join('\n');
    })
    .join('\n');

  const xml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<rss version="2.0">',
    '  <channel>',
    '    <title>AgriSense কৃষি বার্তা</title>',
    '    <link>/news</link>',
    '    <description>কৃষি ও কৃষকের জন্য বাছাই করা সংবাদ</description>',
    '    <language>bn</language>',
    `    <lastBuildDate>${new Date().toUTCString()}</lastBuildDate>`,
    entries,
    '  </channel>',
    '</rss>',
    '',
  ]
    .filter(Boolean)
    .join('\n');

  res.set('Content-Type', 'application/rss+xml; charset=utf-8');
  res.set('Cache-Control', 'public, max-age=900');
  res.status(200).send(xml);
};
