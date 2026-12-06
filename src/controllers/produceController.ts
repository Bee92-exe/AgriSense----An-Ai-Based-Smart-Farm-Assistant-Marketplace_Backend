import { Response } from 'express';
import { AppError } from '../lib/errors';
import prisma from '../config/db';
import type { AuthRequest } from '../middleware/authMiddleware';
import { env } from '../config/env';
import {
  MAUND_KG,
  type AuctionWindow,
  RECENT_SALE_MS,
  auctionWindowForWire,
  closeAfterBid,
  dhakaClock,
  expiryFor,
  roundRate,
  sessionAt,
} from '../lib/auction';
import { avatarPublicUrl, deleteAvatarImage, uploadPublicImage } from '../services/storageService';
import { ensureBiddable } from '../services/produceAuction';
import { notify } from '../services/notifications';

/// One page of lots. The feed used to stop at this number with no indication
/// that more existed.
const LOTS_PER_PAGE = 100;

/// Sold lots stay in the live grid for a day, newest first. The cap keeps a
/// busy market from pushing the lots that are still open off the first page.
const RECENT_SOLD_LIMIT = 40;

/// One page of the closed-lot archive.
const HISTORY_PER_PAGE = 50;

/**
 * The produce market: farmers sell their harvest, vendors bid for it.
 *
 * The app's crop vocabulary is three crops (`CropType` on the device), so the
 * server refuses anything else rather than creating a lot no screen can name.
 * Quantity is sent and shown in maunds; kilograms are what is stored.
 */

const CROPS = ['rice', 'potato', 'tomato'] as const;
type Crop = (typeof CROPS)[number];

const MIN_MAUNDS = 0.25;
const MAX_MAUNDS = 5_000;
const MIN_RATE = 50;
const MAX_RATE = 500_000;

/**
 * The session in progress. Outside the six daily windows that is a closed
 * window, unless a developer has forced the auction open on a non-production
 * build to try the bidding path between them.
 */
function windowAt(now: Date): AuctionWindow {
  const window = sessionAt(now);
  if (window.open || env.NODE_ENV === 'production' || env.AUCTION_FORCE_OPEN !== '1') {
    return window;
  }
  return {
    open: true,
    startsAt: now,
    endsAt: new Date(now.getTime() + 60 * 60 * 1000),
    nextOpenAt: null,
  };
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function finite(value: unknown): number | null {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

type LotRow = Awaited<ReturnType<typeof findLot>>;

/// One Dhaka day of settlements, as `getSalesSummary`'s SQL returns it.
type DayTotalRow = { day: string; total: number; kg: number; count: number };

function findLot(id: string) {
  return prisma.cropLot.findUnique({
    where: { id },
    include: {
      farmer: { include: { user: { select: { name: true, mobileNumber: true } } } },
      _count: { select: { bids: true } },
      sale: { include: { vendor: { include: { user: { select: { name: true, mobileNumber: true } } } } } },
    },
  });
}

function lotWire(lot: NonNullable<LotRow>, viewer: { farmerId: string | null; vendorId: string | null }) {
  const liveBid = lot.currentBidPerMaund ?? null;
  // Contact details belong to the two people in the sale, not to everyone
  // scrolling the feed. A settled lot used to publish both numbers to any
  // signed-in vendor.
  const isSeller = viewer.farmerId != null && viewer.farmerId === lot.farmerId;
  const isBuyer = viewer.vendorId != null && lot.sale?.vendorId === viewer.vendorId;
  const shareContact = lot.sale != null && (isSeller || isBuyer);
  return {
    id: lot.id,
    crop: lot.crop,
    title: lot.title,
    description: lot.description,
    district: lot.district,
    quantity_maund: round2(lot.quantityKg / MAUND_KG),
    quantity_kg: round2(lot.quantityKg),
    asking_price_per_maund: roundRate(lot.askingPricePerMaund),
    image_url: avatarPublicUrl(lot.imageUrl),
    status: lot.status,
    expires_at: lot.expiresAt.toISOString(),
    created_at: lot.createdAt.toISOString(),
    current_bid_per_maund: liveBid == null ? null : roundRate(liveBid),
    bid_closes_at: lot.bidClosesAt ? lot.bidClosesAt.toISOString() : null,
    bids_count: lot._count.bids,
    farmer_name: lot.farmer.user.name,
    is_mine: viewer.farmerId != null && viewer.farmerId === lot.farmerId,
    winning: viewer.vendorId != null && lot.currentBidderId === viewer.vendorId,
    sold_price_per_maund: lot.soldPricePerMaund == null ? null : roundRate(lot.soldPricePerMaund),
    sold_at: lot.soldAt ? lot.soldAt.toISOString() : null,
    // Which shop won is between the farmer and that shop. A sold lot now sits
    // in the public grid for a day, so leaving this ungated published every
    // winning bidder to their competitors.
    buyer_name: shareContact ? lot.sale!.vendor.user.name : null,
    farmer_phone: shareContact ? lot.farmer.user.mobileNumber : null,
    buyer_phone: shareContact ? lot.sale!.vendor.user.mobileNumber : null,
  };
}

async function viewerProfiles(req: AuthRequest): Promise<{ farmerId: string | null; vendorId: string | null }> {
  const userId = req.user!.id;
  const [farmer, vendor] = await Promise.all([
    prisma.farmer.findUnique({ where: { userId }, select: { id: true } }),
    prisma.vendor.findUnique({ where: { userId }, select: { id: true } }),
  ]);
  return { farmerId: farmer?.id ?? null, vendorId: vendor?.id ?? null };
}

/** GET /api/produce/auction — the session, the open lots, then the day's sales. */
export async function getAuction(req: AuthRequest, res: Response): Promise<void> {
  const now = new Date();
  const window = windowAt(now);
  const viewer = await viewerProfiles(req);

  // Least time left first: the lot about to expire is the one a buyer should
  // decide on first. Newest breaks a tie, so a just-listed lot is not buried.
  // One extra row tells us whether another page exists, so the client is not
  // left believing a hundred lots is the whole market.
  const page = Math.max(1, Number(req.query.page ?? 1) || 1);
  const rows = await prisma.cropLot.findMany({
    where: { status: 'ACTIVE', expiresAt: { gt: now } },
    orderBy: [{ expiresAt: 'asc' }, { createdAt: 'desc' }],
    include: {
      farmer: { include: { user: { select: { name: true, mobileNumber: true } } } },
      _count: { select: { bids: true } },
      sale: { include: { vendor: { include: { user: { select: { name: true, mobileNumber: true } } } } } },
    },
    skip: (page - 1) * LOTS_PER_PAGE,
    take: LOTS_PER_PAGE + 1,
  });
  const hasMore = rows.length > LOTS_PER_PAGE;
  const lots = hasMore ? rows.slice(0, LOTS_PER_PAGE) : rows;

  // A lot that just sold is news, not clutter: it keeps its card at the bottom
  // of the grid for a day, showing the closing price instead of a bid button,
  // and only then becomes history. Read on the first page only — the client
  // pages the open lots, and repeating the sales on every page would duplicate
  // them.
  const sold =
    page === 1
      ? await prisma.cropLot.findMany({
          where: { status: 'SOLD', soldAt: { gte: new Date(now.getTime() - RECENT_SALE_MS) } },
          orderBy: { soldAt: 'desc' },
          take: RECENT_SOLD_LIMIT,
          include: {
            farmer: { include: { user: { select: { name: true, mobileNumber: true } } } },
            _count: { select: { bids: true } },
            sale: {
              include: { vendor: { include: { user: { select: { name: true, mobileNumber: true } } } } },
            },
          },
        })
      : [];

  res.json({
    success: true,
    server_time: now.toISOString(),
    auction: auctionWindowForWire(window),
    page,
    has_more: hasMore,
    // Open lots first, then the last day's sales underneath them. A lot can
    // settle between the two reads — it is in `lots` as `ACTIVE` and in `sold`
    // as `SOLD` — and the same card twice would give the grid a duplicate key.
    lots: [
      ...lots,
      ...sold.filter((lot) => !lots.some((open) => open.id === lot.id)),
    ].map((lot) => lotWire(lot, viewer)),
  });
}

/**
 * GET /api/produce/auction/history — lots that have left the live grid.
 *
 * Everything closed more than a day ago, plus every lot that expired or was
 * withdrawn (those never reach the live grid at all). Newest close first, so
 * the page opens on the most recent trade.
 */
export async function getAuctionHistory(req: AuthRequest, res: Response): Promise<void> {
  const now = new Date();
  const viewer = await viewerProfiles(req);
  // `Number('1.5')` is not a page and `Number('Infinity')` is not a skip; both
  // reached Prisma before. Whole, positive, and bounded.
  const requested = Number(req.query.page ?? 1);
  const page =
    Number.isInteger(requested) && requested > 0 ? Math.min(requested, 10_000) : 1;
  const cutoff = new Date(now.getTime() - RECENT_SALE_MS);

  const rows = await prisma.cropLot.findMany({
    where: {
      OR: [
        { status: 'EXPIRED' },
        { status: 'WITHDRAWN' },
        { status: 'SOLD', soldAt: { lte: cutoff } },
      ],
    },
    // `soldAt` is null for expired and withdrawn lots, which sorts them last
    // rather than letting a null lead the list.
    orderBy: [
      { soldAt: { sort: 'desc', nulls: 'last' } },
      { expiresAt: 'desc' },
    ],
    include: {
      farmer: { include: { user: { select: { name: true, mobileNumber: true } } } },
      _count: { select: { bids: true } },
      sale: { include: { vendor: { include: { user: { select: { name: true, mobileNumber: true } } } } } },
    },
    skip: (page - 1) * HISTORY_PER_PAGE,
    take: HISTORY_PER_PAGE + 1,
  });
  const hasMore = rows.length > HISTORY_PER_PAGE;
  const lots = hasMore ? rows.slice(0, HISTORY_PER_PAGE) : rows;

  res.json({
    success: true,
    page,
    has_more: hasMore,
    lots: lots.map((lot) => lotWire(lot, viewer)),
  });
}

/** GET /api/produce/lots — the farmer's own listings, whatever their status. */
export async function getMyLots(req: AuthRequest, res: Response): Promise<void> {
  const viewer = await viewerProfiles(req);
  if (!viewer.farmerId) {
    throw new AppError(403, 'forbidden', 'Only farmers can list crops');
  }

  const page = Math.max(1, Number(req.query.page ?? 1) || 1);
  const rows = await prisma.cropLot.findMany({
    where: { farmerId: viewer.farmerId },
    orderBy: [{ createdAt: 'desc' }],
    include: {
      farmer: { include: { user: { select: { name: true, mobileNumber: true } } } },
      _count: { select: { bids: true } },
      sale: { include: { vendor: { include: { user: { select: { name: true, mobileNumber: true } } } } } },
    },
    skip: (page - 1) * LOTS_PER_PAGE,
    take: LOTS_PER_PAGE + 1,
  });
  const hasMore = rows.length > LOTS_PER_PAGE;
  const lots = hasMore ? rows.slice(0, LOTS_PER_PAGE) : rows;

  res.json({
    success: true,
    auction: auctionWindowForWire(windowAt(new Date())),
    page,
    has_more: hasMore,
    lots: lots.map((lot) => lotWire(lot, viewer)),
  });
}

/** POST /api/produce/lots */
export async function createLot(req: AuthRequest, res: Response): Promise<void> {
  const farmer = await prisma.farmer.findUnique({ where: { userId: req.user!.id } });
  if (!farmer) {
    throw new AppError(403, 'forbidden', 'Only farmers can list crops', undefined, 'শুধু কৃষক তাঁর ফসল নিলামে দিতে পারেন।');
  }

  const crop = text(req.body?.crop).toLowerCase() as Crop;
  if (!CROPS.includes(crop)) {
    throw new AppError(400, 'validation_error', 'Unknown crop', undefined, 'ফসলের ধরন সঠিক নয়।');
  }

  const title = text(req.body?.title);
  if (title.length < 3 || title.length > 160) {
    throw new AppError(400, 'validation_error', 'Title must be 3–160 characters', undefined, 'ফসলের নাম ৩ থেকে ১৬০ অক্ষরের মধ্যে দিন।');
  }

  const maunds = finite(req.body?.quantity_maund);
  if (maunds == null || maunds < MIN_MAUNDS || maunds > MAX_MAUNDS) {
    throw new AppError(400, 'validation_error', 'Quantity must be in maunds', undefined, 'পরিমাণ মণে দিন (কমপক্ষে ০.২৫ মণ)।');
  }

  const rate = finite(req.body?.asking_price_per_maund);
  if (rate == null || rate < MIN_RATE || rate > MAX_RATE) {
    throw new AppError(400, 'validation_error', 'Asking price must be per maund', undefined, 'প্রতি মণের দাম সঠিকভাবে দিন।');
  }

  const district = text(req.body?.district);
  if (district.length < 2 || district.length > 120) {
    throw new AppError(400, 'validation_error', 'District is required', undefined, 'জেলা লিখুন।');
  }

  const description = text(req.body?.description);
  if (description.length > 800) {
    throw new AppError(400, 'validation_error', 'Description is too long', undefined, 'বিবরণ ৮০০ অক্ষরের বেশি হতে পারে না।');
  }

  const now = new Date();
  const lot = await prisma.cropLot.create({
    data: {
      farmerId: farmer.id,
      crop,
      title,
      description: description || null,
      quantityKg: maunds * MAUND_KG,
      askingPricePerMaund: roundRate(rate),
      district,
      expiresAt: expiryFor(now),
    },
    include: {
      farmer: { include: { user: { select: { name: true, mobileNumber: true } } } },
      _count: { select: { bids: true } },
      sale: { include: { vendor: { include: { user: { select: { name: true, mobileNumber: true } } } } } },
    },
  });

  res.status(201).json({
    success: true,
    message: 'Listing added to the next auction',
    messageBn: 'ফসলটি নিলামে যোগ হয়েছে।',
    lot: lotWire(lot, { farmerId: farmer.id, vendorId: null }),
  });
}

/** PUT /api/produce/lots/:id — only while nobody has bid on it. */
export async function updateLot(req: AuthRequest, res: Response): Promise<void> {
  const farmer = await prisma.farmer.findUnique({ where: { userId: req.user!.id } });
  const existing = await prisma.cropLot.findUnique({ where: { id: String(req.params.id) } });
  if (!farmer || !existing || existing.farmerId !== farmer.id) {
    throw new AppError(404, 'not_found', 'Lot not found', undefined, 'ফসলটি পাওয়া যায়নি।');
  }
  if (existing.status !== 'ACTIVE') {
    throw new AppError(409, 'lot_closed', 'A closed lot cannot be edited', undefined, 'নিলাম শেষ হওয়া ফসল বদলানো যায় না।');
  }
  if (existing.currentBidderId) {
    throw new AppError(409, 'lot_has_bids', 'A lot with bids cannot be edited', undefined, 'কেউ দাম দেওয়ার পরে ফসলের তথ্য বদলানো যায় না।');
  }

  const data: Record<string, unknown> = {};

  if (req.body?.title !== undefined) {
    const title = text(req.body.title);
    if (title.length < 3 || title.length > 160) {
      throw new AppError(400, 'validation_error', 'Title must be 3–160 characters', undefined, 'ফসলের নাম ৩ থেকে ১৬০ অক্ষরের মধ্যে দিন।');
    }
    data.title = title;
  }
  if (req.body?.description !== undefined) {
    const description = text(req.body.description);
    if (description.length > 800) {
      throw new AppError(400, 'validation_error', 'Description is too long', undefined, 'বিবরণ ৮০০ অক্ষরের বেশি হতে পারে না।');
    }
    data.description = description || null;
  }
  if (req.body?.quantity_maund !== undefined) {
    const maunds = finite(req.body.quantity_maund);
    if (maunds == null || maunds < MIN_MAUNDS || maunds > MAX_MAUNDS) {
      throw new AppError(400, 'validation_error', 'Quantity must be in maunds', undefined, 'পরিমাণ মণে দিন (কমপক্ষে ০.২৫ মণ)।');
    }
    data.quantityKg = maunds * MAUND_KG;
  }
  if (req.body?.asking_price_per_maund !== undefined) {
    const rate = finite(req.body.asking_price_per_maund);
    if (rate == null || rate < MIN_RATE || rate > MAX_RATE) {
      throw new AppError(400, 'validation_error', 'Asking price must be per maund', undefined, 'প্রতি মণের দাম সঠিকভাবে দিন।');
    }
    data.askingPricePerMaund = roundRate(rate);
  }
  if (req.body?.district !== undefined) {
    const district = text(req.body.district);
    if (district.length < 2 || district.length > 120) {
      throw new AppError(400, 'validation_error', 'District is required', undefined, 'জেলা লিখুন।');
    }
    data.district = district;
  }

  // Conditional, not read-then-write: a bid can land between the check above and
  // this update, and changing the asking price under an accepted bid would leave
  // the vendor holding a price the farmer never agreed to.
  const changed = await prisma.cropLot.updateMany({
    where: { id: existing.id, status: 'ACTIVE', currentBidderId: null },
    data,
  });
  if (changed.count === 0) {
    throw new AppError(
      409,
      'lot_has_bids',
      'A lot with bids cannot be edited',
      undefined,
      'কেউ দাম দেওয়ার পরে ফসলের তথ্য বদলানো যায় না।',
    );
  }

  const lot = await prisma.cropLot.findUnique({
    where: { id: existing.id },
    include: {
      farmer: { include: { user: { select: { name: true, mobileNumber: true } } } },
      _count: { select: { bids: true } },
      sale: { include: { vendor: { include: { user: { select: { name: true, mobileNumber: true } } } } } },
    },
  });
  if (!lot) throw new AppError(404, 'not_found', 'Lot not found', undefined, 'ফসলটি পাওয়া যায়নি।');

  res.json({ success: true, lot: lotWire(lot, { farmerId: farmer.id, vendorId: null }) });
}

/** DELETE /api/produce/lots/:id — withdraw before it is sold or bid on. */
export async function withdrawLot(req: AuthRequest, res: Response): Promise<void> {
  const farmer = await prisma.farmer.findUnique({ where: { userId: req.user!.id } });
  const existing = await prisma.cropLot.findUnique({ where: { id: String(req.params.id) } });
  if (!farmer || !existing || existing.farmerId !== farmer.id) {
    throw new AppError(404, 'not_found', 'Lot not found', undefined, 'ফসলটি পাওয়া যায়নি।');
  }
  if (existing.status !== 'ACTIVE') {
    throw new AppError(409, 'lot_closed', 'Only a live lot can be withdrawn', undefined, 'শুধু চলমান নিলামের ফসল ফেরানো যায়।');
  }
  if (existing.currentBidderId) {
    throw new AppError(
      409,
      'lot_has_bids',
      'A lot with a live bid cannot be withdrawn',
      undefined,
      'কেউ দাম দেওয়ার পরে ফসল নিলাম থেকে ফেরানো যায় না।',
    );
  }

  // Conditional for the same reason as `updateLot`: a bid arriving between the
  // check and this write must not be withdrawn out from under the bidder.
  const withdrawn = await prisma.cropLot.updateMany({
    where: { id: existing.id, status: 'ACTIVE', currentBidderId: null },
    data: { status: 'WITHDRAWN' },
  });
  if (withdrawn.count === 0) {
    throw new AppError(
      409,
      'lot_has_bids',
      'A lot with a live bid cannot be withdrawn',
      undefined,
      'কেউ দাম দেওয়ার পরে ফসল নিলাম থেকে ফেরানো যায় না।',
    );
  }

  res.json({ success: true, messageBn: 'ফসলটি নিলাম থেকে সরানো হয়েছে।' });
}

/** POST /api/produce/lots/:id/image — one cover photo, replaced on re-upload. */
export async function uploadLotImage(req: AuthRequest, res: Response): Promise<void> {
  const farmer = await prisma.farmer.findUnique({ where: { userId: req.user!.id } });
  const lot = await prisma.cropLot.findUnique({ where: { id: String(req.params.id) } });
  if (!farmer || !lot || lot.farmerId !== farmer.id) {
    throw new AppError(404, 'not_found', 'Lot not found', undefined, 'ফসলটি পাওয়া যায়নি।');
  }
  if (lot.status !== 'ACTIVE') {
    throw new AppError(409, 'lot_closed', 'A closed lot cannot take a photo', undefined, 'নিলাম শেষ হওয়া ফসলের ছবি বদলানো যায় না।');
  }

  const file = (req as AuthRequest & { file?: { buffer: Buffer; mimetype: string; size: number } }).file;
  if (!file) {
    throw new AppError(400, 'validation_error', 'Image is required', undefined, 'ছবি দিন।');
  }
  if (file.size === 0) {
    throw new AppError(400, 'validation_error', 'Image is empty', undefined, 'ছবিটি খালি।');
  }

  const uploaded = await uploadPublicImage(file.buffer, file.mimetype, `lot${lot.id}`, { folder: 'produce' });
  const replaced = lot.imageUrl;
  await prisma.cropLot.update({ where: { id: lot.id }, data: { imageUrl: uploaded.storedRef } });
  // Only after the new reference is committed, and the helper takes any stored
  // reference — without this every re-upload left the old object in the bucket.
  await deleteAvatarImage(replaced);

  res.json({
    success: true,
    image_url: avatarPublicUrl(uploaded.storedRef),
    messageBn: 'ছবি যোগ হয়েছে।',
  });
}

/**
 * POST /api/produce/lots/:id/bids
 *
 * A bid only has to beat the current price and the farmer's asking price. The
 * 60-second window restarts on every accepted bid, so a lot is sold a minute
 * after the last person to raise, not at a fixed deadline.
 */
export async function placeBid(req: AuthRequest, res: Response): Promise<void> {
  const vendor = await prisma.vendor.findUnique({
    where: { userId: req.user!.id },
    include: { user: { select: { name: true } } },
  });
  if (!vendor) {
    throw new AppError(403, 'forbidden', 'Only vendors can bid', undefined, 'শুধু বিক্রেতা (দোকান) নিলামে দাম দিতে পারেন।');
  }
  if (vendor.verificationStatus !== 'VERIFIED') {
    throw new AppError(
      403,
      'vendor_unverified',
      'Your shop is not verified yet',
      undefined,
      'আপনার দোকান এখনো যাচাই হয়নি। যাচাইয়ের পরে নিলামে দাম দিতে পারবেন।',
    );
  }

  const window = windowAt(new Date());
  if (!window.open) {
    // The auction runs six one-hour windows a day, so "closed" no longer means
    // "until tomorrow morning": the message names the next window instead of
    // guessing at 06:00.
    const reopens = window.nextOpenAt ? dhakaClock(window.nextOpenAt) : '';
    throw new AppError(
      409,
      'auction_closed',
      'The auction is closed',
      { next_open_at: window.nextOpenAt?.toISOString() ?? null },
      reopens
        ? `নিলাম এখন বন্ধ। পরবর্তী নিলাম শুরু হবে ${reopens}-এ।`
        : 'নিলাম এখন বন্ধ।',
    );
  }

  const amount = finite(req.body?.amount_per_maund);
  if (amount == null || amount < MIN_RATE || amount > MAX_RATE) {
    throw new AppError(400, 'validation_error', 'Bid must be per maund', undefined, 'দাম প্রতি মণে সঠিকভাবে দিন।');
  }
  const bid = roundRate(amount);

  const lot = await prisma.cropLot.findUnique({ where: { id: String(req.params.id) } });
  if (!lot) {
    throw new AppError(404, 'not_found', 'Lot not found', undefined, 'ফসলটি পাওয়া যায়নি।');
  }
  const now = new Date();
  ensureBiddable(lot, now);

  if (bid < lot.askingPricePerMaund) {
    throw new AppError(
      409,
      'bid_too_low',
      'Bid is below the asking price',
      { asking_price_per_maund: roundRate(lot.askingPricePerMaund) },
      'কৃষকের চাওয়া দামের চেয়ে কম দাম দেওয়া যাবে না।',
    );
  }
  if (lot.currentBidPerMaund != null && bid <= lot.currentBidPerMaund) {
    throw new AppError(
      409,
      'bid_too_low',
      'Bid must be higher than the current bid',
      { current_bid_per_maund: roundRate(lot.currentBidPerMaund) },
      'বর্তমান দামের চেয়ে বেশি দিতে হবে।',
    );
  }

  // Never past the lot's own expiry: a bid placed twenty seconds before the
  // listing ends does not buy a fresh minute, and the countdown must say so.
  const closesAt = new Date(Math.min(closeAfterBid(now).getTime(), lot.expiresAt.getTime()));
  const closingInSeconds = Math.max(0, Math.ceil((closesAt.getTime() - now.getTime()) / 1000));
  // Conditional on the price this bidder saw: a second vendor bidding at the
  // same instant matches zero rows and is told to look at the new price.
  // One transaction. Writing the lot first and the bid second meant a failed
  // insert left the lot pointing at a bidder with no bid record, and settlement
  // would then sell the harvest to someone who had not actually bid.
  const claimed = await prisma.$transaction(async (tx) => {
    const updated = await tx.cropLot.updateMany({
      where: {
        id: lot.id,
        status: 'ACTIVE',
        expiresAt: { gt: now },
        // The price the bid was checked against. A farmer may raise the asking
        // price while the lot has no bids, and without this the bid validated
        // against the old figure would still be accepted.
        askingPricePerMaund: lot.askingPricePerMaund,
        ...(lot.currentBidPerMaund == null
          ? { currentBidPerMaund: null }
          : { currentBidPerMaund: lot.currentBidPerMaund }),
      },
      data: {
        currentBidPerMaund: bid,
        currentBidderId: vendor.id,
        bidClosesAt: closesAt,
      },
    });

    if (updated.count === 0) return false;

    await tx.cropBid.create({
      data: { lotId: lot.id, vendorId: vendor.id, amountPerMaund: bid },
    });
    return true;
  });

  if (!claimed) {
    throw new AppError(
      409,
      'bid_outbid',
      'Another bid arrived first',
      undefined,
      'আরেকজন আগেই দাম বাড়িয়েছেন। নতুন দাম দেখে আবার চেষ্টা করুন।',
    );
  }

  // The shop that just lost the lead is the one who needs to know: without
  // this they only found out by reopening the auction and noticing.
  if (lot.currentBidderId && lot.currentBidderId !== vendor.id) {
    try {
      const previous = await prisma.vendor.findUnique({
        where: { id: lot.currentBidderId },
        select: { userId: true },
      });
      if (previous) {
        await notify({
          userId: previous.userId,
          kind: 'auction',
          titleBn: 'আপনার দাম ছাড়িয়ে গেছে',
          bodyBn: `${lot.title} — নতুন দাম ৳${bid}/মণ।`,
        });
      }
    } catch (error) {
      console.error(
        '[auction] outbid notification failed:',
        error instanceof Error ? error.message : error,
      );
    }
  }

  res.status(201).json({
    success: true,
    messageBn: 'আপনার দাম এখন সবার উপরে।',
    current_bid_per_maund: bid,
    bid_closes_at: closesAt.toISOString(),
    closing_in_seconds: closingInSeconds,
    winning: true,
  });
}

/** GET /api/produce/sales — what a vendor bought, or what a farmer sold. */
export async function getSales(req: AuthRequest, res: Response): Promise<void> {
  const userId = req.user!.id;
  const isFarmer = req.user!.role === 'FARMER';

  const sales = await prisma.cropSale.findMany({
    where: isFarmer ? { farmer: { userId } } : { vendor: { userId } },
    orderBy: { createdAt: 'desc' },
    include: {
      lot: { select: { crop: true, title: true, district: true, imageUrl: true } },
      farmer: { include: { user: { select: { name: true, mobileNumber: true } } } },
      vendor: { include: { user: { select: { name: true, mobileNumber: true } } } },
    },
    take: 100,
  });

  res.json({
    success: true,
    sales: sales.map((sale) => ({
      id: sale.id,
      lot_id: sale.lotId,
      crop: sale.lot.crop,
      title: sale.lot.title,
      district: sale.lot.district,
      image_url: avatarPublicUrl(sale.lot.imageUrl),
      quantity_maund: round2(sale.quantityKg / MAUND_KG),
      rate_per_maund: roundRate(sale.ratePerMaund),
      total: sale.total,
      status: sale.status,
      created_at: sale.createdAt.toISOString(),
      farmer_name: sale.farmer.user.name,
      farmer_phone: sale.farmer.user.mobileNumber,
      vendor_name: sale.vendor.user.name,
      vendor_phone: sale.vendor.user.mobileNumber,
      i_am: isFarmer ? 'farmer' : 'vendor',
    })),
  });
}

/**
 * GET /api/produce/summary — what the auction has been worth to this account.
 *
 * The dashboard's "your field at a glance" needs totals over all time and a
 * per-day series, and neither can be read off the hundred most recent sales the
 * list endpoint returns. Both are aggregated in the database so the answer does
 * not silently change when an account passes that hundredth row.
 *
 * Days are Dhaka days. The columns are `timestamp without time zone` holding
 * UTC wall time, so the offset is added before truncating rather than assumed.
 */
export async function getSalesSummary(req: AuthRequest, res: Response): Promise<void> {
  const userId = req.user!.id;
  const isFarmer = req.user!.role === 'FARMER';
  const scope = isFarmer ? { farmer: { userId } } : { vendor: { userId } };

  // The raw day query filters on the profile id, not the user id, so the join
  // stays out of the SQL. `userId` is unique on both tables, so this is one
  // indexed lookup and at most one row.
  const profileId = isFarmer
    ? (await prisma.farmer.findUnique({ where: { userId }, select: { id: true } }))?.id
    : (await prisma.vendor.findUnique({ where: { userId }, select: { id: true } }))?.id;

  const [totals, perDay, liveLots] = await Promise.all([
    prisma.cropSale.aggregate({
      where: scope,
      _sum: { total: true, quantityKg: true },
      _count: { _all: true },
    }),
    profileId
      ? isFarmer
        ? prisma.$queryRaw<DayTotalRow[]>`
            SELECT to_char(date_trunc('day', s."createdAt" + interval '6 hours'), 'YYYY-MM-DD') AS day,
                   SUM(s.total)::float AS total,
                   SUM(s."quantityKg")::float AS kg,
                   COUNT(*)::int AS count
              FROM "CropSale" s
             WHERE s."farmerId" = ${profileId}::uuid
             GROUP BY 1
             ORDER BY 1`
        : prisma.$queryRaw<DayTotalRow[]>`
            SELECT to_char(date_trunc('day', s."createdAt" + interval '6 hours'), 'YYYY-MM-DD') AS day,
                   SUM(s.total)::float AS total,
                   SUM(s."quantityKg")::float AS kg,
                   COUNT(*)::int AS count
              FROM "CropSale" s
             WHERE s."vendorId" = ${profileId}::uuid
             GROUP BY 1
             ORDER BY 1`
      : Promise.resolve<DayTotalRow[]>([]),
    // How much is still on the block: the number a farmer wants next to what
    // they have already earned. A shop has nothing on the block to sell.
    isFarmer
      ? prisma.cropLot.count({
          where: { farmer: { userId }, status: 'ACTIVE', expiresAt: { gt: new Date() } },
        })
      : Promise.resolve(0),
  ]);

  res.json({
    success: true,
    summary: {
      // `total` is money the farmer earned or the shop spent; the client labels
      // it by role rather than the server guessing at a noun.
      total: Math.round(totals._sum.total ?? 0),
      quantity_maund: round2((totals._sum.quantityKg ?? 0) / MAUND_KG),
      sales_count: totals._count._all,
      live_lots: liveLots,
      by_day: perDay.map((row) => ({
        day: row.day,
        total: Math.round(row.total),
        quantity_maund: round2(row.kg / MAUND_KG),
        count: row.count,
      })),
    },
  });
}

/** DELETE /api/produce/admin/lots/:id — an admin pulls a lot with a reason. */
export async function adminRemoveLot(req: AuthRequest, res: Response): Promise<void> {
  const lot = await prisma.cropLot.findUnique({ where: { id: String(req.params.id) } });
  if (!lot) {
    throw new AppError(404, 'not_found', 'Lot not found', undefined, 'ফসলটি পাওয়া যায়নি।');
  }
  if (lot.status !== 'ACTIVE') {
    throw new AppError(409, 'lot_closed', 'Only a live lot can be removed', undefined, 'শুধু চলমান নিলামের ফসল সরানো যায়।');
  }

  // Conditional: settlement can commit SOLD and create the sale between the read
  // above and this write, and an id-only update would mark a sold lot withdrawn
  // while the sale stands.
  const removed = await prisma.cropLot.updateMany({
    where: { id: lot.id, status: 'ACTIVE' },
    data: { status: 'WITHDRAWN' },
  });
  if (removed.count === 0) {
    throw new AppError(409, 'lot_closed', 'The lot was sold before it could be removed', undefined, 'নিলাম শেষ হয়ে গেছে।');
  }

  res.json({ success: true, messageBn: 'ফসলটি নিলাম থেকে সরানো হয়েছে।' });
}
